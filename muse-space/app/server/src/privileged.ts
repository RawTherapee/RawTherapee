// Host-side privileged functions: the RawTherapee engine bridge.
//
// Action code runs in a portable sandbox and cannot spawn processes or touch
// the local disk, so everything that needs the compiled rawtherapee-cli lives
// here. The daemon runs these handlers on the host (the owner's Muse VM),
// where node:fs and node:child_process are available.
//
// Safety shape:
// - The engine binary path is a fixed allowlist constant (the relocatable
//   bundle in <spaceDir>/rt-engine). Callers cannot choose a binary, a
//   shell, or arbitrary arguments.
// - Rendering spawns the binary with an argument array (no shell), a fixed
//   environment (HOME + LD_LIBRARY_PATH into the bundle), and a hard
//   timeout with SIGKILL.
// - All file work is confined under the system temp dir; ids and file names
//   are validated/sanitized before any path is built.
//
// IMPORTANT (transport limits, learned the hard way):
// - The temp work dir is NOT shared between privileged calls (verified
//   2026-12-28: chunks staged by one call are invisible to the next, and
//   across actions too — the original "Expected 1 chunks, found 0" bug).
//   Cross-call file staging is therefore impossible.
// - A single privileged call carrying a whole original resets the
//   transport: a real 9.2 MB JPEG preview (~12 MB of base64) failed with
//   "Engine invocation failed: read ECONNRESET" while engine health and
//   small smoke renders passed.
// - What DOES work: this handler can read the Space's durable database
//   (<spaceDir>/app.db, node:sqlite read-only, WAL visible; verified
//   2026-12-28). So renders materialize the original + reference files
//   directly from the DB staging chunks inside the one render call —
//   only ids, PP3 layers, and settings cross the transport. The database
//   is read-only from here (write probe: "attempt to write a readonly
//   database") and the Space dir is read-only too, so render OUTPUT must
//   return in the response: previews (720 px JPEG) are small, but a
//   full-res TIFF-16 export (~100 MB+) cannot cross and fails with an
//   explicit size message instead of a connection reset.
// Durable storage lives in blobs + DB staging chunks on the action side;
// files materialized here are per-call and never relied on to persist.
// The bootstrap action self-tests this path with the owner's largest
// stored photo plus a synthetic 24 MB (ARW-sized) input on every run.
//
// Fast previews (desktop RawTherapee's approach, owner-approved
// 2026-12-27): interactive previews render from a cached downscaled
// working copy (1280 px long edge — measured ~30% faster to render
// than 1600 px while still oversampling the 720 px preview output;
// neutral develop, JPEG q95) instead
// of processing all 24 MP and shrinking at the end (~5 s sandbox /
// 8-10 s live per profile change). The working copy is generated inside
// the first preview call for a photo and returned to the action, which
// stores it as durable DB chunks (ownerKind "engine-working"); later
// profile/slider previews materialize it directly and render in
// ~1-2 s. Scale-dependent tools (sharpening, NR, wavelet detail) and
// RAW-stage settings (demosaic/WB/camera profile, baked neutrally into
// the working copy) are approximate in fast preview, exactly as in
// desktop's preview; exports always render the full-res original exact.
// - RawTherapee is GPL-3.0; it is invoked unmodified as a separate tool.
//   No rtengine code is copied or linked into this Space.

import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFile, mkdir, readFile, rm, stat, writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

// The engine ships as a relocatable BUILD_BUNDLE build inside the Space
// directory (<spaceDir>/rt-engine): the privileged handler's filesystem
// view cannot see ~/workspace/rawtherapee-spike (that invisibility is what
// made production report "Engine binary not found" while the binary ran
// fine on the VM). Bundle layout: rawtherapee-cli + its share data beside
// it (DATA_SEARCH_PATH="."), runtime libs in lib/, lensfun db in lensfun/.
// The spike path remains a dev-only fallback.
const SPIKE_DIR = join(homedir(), "workspace", "rawtherapee-spike");

interface EnginePaths { bin: string; lib: string; home: string; lensfun: string; bundled: boolean }
function enginePaths(spaceDir: string): EnginePaths {
  const bundle = join(resolve(spaceDir), "rt-engine");
  return {
    bin: join(bundle, "rawtherapee-cli"),
    lib: join(bundle, "lib"),
    home: join(tmpdir(), "rawtherapee-batch-editor-home"),
    lensfun: join(bundle, "lensfun"),
    bundled: true,
  };
}
function spikePaths(_spaceDir: string): EnginePaths {
  return {
    bin: join(SPIKE_DIR, "install-dev", "bin", "rawtherapee-cli"),
    lib: join(SPIKE_DIR, "root", "usr", "lib", "x86_64-linux-gnu"),
    home: join(tmpdir(), "rawtherapee-batch-editor-home"),
    lensfun: join(SPIKE_DIR, "root", "usr", "share", "lensfun"),
    bundled: false,
  };
}
async function resolveEngine(spaceDir: string): Promise<EnginePaths | null> {
  for (const cand of [enginePaths(spaceDir), spikePaths(spaceDir)]) {
    try {
      await stat(cand.bin);
      return cand;
    } catch { /* try next */ }
  }
  return null;
}
export const FORK_COMMIT = "ed85e6628fdc7a7ef305cb8c32c7075f70111abf";

const ID_RE = /^[A-Za-z0-9-]{1,80}$/;

// Running render children, so cancelRender can kill one. Module state: if the
// daemon runs each handler in a fresh module, cancel of a running job reports
// wasRunning=false and the render finishes on its own (the queue row stays
// cancelled either way).
const running = new Map<string, ChildProcess>();

function workDir(_spaceDir: string): string {
  // The Space directory is read-only in the privileged filesystem view
  // (EROFS on mkdir under <spaceDir>/rt-work, verified 2026-12-28), so all
  // engine work files live in the system temp dir. That temp dir is shared
  // by the sequential privileged calls of one action but not across
  // actions (see header), so staged files are materialized, used, and
  // cleaned up within a single action invocation.
  // spaceDir is kept for signature stability.
  return join(tmpdir(), "rawtherapee-batch-editor-work");
}

/** Max render output returned inline (base64 inflates by 4/3). */
const MAX_INLINE_OUTPUT = 4 * 1024 * 1024;

interface StoreDb {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Record<string, unknown>[];
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  close: () => void;
}

/** Open the Space's durable database read-only (see header). */
async function openStore(spaceDir: string): Promise<StoreDb> {
  const mod = await import("node:sqlite") as {
    DatabaseSync: new (path: string, opts?: object) => StoreDb;
  };
  return new mod.DatabaseSync(join(resolve(spaceDir), "app.db"), {
    readOnly: true,
  });
}

/**
 * Materialize one file from its durable DB chunks (ownerKind/ownerId in
 * staging_chunks), appending chunk by chunk so memory stays bounded.
 * Returns the assembled size; throws with a precise message on gaps.
 */
async function materializeFromStore(
  db: StoreDb,
  ownerKind: string,
  ownerId: string,
  destPath: string,
): Promise<number> {
  const rows = db.prepare(
    "SELECT idx, data FROM staging_chunks " +
    "WHERE owner_kind = ? AND owner_id = ? ORDER BY idx",
  ).all(ownerKind, ownerId);
  if (!rows.length) {
    throw new Error(
      `No durable engine chunks stored for ${ownerKind}/${ownerId}.`,
    );
  }
  await mkdir(join(destPath, ".."), { recursive: true });
  await rm(destPath, { force: true });
  let size = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.idx !== i) {
      throw new Error(
        `Durable engine chunks for ${ownerKind}/${ownerId} are incomplete: ` +
        `chunk ${i} missing (${rows.length} present).`,
      );
    }
    const buf = Buffer.from(String(row.data), "base64");
    size += buf.length;
    await appendFile(destPath, buf);
  }
  return size;
}

/**
 * Reference files already assembled under <refDir>; return a PP3
 * path-remapper plus used/missing accounting. Only layer COPIES are
 * remapped; profile originals keep desktop paths.
 */
function referenceRemap(
  refDir: string,
  presentNames: string[],
  pp3Texts: string[],
): {
  remap: (text: string) => string;
  usedRefs: string[];
  missingRefs: string[];
} {
  const present = new Map<string, string>(); // lowercase name -> on-disk name
  for (const name of presentNames) present.set(name.toLowerCase(), name);
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const remap = (text: string): string => {
    let out = text;
    for (const name of present.values()) {
      const abs = join(refDir, name);
      out = out.replace(
        new RegExp(`^((?:InputProfile|OutputProfile)=)file:[^\\r\\n]*${esc(name)}\\s*$`, "gim"),
        `$1file:${abs}`,
      );
      out = out.replace(
        new RegExp(`^(ClutFilename=)[^\\r\\n]*${esc(name)}\\s*$`, "gim"),
        `$1${abs}`,
      );
    }
    return out;
  };
  const referenced = new Set<string>();
  for (const text of pp3Texts) {
    for (const line of text.split("\n")) {
      const m = /^(?:InputProfile|OutputProfile)=file:(.+)$/.exec(line.trim())
        ?? /^ClutFilename=(.+)$/.exec(line.trim());
      if (!m) continue;
      const value = (m[1] ?? "").trim();
      if (!value) continue;
      const base = value.split(/[\\/]/).pop() ?? value;
      if (/\.(dcp|icc|icm|tif|tiff)$/i.test(base)) referenced.add(base);
    }
  }
  const usedRefs: string[] = [];
  const missingRefs: string[] = [];
  for (const base of referenced) {
    const onDisk = present.get(base.toLowerCase());
    if (onDisk) usedRefs.push(onDisk);
    else missingRefs.push(base);
  }
  return { remap, usedRefs, missingRefs };
}

function referenceNote(usedRefs: string[], missingRefs: string[]): string {
  const parts: string[] = [];
  if (usedRefs.length) parts.push(`References applied: ${usedRefs.join(", ")}.`);
  if (missingRefs.length) {
    parts.push(
      `Missing reference file(s): ${missingRefs.join(", ")} — engine fallback used; ` +
      "result may differ from desktop RawTherapee. Upload/restore the file(s) in Load Processing Profiles.",
    );
  }
  return parts.join(" ");
}

function confined(spaceDir: string, ...parts: string[]): string {
  const root = workDir(spaceDir);
  const path = resolve(join(root, ...parts));
  if (path !== root && !path.startsWith(root + sep)) {
    throw new Error("Path escapes the engine work directory.");
  }
  return path;
}

function checkId(id: string, what: string): string {
  if (!ID_RE.test(id)) throw new Error(`Invalid ${what} id.`);
  return id;
}

function safeName(name: string): string {
  const base = basename(name).replace(/[^\w.\- ]+/g, "_").trim();
  if (!base || base === "." || base === "..") throw new Error("Invalid file name.");
  return base;
}

function engineEnv(paths: EnginePaths): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.HOME = paths.home;
  env.LD_LIBRARY_PATH = paths.lib;
  env.LENSFUN_DB_PATH = paths.lensfun;
  // The host VM is CPU-shared; 2 OpenMP threads measured faster than
  // the default (one per visible core) for both working-copy
  // generation and profile renders, with less quota burn.
  env.OMP_NUM_THREADS = "2";
  delete env.DISPLAY;
  return env;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}

function runEngine(
  paths: EnginePaths,
  args: string[],
  timeoutMs: number,
  jobId?: string,
): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child: ChildProcess;
    try {
      child = spawn(paths.bin, args, {
        env: engineEnv(paths),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({
        code: null,
        stdout,
        stderr: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
        ms: Date.now() - started,
        timedOut,
      });
      return;
    }
    if (jobId) running.set(jobId, child);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      stdout = (stdout + d.toString("utf8")).slice(-8192);
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-8192);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (jobId) running.delete(jobId);
      resolvePromise({
        code: null,
        stdout,
        stderr: `${stderr}\nspawn error: ${err.message}`.trim(),
        ms: Date.now() - started,
        timedOut,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (jobId) running.delete(jobId);
      resolvePromise({ code, stdout, stderr, ms: Date.now() - started, timedOut });
    });
  });
}

const PREVIEW_PP3 = [
  "[Resize]",
  "Enabled=true",
  "AppliesTo=Cropped area",
  "Method=Lanczos",
  "DataSpecified=3",
  "Width=720",
  "Height=720",
  "AllowUpscaling=false",
  "",
].join("\n");

/** Long edge of the cached fast-preview working copy. */
export const WORKING_EDGE = 1280;

const WORKING_RESIZE_PP3 = [
  "[Resize]",
  "Enabled=true",
  "AppliesTo=Cropped area",
  "Method=Lanczos",
  "DataSpecified=3",
  `Width=${WORKING_EDGE}`,
  `Height=${WORKING_EDGE}`,
  "AllowUpscaling=false",
  "",
].join("\n");

/**
 * Neutral develop for the working copy: no tone/sharpen/NR/wavelet work
 * baked in, camera WB and camera/embedded input profile left at the
 * engine's neutral defaults (so RAW files get proper camera color),
 * sRGB out. RAW demosaic uses the fast method — the working copy is
 * downscaled to 1280 px anyway, and full demosaic quality is reserved
 * for export. EXIF orientation is baked in by the engine (verified).
 */
const WORKING_NEUTRAL_PP3 = [
  "[Exposure]",
  "Auto=false",
  "Compensation=0",
  "Brightness=0",
  "Contrast=0",
  "Saturation=0",
  "Black=0",
  "HighlightCompr=0",
  "ShadowCompr=0",
  "CurveMode=Standard",
  "CurveMode2=Standard",
  "Curve=0;",
  "Curve2=0;",
  "",
  "[HLRecovery]",
  "Enabled=false",
  "",
  "[Sharpening]",
  "Enabled=false",
  "",
  "[SharpenEdge]",
  "Enabled=false",
  "",
  "[SharpenMicro]",
  "Enabled=false",
  "",
  "[Impulse Denoising]",
  "Enabled=false",
  "",
  "[Directional Pyramid Denoising]",
  "Enabled=false",
  "",
  "[Wavelet]",
  "Enabled=false",
  "",
  "[RAW Bayer]",
  "Method=fast",
  "",
  "[RAW X-Trans]",
  "Method=fast",
  "",
  "[Color Management]",
  "OutputProfile=RTv4_sRGB",
  "",
].join("\n");

const LUMA_RESIZE_PP3 = [
  "[Resize]",
  "Enabled=true",
  "AppliesTo=Cropped area",
  "Method=Lanczos",
  "DataSpecified=3",
  "Width=96",
  "Height=96",
  "AllowUpscaling=false",
  "",
].join("\n");

/** Chunk count for one durable file, without materializing it. */
function storeChunkCount(db: StoreDb, ownerKind: string, ownerId: string): number {
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM staging_chunks WHERE owner_kind = ? AND owner_id = ?",
  ).get(ownerKind, ownerId);
  return Number(row?.n ?? 0);
}

/**
 * Long edge from a JPEG/PNG header, or null when unknown (RAW/TIFF).
 * Lets small originals skip the working copy entirely — they already
 * render at preview scale.
 */
async function imageLongEdge(path: string): Promise<number | null> {
  let head: Buffer;
  try {
    const buf = await readFile(path);
    head = buf.subarray(0, 262144);
  } catch {
    return null;
  }
  // PNG: IHDR width/height at bytes 16..24.
  if (head.length >= 24 && head[0] === 0x89 && head[1] === 0x50) {
    return Math.max(head.readUInt32BE(16), head.readUInt32BE(20));
  }
  // JPEG: walk segments to a Start-Of-Frame marker.
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
    let off = 2;
    while (off + 9 < head.length) {
      if (head[off] !== 0xff) { off++; continue; }
      const marker = head[off + 1] ?? 0;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const len = head.readUInt16BE(off + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return Math.max(head.readUInt16BE(off + 5), head.readUInt16BE(off + 7));
      }
      if (len < 2) return null;
      off += 2 + len;
    }
  }
  return null;
}

/**
 * Mean Rec.709 luma of an uncompressed 8-bit RGB TIFF (the engine's
 * -t -b8 output). Returns null on anything unexpected; measurement is
 * best-effort and never fails a render.
 */
function tiffMeanLuma(buf: Buffer): number | null {
  try {
    if (buf.length < 8) return null;
    const le = buf[0] === 0x49 && buf[1] === 0x49;
    const be = buf[0] === 0x4d && buf[1] === 0x4d;
    if (!le && !be) return null;
    const u16 = (o: number) => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
    const u32 = (o: number) => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
    if (u16(2) !== 42) return null;
    const ifd = u32(4);
    const entries = u16(ifd);
    const tags = new Map<number, number[]>();
    for (let i = 0; i < entries; i++) {
      const at = ifd + 2 + i * 12;
      const tag = u16(at);
      const type = u16(at + 2);
      const count = u32(at + 4);
      const typeSize = type === 3 ? 2 : type === 4 ? 4 : 1;
      const valueAt = count * typeSize <= 4 ? at + 8 : u32(at + 8);
      const values: number[] = [];
      for (let k = 0; k < Math.min(count, 4096); k++) {
        values.push(type === 3 ? u16(valueAt + k * 2)
          : type === 4 ? u32(valueAt + k * 4)
          : (buf[valueAt + k] ?? 0));
      }
      tags.set(tag, values);
    }
    const width = tags.get(256)?.[0] ?? 0;
    const height = tags.get(257)?.[0] ?? 0;
    const bits = tags.get(258) ?? [];
    const compression = tags.get(259)?.[0] ?? 1;
    const stripOffsets = tags.get(273) ?? [];
    const samples = tags.get(277)?.[0] ?? 3;
    const rowsPerStrip = tags.get(278)?.[0] ?? height;
    const stripBytes = tags.get(279) ?? [];
    const planar = tags.get(284)?.[0] ?? 1;
    if (!width || !height || compression !== 1 || planar !== 1) return null;
    if (samples < 3 || bits.some((b) => b !== 8)) return null;
    let sum = 0;
    let pixels = 0;
    for (let s = 0; s < stripOffsets.length; s++) {
      const rows = Math.min(rowsPerStrip, height - s * rowsPerStrip);
      if (rows <= 0) break;
      const start = stripOffsets[s] ?? 0;
      const bytes = Math.min(stripBytes[s] ?? 0, rows * width * samples);
      for (let i = 0; i + 2 < bytes; i += samples) {
        sum += 0.2126 * (buf[start + i] ?? 0) +
          0.7152 * (buf[start + i + 1] ?? 0) +
          0.0722 * (buf[start + i + 2] ?? 0);
        pixels++;
      }
    }
    return pixels ? sum / pixels / 255 : null;
  } catch {
    return null;
  }
}


/** Probe (read-only) whether app.db / blobs are visible to this handler. */
async function durableStoreNote(spaceDir: string): Promise<string> {
  const parts: string[] = [];
  for (const rel of ["app.db", join("blobs", "index.sqlite")]) {
    try {
      const st = await stat(join(resolve(spaceDir), rel));
      parts.push(`${rel} visible (${st.size} bytes)`);
    } catch {
      parts.push(`${rel} not visible`);
    }
  }
  // Can we open the DB read-only from here? Try node:sqlite, then
  // bun:sqlite; report only a row count, never row contents.
  const dbPath = join(resolve(spaceDir), "app.db");
  let opened = "";
  try {
    const mod = await import("node:sqlite") as {
      DatabaseSync: new (path: string, opts?: object) => {
        prepare: (sql: string) => { get: () => Record<string, unknown> };
        close: () => void;
      };
    };
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(
      "SELECT COUNT(*) AS n FROM staging_chunks",
    ).get();
    db.close();
    opened = `node:sqlite read-only OK (${String(row.n)} staged chunks)`;
  } catch (err) {
    opened = `node:sqlite unavailable (${err instanceof Error ? err.message.slice(0, 120) : String(err)})`;
    try {
      const mod = await import("bun:sqlite") as {
        Database: new (path: string, opts?: object) => {
          query: (sql: string) => { get: () => Record<string, unknown> };
          close: () => void;
        };
      };
      const db = new mod.Database(dbPath, { readonly: true });
      const row = db.query("SELECT COUNT(*) AS n FROM staging_chunks").get();
      db.close();
      opened += `; bun:sqlite read-only OK (${String(row.n)} staged chunks)`;
    } catch (err2) {
      opened += `; bun:sqlite unavailable (${err2 instanceof Error ? err2.message.slice(0, 120) : String(err2)})`;
    }
  }
  // Write probe (rolled back, no persistent change): if the handler can
  // write, large render outputs can return via DB chunks instead of one
  // oversized response.
  let writeNote = "";
  try {
    const mod = await import("node:sqlite") as {
      DatabaseSync: new (path: string, opts?: object) => {
        exec: (sql: string) => void;
        close: () => void;
      };
    };
    const db = new mod.DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec("BEGIN IMMEDIATE");
      db.exec(
        "INSERT INTO staging_chunks (owner_kind, owner_id, file_name, mime, idx, total, data) " +
        "VALUES ('engine-probe', 'probe', '', '', 0, 1, '')",
      );
      db.exec("ROLLBACK");
      writeNote = "write probe OK (rolled back)";
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* no transaction */ }
      writeNote = `write probe failed (${err instanceof Error ? err.message.slice(0, 120) : String(err)})`;
    } finally {
      db.close();
    }
  } catch (err) {
    writeNote = `write probe unavailable (${err instanceof Error ? err.message.slice(0, 120) : String(err)})`;
  }
  return `Durable store: ${parts.join(", ")}; ${opened}; ${writeNote}.`;
}

export const Privileged = definePrivilegedContracts({
  engineHealth: {
    request: z.object({ spaceDir: z.string() }),
    response: z.object({
      ok: z.boolean(),
      version: z.string(),
      binaryPath: z.string(),
      forkCommit: z.string(),
      detail: z.string(),
      workDir: z.string(),
    }),
  },
  // Verify a stored file engine-side: materialize it from its durable DB
  // chunks inside this call and report the assembled size. Only ids cross
  // the transport, so this works at any file size.
  verifyFromStore: {
    request: z.object({
      spaceDir: z.string(),
      kind: z.enum(["photo", "reference"]),
      ownerId: z.string().min(1).max(80),
      fileName: z.string().min(1).max(255),
    }),
    response: z.object({ ok: z.boolean(), size: z.number(), detail: z.string() }),
  },
  // Render from the durable store: original + reference files are
  // materialized from DB chunks inside this call (see header); PP3 layers
  // ride in the request; output returns inline when it fits the transport
  // bound (previews always do), otherwise ok=false with the output size.
  // With fastPreview, a preview renders from the cached ~1280 px working
  // copy (generated here on first use and returned in workingCopyChunks
  // for the action to store durably); exports ignore fastPreview.
  renderFromStore: {
    timeoutMs: 300_000,
    request: z.object({
      spaceDir: z.string(),
      jobId: z.string(),
      photoId: z.string().min(1).max(80),
      fileName: z.string().min(1).max(255),
      references: z.array(z.object({
        id: z.string().min(1).max(80),
        name: z.string().min(1).max(255),
      })).max(16),
      layers: z.array(z.object({ name: z.string(), pp3: z.string() })).max(8),
      sidecarPp3: z.string().nullable(),
      format: z.enum(["jpeg", "tiff"]),
      quality: z.number().int().min(1).max(100),
      preview: z.boolean(),
      fastPreview: z.boolean(),
      // Measure the output's mean luma engine-side (bootstrap self-test
      // only; adds a small extra engine run, so previews skip it).
      measureLuma: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
      ms: z.number(),
      inputSize: z.number(),
      outputSize: z.number(),
      outputChunks: z.array(z.string()),
      sidecarPp3: z.string(),
      usedRefs: z.array(z.string()),
      missingRefs: z.array(z.string()),
      detail: z.string(),
      usedWorkingCopy: z.boolean(),
      generatedWorkingCopy: z.boolean(),
      workingCopyMs: z.number(),
      workingCopySize: z.number(),
      workingCopyChunks: z.array(z.string()),
      meanLuma: z.number().nullable(),
    }),
  },
  // Bootstrap self-test: synthetic 24 MB (ARW-sized) JPEG generated
  // host-side, preview-rendered with the given profile layer and the
  // owner's stored references materialized from the DB. Proves the
  // large-input path without shipping bytes through the transport.
  smokeRender: {
    timeoutMs: 180_000,
    request: z.object({
      spaceDir: z.string(),
      pp3: z.string(),
      references: z.array(z.object({
        id: z.string().min(1).max(80),
        name: z.string().min(1).max(255),
      })).max(16),
    }),
    response: z.object({
      ok: z.boolean(),
      inputSize: z.number(),
      outputSize: z.number(),
      usedRefs: z.array(z.string()),
      missingRefs: z.array(z.string()),
      detail: z.string(),
    }),
  },
  // Best-effort only: a running render lives in another call's sandbox, so
  // this usually reports wasRunning=false; the queue row stays cancelled
  // and processNextRender discards the result when it lands.
  cancelRender: {
    request: z.object({ jobId: z.string() }),
    response: z.object({ ok: z.boolean(), wasRunning: z.boolean() }),
  },
});

// Tiny valid JPEG (64x48 gradient, rendered by the fork engine); the
// bootstrap smoke test pads it with COM segments to 24 MB host-side.
const SMOKE_JPEG_B64 =
  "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";

interface RenderJobResult {
  ok: boolean; ms: number; inputSize: number; outputSize: number;
  outputChunks: string[]; sidecarPp3: string;
  usedRefs: string[]; missingRefs: string[]; detail: string;
  usedWorkingCopy: boolean; generatedWorkingCopy: boolean;
  workingCopyMs: number; workingCopySize: number;
  workingCopyChunks: string[]; meanLuma: number | null;
}

const NO_WORKING_COPY = {
  usedWorkingCopy: false, generatedWorkingCopy: false,
  workingCopyMs: 0, workingCopySize: 0,
  workingCopyChunks: [] as string[], meanLuma: null,
};

/** Shared render core: input + references already materialized on disk. */
async function runRenderJob(opts: {
  spaceDir: string;
  jobId: string;
  jobDir: string;
  jobInput: string;
  inputSize: number;
  refDir: string;
  presentRefs: string[];
  layers: { name: string; pp3: string }[];
  sidecarPp3: string | null;
  format: "jpeg" | "tiff";
  quality: number;
  preview: boolean;
}): Promise<RenderJobResult> {
  const { spaceDir, jobId, jobDir, jobInput, inputSize } = opts;
  const layerTexts = opts.layers.map((l) => l.pp3);
  const { remap, usedRefs, missingRefs } = referenceRemap(
    opts.refDir, opts.presentRefs,
    opts.sidecarPp3 ? [...layerTexts, opts.sidecarPp3] : layerTexts,
  );
  const note = referenceNote(usedRefs, missingRefs);
  const fail = (ms: number, detail: string, outputSize = 0): RenderJobResult => ({
    ok: false, ms, inputSize, outputSize, outputChunks: [],
    sidecarPp3: "", usedRefs, missingRefs,
    detail: note ? `${note} ${detail}` : detail,
    ...NO_WORKING_COPY,
  });

  if (opts.sidecarPp3 && opts.sidecarPp3.trim()) {
    await writeFile(`${jobInput}.pp3`, remap(opts.sidecarPp3), "utf8");
  }
  const args: string[] = ["-q", "-Y"];
  for (let i = 0; i < opts.layers.length; i++) {
    const layer = opts.layers[i];
    if (!layer || !layer.pp3.trim()) continue;
    const layerPath = join(jobDir, `layer-${i}.pp3`);
    await writeFile(layerPath, remap(layer.pp3), "utf8");
    args.push("-p", layerPath);
  }
  if (opts.preview) {
    const resizePath = join(jobDir, "layer-preview-resize.pp3");
    await writeFile(resizePath, PREVIEW_PP3, "utf8");
    args.push("-p", resizePath);
  }
  if (opts.sidecarPp3 && opts.sidecarPp3.trim()) args.push("-s");
  if (opts.format === "tiff") {
    args.push("-t", "-b16");
  } else {
    args.push(`-j${opts.quality}`, "-js3");
  }
  const ext = opts.format === "tiff" ? "tif" : "jpg";
  const outputPath = join(jobDir, `output.${ext}`);
  // -O also copies the merged processing profile next to the output
  // (output.<ext>.pp3) for provenance / reopening in desktop RawTherapee.
  args.push("-O", outputPath, "-c", jobInput);

  const paths = await resolveEngine(spaceDir);
  if (!paths) {
    return fail(0, "Engine bundle not found inside this Space (rt-engine/rawtherapee-cli). See rt-engine/BUILD-ENGINE.md.");
  }
  await mkdir(join(paths.home, ".config", "RawTherapee5-dev", "profiles"), {
    recursive: true,
  }).catch(() => undefined);
  const timeoutMs = opts.preview ? 120_000 : 300_000;
  const run = await runEngine(paths, args, timeoutMs, jobId);
  let outputSize = 0;
  try {
    outputSize = (await stat(outputPath)).size;
  } catch {
    outputSize = 0;
  }
  const tail = `${run.stdout}\n${run.stderr}`.trim().slice(-600);
  if (run.timedOut) {
    return fail(run.ms, `Render timed out after ${Math.round(timeoutMs / 1000)}s and was killed. ${tail}`, outputSize);
  }
  if (run.code !== 0 || outputSize === 0) {
    return fail(run.ms,
      `Engine exited ${run.code ?? "with a spawn error"}${outputSize === 0 ? " and produced no output" : ""}. ${tail}`,
      outputSize);
  }
  if (outputSize > MAX_INLINE_OUTPUT) {
    return fail(run.ms,
      `Rendered OK (${(outputSize / (1024 * 1024)).toFixed(1)} MB output) but ` +
      `outputs over ${(MAX_INLINE_OUTPUT / (1024 * 1024)).toFixed(0)} MB cannot ` +
      "return through the engine transport (that limit is what reset " +
      "large previews before). Export as JPEG at a lower quality, or " +
      "ask Muse to carry this export out via the Cloud Drive bridge.",
      outputSize);
  }
  const outBuf = await readFile(outputPath);
  const outputChunks: string[] = [];
  for (let i = 0; i < outBuf.length; i += 1024 * 1024) {
    outputChunks.push(outBuf.subarray(i, i + 1024 * 1024).toString("base64"));
  }
  const mergedSidecar = await readFile(`${outputPath}.pp3`, "utf8").catch(() => "");
  return {
    ok: true,
    ms: run.ms,
    inputSize,
    outputSize,
    outputChunks,
    sidecarPp3: mergedSidecar,
    usedRefs,
    missingRefs,
    detail: note ? `${note} ${tail}`.trim() : tail,
    ...NO_WORKING_COPY,
  };
}

/**
 * Generate the fast-preview working copy from a materialized original:
 * neutral develop, downscaled to WORKING_EDGE, JPEG q95. Returns the
 * engine time and output size, or throws with the engine tail.
 */
async function generateWorkingCopy(opts: {
  spaceDir: string;
  jobDir: string;
  jobInput: string;
  workingPath: string;
}): Promise<{ ms: number; size: number }> {
  const paths = await resolveEngine(opts.spaceDir);
  if (!paths) throw new Error("Engine bundle not found inside this Space.");
  await mkdir(join(paths.home, ".config", "RawTherapee5-dev", "profiles"), {
    recursive: true,
  }).catch(() => undefined);
  const neutralPath = join(opts.jobDir, "working-neutral.pp3");
  const resizePath = join(opts.jobDir, "working-resize.pp3");
  await writeFile(neutralPath, WORKING_NEUTRAL_PP3, "utf8");
  await writeFile(resizePath, WORKING_RESIZE_PP3, "utf8");
  const run = await runEngine(paths, [
    "-q", "-Y",
    "-p", neutralPath, "-p", resizePath,
    "-j95", "-js3",
    "-O", opts.workingPath, "-c", opts.jobInput,
  ], 180_000);
  let size = 0;
  try {
    size = (await stat(opts.workingPath)).size;
  } catch { size = 0; }
  if (run.timedOut || run.code !== 0 || size === 0) {
    const tail = `${run.stdout}\n${run.stderr}`.trim().slice(-400);
    throw new Error(
      `working-copy generation ${run.timedOut ? "timed out" : `exited ${run.code ?? "with a spawn error"}`}. ${tail}`,
    );
  }
  return { ms: run.ms, size };
}

/**
 * Mean luma of a rendered preview, measured engine-side: shrink the
 * output to 96 px neutral TIFF and average it. Best-effort (null on
 * any failure); only requested by the bootstrap self-test.
 */
async function measureOutputLuma(opts: {
  spaceDir: string;
  jobDir: string;
  outputPath: string;
}): Promise<number | null> {
  try {
    const paths = await resolveEngine(opts.spaceDir);
    if (!paths) return null;
    const neutralPath = join(opts.jobDir, "luma-neutral.pp3");
    const resizePath = join(opts.jobDir, "luma-resize.pp3");
    const tiffPath = join(opts.jobDir, "luma.tif");
    await writeFile(neutralPath, WORKING_NEUTRAL_PP3, "utf8");
    await writeFile(resizePath, LUMA_RESIZE_PP3, "utf8");
    const run = await runEngine(paths, [
      "-q", "-Y",
      "-p", neutralPath, "-p", resizePath,
      "-t", "-b8",
      "-O", tiffPath, "-c", opts.outputPath,
    ], 60_000);
    if (run.code !== 0) return null;
    return tiffMeanLuma(await readFile(tiffPath));
  } catch {
    return null;
  }
}

export const PrivilegedHandlers = definePrivilegedHandlers(Privileged, {
  async engineHealth({ spaceDir }) {
    const wd = workDir(spaceDir);
    const paths = await resolveEngine(spaceDir);
    if (!paths) {
      const bundle = enginePaths(spaceDir);
      return {
        ok: false,
        version: "",
        binaryPath: bundle.bin,
        forkCommit: FORK_COMMIT,
        detail:
          "Engine bundle not found inside this Space (rt-engine/rawtherapee-cli) and the spike build is not visible from here. Rebuild per rt-engine/BUILD-ENGINE.md in the Space folder (bundle build of firebird1919/rawtherapee dev), then check again.",
        workDir: wd,
      };
    }
    await mkdir(join(paths.home, ".config", "RawTherapee5-dev", "profiles"), {
      recursive: true,
    }).catch(() => undefined);
    // Durable-store visibility: can the engine handler read the Space's
    // own database/blob store directly? That decides whether large
    // originals can be materialized engine-side from DB chunks instead
    // of being shipped through the bounded privileged transport.
    const storeNote = await durableStoreNote(spaceDir);
    const run = await runEngine(paths, ["-h"], 20_000);
    const firstLine =
      `${run.stdout}\n${run.stderr}`.split("\n")
        .find((l) => l.trim().startsWith("RawTherapee, version")) ?? "";
    const ok = firstLine.includes("RawTherapee, version");
    return {
      ok,
      version: firstLine.trim(),
      binaryPath: paths.bin,
      forkCommit: FORK_COMMIT,
      detail: ok
        ? `Headless CLI responded in ${run.ms} ms (${paths.bundled ? "in-Space bundle" : "spike fallback"}). ${storeNote}`
        : `CLI did not report a version (exit ${run.code ?? "spawn error"}): ${(run.stderr || run.stdout).slice(-400)}`,
      workDir: wd,
    };
  },

  async verifyFromStore({ spaceDir, kind, ownerId, fileName }) {
    checkId(ownerId, "owner");
    const name = safeName(fileName);
    const dir = confined(spaceDir, "verify", ownerId);
    await rm(dir, { recursive: true, force: true });
    const db = await openStore(spaceDir);
    try {
      const size = await materializeFromStore(
        db,
        kind === "reference" ? "engine-reference" : "engine-photo",
        ownerId,
        join(dir, name),
      );
      return { ok: size > 0, size, detail: "" };
    } catch (err) {
      return {
        ok: false, size: 0,
        detail: err instanceof Error ? err.message : String(err),
      };
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  async renderFromStore({ spaceDir, jobId, photoId, fileName, references, layers, sidecarPp3, format, quality, preview, fastPreview, measureLuma }) {
    checkId(jobId, "job");
    checkId(photoId, "photo");
    const name = safeName(fileName);
    const jobDir = confined(spaceDir, "jobs", jobId);
    await rm(jobDir, { recursive: true, force: true });
    await mkdir(jobDir, { recursive: true });
    const refDir = join(jobDir, "references");
    await mkdir(refDir, { recursive: true });

    // Materialize references from the durable DB chunks inside this
    // call; only ids crossed the transport to get here. The input is
    // the cached working copy for fast previews when one is stored,
    // otherwise the original (from which the working copy is then
    // generated for this and later previews).
    const db = await openStore(spaceDir);
    const presentRefs: string[] = [];
    let workingReady = false;
    try {
      for (const ref of references) {
        checkId(ref.id, "reference");
        const refName = safeName(ref.name);
        await materializeFromStore(
          db, "engine-reference", ref.id, join(refDir, refName),
        );
        presentRefs.push(refName);
      }
      workingReady = preview && fastPreview &&
        storeChunkCount(db, "engine-working", photoId) > 0;
    } finally {
      db.close();
    }

    const workingPath = join(jobDir, "working.jpg");
    let jobInput = join(jobDir, name);
    let inputSize = 0;
    let usedWorkingCopy = false;
    let generatedWorkingCopy = false;
    let workingCopyMs = 0;
    let workingCopySize = 0;
    let workingCopyChunks: string[] = [];
    let fastNote = "";

    if (workingReady) {
      const db2 = await openStore(spaceDir);
      try {
        inputSize = await materializeFromStore(
          db2, "engine-working", photoId, workingPath,
        );
      } finally {
        db2.close();
      }
      jobInput = workingPath;
      usedWorkingCopy = true;
      workingCopySize = inputSize;
      fastNote =
        `Fast preview from cached ${WORKING_EDGE}px working copy ` +
        `(${(inputSize / 1024).toFixed(0)} KB); scale-dependent tools approximate.`;
    } else {
      const db2 = await openStore(spaceDir);
      try {
        inputSize = await materializeFromStore(
          db2, "engine-photo", photoId, jobInput,
        );
      } finally {
        db2.close();
      }
      if (preview && fastPreview) {
        const longEdge = await imageLongEdge(jobInput);
        if (longEdge !== null && longEdge <= WORKING_EDGE) {
          fastNote =
            `Original is already preview-sized (${longEdge}px long edge); ` +
            "rendered directly, no working copy needed.";
        } else {
          try {
            const gen = await generateWorkingCopy({
              spaceDir, jobDir, jobInput, workingPath,
            });
            workingCopyMs = gen.ms;
            workingCopySize = gen.size;
            generatedWorkingCopy = true;
            usedWorkingCopy = true;
            jobInput = workingPath;
            inputSize = gen.size;
            if (gen.size <= MAX_INLINE_OUTPUT) {
              const buf = await readFile(workingPath);
              for (let i = 0; i < buf.length; i += 1024 * 1024) {
                workingCopyChunks.push(
                  buf.subarray(i, i + 1024 * 1024).toString("base64"),
                );
              }
            }
            fastNote =
              `Fast preview: generated ${WORKING_EDGE}px working copy in ` +
              `${(gen.ms / 1000).toFixed(1)}s ` +
              `(${(gen.size / 1024).toFixed(0)} KB, cached for later previews); ` +
              "scale-dependent tools approximate.";
          } catch (err) {
            // Never break a preview over the optimization: fall back to
            // the full-res render and say so.
            fastNote =
              "Fast preview unavailable (" +
              (err instanceof Error ? err.message : String(err)) +
              "); rendered full-res instead.";
          }
        }
      }
    }

    const result = await runRenderJob({
      spaceDir, jobId, jobDir,
      jobInput, inputSize,
      refDir, presentRefs, layers, sidecarPp3, format, quality, preview,
    });
    result.usedWorkingCopy = usedWorkingCopy;
    result.generatedWorkingCopy = generatedWorkingCopy;
    result.workingCopyMs = workingCopyMs;
    result.workingCopySize = workingCopySize;
    result.workingCopyChunks = workingCopyChunks;
    if (generatedWorkingCopy) result.ms += workingCopyMs;
    if (fastNote) {
      result.detail = result.detail
        ? `${fastNote} ${result.detail}` : fastNote;
    }
    if (measureLuma && result.ok) {
      result.meanLuma = await measureOutputLuma({
        spaceDir, jobDir,
        outputPath: join(jobDir, `output.${format === "tiff" ? "tif" : "jpg"}`),
      });
    }
    return result;
  },

  async smokeRender({ spaceDir, pp3, references }) {
    const jobId = "smoke";
    const jobDir = confined(spaceDir, "jobs", jobId);
    await rm(jobDir, { recursive: true, force: true });
    await mkdir(jobDir, { recursive: true });
    const refDir = join(jobDir, "references");
    await mkdir(refDir, { recursive: true });

    // 24 MB synthetic input (ARW-sized): tiny JPEG padded with COM
    // segments, generated host-side so no bytes cross the transport.
    const tiny = Buffer.from(SMOKE_JPEG_B64, "base64");
    const target = 24 * 1024 * 1024;
    const padded = Buffer.alloc(target);
    tiny.copy(padded, 0, 0, 2); // SOI
    let off = 2;
    let remaining = target - tiny.length;
    while (remaining >= 4) {
      let payload = Math.min(remaining - 4, 65531);
      const leftover = remaining - (4 + payload);
      if (leftover > 0 && leftover < 4) payload -= 4 - leftover;
      padded[off] = 0xff;
      padded[off + 1] = 0xfe; // COM
      padded[off + 2] = (payload + 2) >> 8;
      padded[off + 3] = (payload + 2) & 0xff;
      padded.fill(0x78, off + 4, off + 4 + payload);
      off += 4 + payload;
      remaining -= 4 + payload;
    }
    tiny.copy(padded, off, 2);
    const jobInput = join(jobDir, "smoke-24mb.jpg");
    await writeFile(jobInput, padded);

    const db = await openStore(spaceDir);
    const presentRefs: string[] = [];
    try {
      for (const ref of references) {
        checkId(ref.id, "reference");
        const refName = safeName(ref.name);
        await materializeFromStore(
          db, "engine-reference", ref.id, join(refDir, refName),
        );
        presentRefs.push(refName);
      }
    } finally {
      db.close();
    }
    const result = await runRenderJob({
      spaceDir, jobId, jobDir, jobInput, inputSize: target,
      refDir, presentRefs,
      layers: pp3 ? [{ name: "Smoke profile", pp3 }] : [],
      sidecarPp3: null, format: "jpeg", quality: 92, preview: true,
    });
    return {
      ok: result.ok,
      inputSize: result.inputSize,
      outputSize: result.outputSize,
      usedRefs: result.usedRefs,
      missingRefs: result.missingRefs,
      detail: result.ok
        ? `24 MB synthetic preview render OK (${result.ms} ms, output ${result.outputSize} bytes). ${result.detail}`.trim()
        : `24 MB synthetic preview render failed: ${result.detail}`,
    };
  },

  async cancelRender({ jobId }) {
    const child = running.get(jobId);
    if (child) {
      child.kill("SIGKILL");
      running.delete(jobId);
      return { ok: true, wasRunning: true };
    }
    return { ok: true, wasRunning: false };
  },
});
