// RawTherapee Batch Editor actions.
//
// Privacy: private, owner-only Space. Every action checks the verified
// viewer; non-owners get nothing. The one exception is the Muse bridge to
// Muse Cloud Drive: a separate Space cannot call another Space's actions
// directly, so transfers run through the owner's Muse (ctx.agent.spawnTask),
// which calls the bridge actions below with a one-time job token. Task
// callbacks run without a viewer, so the token is the credential there.
//
// Rendering: the compiled RawTherapee CLI (owner's fork, GPL-3.0, invoked
// unmodified as a separate tool) runs on the host via the privileged
// contracts in server/src/privileged.ts. Originals are never modified:
// uploads are stored as blobs plus an engine work copy; edited results are
// separate files with a merged PP3 sidecar (-O provenance).

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { Privileged } from "@space/privileged";
import { and, asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { OWNER_PROFILES } from "./seedProfiles";
import { DCP_CATALOGUE } from "./dcpCatalogue";
import {
  AI_DIFF_THRESHOLDS, AI_SCENARIO_IDS, aiResultName, aiScenario,
  assessAiDifference, buildAiPrompt, buildAiRetryPrompt, effectiveAiText,
  type AiDifferenceMetrics, type AiStrength,
} from "./aiScenarios";

const ok = z.object({ ok: z.boolean() });

const curveMode = z.enum(["Standard","FilmLike","SatAndValueBlending","WeightedStd","Luminance","Perceptual"]);
const slidersSchema = z.object({
  exposure: z.number().min(-5).max(12),
  brightness: z.number().min(-100).max(100),
  contrast: z.number().min(-100).max(100),
  saturation: z.number().min(-100).max(100),
  highlightCompr: z.number().min(0).max(100),
  shadowCompr: z.number().min(0).max(100),
  vibrancePastels: z.number().min(-100).max(100),
  vibranceSaturated: z.number().min(-100).max(100),
  wbEnabled: z.boolean(),
  temperature: z.number().int().min(2000).max(12000),
  green: z.number().min(0.4).max(1.6),
  sharpenAmount: z.number().int().min(0).max(100),
  // RawTherapee Exposure panel (defaults keep pre-5.12-UI stored recipes valid)
  clipOOG: z.boolean().default(false),
  autoLevels: z.boolean().default(false),
  clipPercent: z.number().min(0).max(0.1).default(0.02),
  hrEnabled: z.boolean().default(false),
  hrMethod: z.enum(["Blend","InpaintOpposed","ColorPropagation","Inpaint"]).default("InpaintOpposed"),
  hrBlur: z.number().int().min(0).max(100).default(0),
  hrGain: z.number().min(0).max(5).default(1),
  black: z.number().int().min(-16384).max(32768).default(0),
  hlComprThreshold: z.number().int().min(0).max(100).default(0),
  curveMode: curveMode.default("Standard"),
  curveMode2: curveMode.default("Standard"),
  shEnabled: z.boolean().default(false),
  shHighlights: z.number().int().min(-100).max(100).default(0),
  shHighlightWidth: z.number().int().min(0).max(100).default(70),
  shShadows: z.number().int().min(-100).max(100).default(0),
  shShadowWidth: z.number().int().min(0).max(100).default(30),
  shLab: z.boolean().default(false),
  sharpenEnabled: z.boolean().default(true),
  localContrastEnabled: z.boolean().default(false),
  localContrastAmount: z.number().int().min(-100).max(100).default(0),
  localContrastRadius: z.number().int().min(0).max(100).default(50),
  microEnabled: z.boolean().default(false),
  microStrength: z.number().int().min(0).max(100).default(20),
  microContrast: z.number().int().min(0).max(100).default(10),
  microUniformity: z.number().int().min(0).max(100).default(50),
  impulseEnabled: z.boolean().default(false),
  impulseThreshold: z.number().int().min(0).max(100).default(50),
  nrEnabled: z.boolean().default(false),
  nrLuma: z.number().int().min(0).max(100).default(0),
  nrChroma: z.number().int().min(0).max(100).default(0),
  defringeEnabled: z.boolean().default(false),
  defringeRadius: z.number().min(0.5).max(5).default(2),
  defringeThreshold: z.number().int().min(0).max(100).default(13),
  dehazeEnabled: z.boolean().default(false),
  dehazeStrength: z.number().int().min(0).max(100).default(50),
});
type Sliders = z.infer<typeof slidersSchema>;

const NEUTRAL_SLIDERS: Sliders = slidersSchema.parse({
  exposure: 0, brightness: 0, contrast: 0, saturation: 0,
  highlightCompr: 0, shadowCompr: 0, vibrancePastels: 0, vibranceSaturated: 0,
  wbEnabled: false, temperature: 5500, green: 1, sharpenAmount: 0,
});

const queueSettingsSchema = z.object({
  outputMode: z.enum(["template", "folder"]).default("template"),
  template: z.string().max(200).default("%p1/converted/%f"),
  folder: z.string().max(200).default("Edited"),
  format: z.enum(["tiff16", "tiff16-uncompressed", "jpeg"]).default("tiff16-uncompressed"),
  bigTiff: z.boolean().default(false),
  saveParams: z.boolean().default(true),
  autoStart: z.boolean().default(true),
  jpegQuality: z.number().int().min(50).max(100).default(92),
});
type QueueSettings = z.infer<typeof queueSettingsSchema>;

/**
 * Connection to the user's Muse Cloud Drive Space. The Drive is a
 * separate Space and its display name is flexible (any name the user
 * chose when creating it), so the name and the import/export folders
 * are settings, never hard-coded. Transfers run through the owner's
 * Muse (bridge actions below) because no Space can call another
 * Space's storage directly.
 */
const cloudDriveSchema = z.object({
  driveName: z.string().trim().min(1).max(120).default("Muse Cloud Drive"),
  importFolder: z.string().trim().min(1).max(200).default("RawTherapee Test"),
  exportFolder: z.string().trim().min(1).max(200).default("Edited"),
});
type CloudDrive = z.infer<typeof cloudDriveSchema>;

/** Per-file cap for bridge exports (the bounded transport limit). */
const BRIDGE_EXPORT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Setup instructions other users (and their Muse) follow to connect a
 * Muse Cloud Drive to this editor. Served verbatim by the
 * getCloudDriveSetupGuide action and the in-app help dialog (copy /
 * download as .md), so there is exactly one source of truth.
 */
function cloudDriveGuide(cfg: CloudDrive): string {
  return `# Connect Muse Cloud Drive to the RawTherapee Batch Editor

These instructions connect this RawTherapee Batch Editor to a Muse
Cloud Drive so you can import photos from it and save edited exports
back into it. They are written for you and for your Muse: you can
paste this whole file into chat and ask Muse to follow it.

## How the connection works (read this first)

- The Cloud Drive and this editor are **separate Muse Spaces**. No
  Space can browse or call another Space's storage directly.
- Instead, everything runs **through your Muse**: tap the
  **Muse Cloud Drive** button beside **Add photos** — Muse lists
  your Drive and the editor opens a file-manager dialog with
  **Import** and **Export** tabs. Tap a folder to enter it, use the
  breadcrumb or Back to go up, check files (or a whole folder) and
  tap **Import selected**. The listing is a snapshot Muse just
  fetched, not a live view; tap **Refresh** after changing files in
  the Drive. Search and sort (name/date/size) work across the
  snapshot. Typing a folder name under **Advanced** and tapping
  **Start import** remains as a fallback. Exports work the same way:
  in the **Export** tab, navigate to the destination folder (or make
  a **New folder**) and tap **Save exports here**.
- When you import or export (or use "Save to Muse Cloud Drive" in
  the Queue tab), the editor asks your Muse to carry the files
  between the two Spaces, chunk by chunk, and report back. Progress
  and the final result (how many files, any skipped files or
  errors) appear in this editor next to the import/export controls.
- Importing a file that is **already in the editor** (same name and
  size) is skipped and reported as a duplicate, so importing twice by
  accident never creates a second copy. To remove a photo from the
  editor, tap the trash button on its card (or Select several, then
  Delete selected); that only removes the editor's copy.
- **Originals are never modified or deleted** in either direction.
  Imports copy files into the editor; exports write new edited copies
  (plus their .pp3 sidecars) into the Drive. If an export name already
  exists in the destination folder, Muse keeps both by adding a
  suffix and notes the rename.
- The Drive's **name is flexible**. It can be called "Muse Cloud
  Drive", "My Photos Drive", or anything else — what matters is that
  the name you enter in this editor matches the Space's display name
  exactly, so Muse can find it.

## Step 1 — Check whether you already have a Cloud Drive Space

Look through your Spaces for a private file-storage / cloud-drive
Space (any name). If you find one, note its exact display name and go
to Step 3. If you are not sure, ask Muse in chat:

> Do I already have a Muse Cloud Drive Space (a private file storage
> Space, under any name)? If yes, tell me its exact name.

## Step 2 — If you don't have one, ask Muse to create it

Ask Muse in chat (rename it if you like — the name is flexible):

> Please create a private Muse Cloud Drive Space for me, named
> "Muse Cloud Drive". It must be private and owner-only, with a real
> backend (its own database and blob storage), chunked upload,
> folders, search, trash, and file previews. No unauthenticated
> public URL, and no sending my files to third parties.

Wait until the Space exists and you can open it and upload a test
file. Then create two folders in it (names are flexible too, these
are the defaults this editor suggests):

- \`${cfg.importFolder}\` — originals you want to edit, with an optional
  \`Profiles\` subfolder for .pp3 processing profiles.
- \`${cfg.exportFolder}\` — where edited copies will be saved. (Muse
  creates the destination folder on export if it is missing.)

## Step 3 — Enter the connection in this editor

In the File Browser tab there are two buttons side by side:

- **Add photos** — one tap opens the native iOS sheet (Photo
  Library / Take Photo / Choose Files). It never touches the Cloud
  Drive.
- **Muse Cloud Drive** — the fourth source, set aside as its own
  button beside Add photos. It opens an iOS-picker-style dialog:
  **✕** to close, **Import | Export** segmented control, **✓** to
  confirm, a thumbnail grid (list view toggle retained), job
  status, and (under **Advanced**) a link to these instructions.

1. Tap **Muse Cloud Drive**.
2. If your Drive has a different name, open **Advanced** in the
   dialog and enter its exact display name (default:
   "${cfg.driveName}"), then tap **Refresh**. The typed import/export
   folders there (defaults "${cfg.importFolder}" / "${cfg.exportFolder}")
   are fallbacks; browsing is the primary path. The editor remembers
   these when you start an import or export.
3. The Queue tab's **Save to Muse Cloud Drive** controls take the
   same Drive name and destination folder, for saving exports
   per file or all at once.

## Step 4 — Import photos from the Drive (browse is the primary path)

1. Tap **Muse Cloud Drive** beside Add photos. **Import** opens
   at the Drive root as a 3-column thumbnail grid of that folder
   only: folder tiles first, then file tiles (real thumbnails when
   the listing could make them, otherwise a type tile like ARW/JPG).
   RAW/JPEG/TIFF/PNG/PP3/DCP/ICC/HaldCLUT are importable; HEIC and
   other types are greyed — tap one and it says why. Files already
   in the editor carry an "In editor" badge and are skipped.
2. Tap a folder tile to enter it; the breadcrumb
   (Drive / Digests / Wine Study) and **‹** go up. Tap file tiles
   to select — blue outline + check badge, tap again to deselect —
   or drag/swipe across tiles to select a range, iOS-style. A
   folder tile's check circle selects its importable contents
   recursively. Selection persists while you navigate between
   folders, and the count is always in the bottom pill. The search
   button in the pill expands search across the whole snapshot;
   **Select all here** / **Clear** sit beside the pill; the
   grid/list toggle and sort are in the breadcrumb row.
3. Tap the pill (**N selected · Import**) or the **✓** at top
   right — only the selected items are
   carried over, in ~1 MB chunks, and the photos appear in the File
   Browser grid when it finishes. The status line shows
   pending → done/failed with counts, skipped files, and errors.
   Tap **Refresh** to re-list the Drive after adding files there.
4. Fallback (typed folder): under **Advanced**, enter a folder name
   and tap **Start import** to import everything importable in it
   (and its \`Profiles\` subfolder).
5. HEIC/HEIF files are skipped and noted: RawTherapee cannot develop
   them. Convert to JPEG/TIFF first, or import the RAW file.

## Step 5 — Save edited exports into the Drive

1. Approve photos, queue exports in the Queue tab, and wait for them
   to finish. JPEG exports are the reliable path.
2. Tap **Muse Cloud Drive** beside Add photos and switch to the
   **Export**. Navigate the same grid to the destination folder
   (tap folder tiles to enter, breadcrumb/‹ to go up), or tap
   **New folder** to create one on save, then tap the pill
   (**Save N exports here**) or the **✓** at top right. The
   destination path is shown above the grid. Alternatively, in
   the Queue tab's Exports list tap **Save to Muse Cloud Drive** on
   one export (or Save all there). With no exports yet, the button
   explains that exports must be queued first.
   Edited copies and their merged .pp3 sidecars are staged here and
   Muse writes them into the destination folder, creating it if
   needed and never overwriting originals.
3. Size limit: each file sent through the bridge must be **4 MB or
   smaller** (the transport limit; full-res 16-bit TIFF exports
   usually exceed it and are refused with an explicit message). For
   the Drive, export JPEG; keep TIFF masters via ZIP download.

## Privacy boundaries

- Both Spaces are private and owner-only; the bridge only runs when
  you start an import/export here, and each job uses a one-time token
  that stops working when the job completes.
- Files move only between your two Spaces, carried by your Muse.
  Nothing is uploaded to a third party and no public link is created.
- Deleting a photo or export in this editor never deletes anything in
  the Cloud Drive, and vice versa.

## Troubleshooting

- **"No Cloud Drive Space found" / import fails immediately** — the
  Drive name entered here does not match any of your Spaces. Check
  the exact display name (Step 1), fix it in the Muse Cloud Drive dialog, and
  retry. If you truly have no Drive yet, do Step 2 first.
- **Browse shows an empty or stale tree** — the listing is a
  snapshot. Tap **Refresh listing**; if it stays empty, check the
  Drive name matches exactly (Step 1) and that files are really in
  the Drive (not in trash).
- **Import finishes with 0 files** — the checked selection (or the
  typed source folder and its \`Profiles\` subfolder) held nothing
  importable, or the folder name differs from what you entered.
  Browse the Drive to confirm what is actually there, then retry.
- **A file was skipped** — the detail note says why: HEIC/HEIF and
  other unsupported types are skipped, as are files whose transfer
  was incomplete. Convert HEIC to JPEG/TIFF or use the RAW original.
- **Export refused as too large** — that file is over the 4 MB bridge
  limit (typical for 16-bit TIFF). Re-export as JPEG for the Drive,
  or use ZIP download for the TIFF master.
- **Job stuck on pending** — Muse is still carrying files (large
  RAW files take a while at ~1 MB per chunk). Leave it; the status
  updates here automatically. If it ends as failed, the detail note
  gives the reason — fix that and start the import/export again.
- **Name mismatch after renaming the Drive** — update the Drive name
  in the **Muse Cloud Drive** dialog (and the Queue tab export
  controls); the editor remembers the new name from then on.
- **A transfer seems stuck on pending** — if it has been marked
  running for over 30 minutes, the dialog says so and lets you start
  again; the new job replaces the stuck one.
`;
}
const snapshotSchema = z.object({
  id: z.string(), name: z.string(), createdAt: z.number(),
  baseProfileId: z.string(), sliders: slidersSchema,
});

// Example series adjustment from the engine spike: the partial PP3 that was
// verified rendering the owner's dim sushi-counter photo (0.65 s, EXIF
// partially retained). Seeded once into the profile library as an example.
const SUSHI_EXAMPLE_PP3 = `[Exposure]
Auto=false
Compensation=0.3
Brightness=3
Contrast=12
Saturation=5
HighlightCompr=60
ShadowCompr=35

[Vibrance]
Enabled=true
Pastels=20
Saturated=5

[White Balance]
Setting=Custom
Temperature=5800
Green=1.02

[Sharpening]
Enabled=true
Method=deconv
DeconvRadius=0.75
DeconvAmount=60
DeconvDamping=20
DeconvIterations=30
`;

const SUPPORTED_EXT = new Set([
  "arw", "dng", "cr2", "cr3", "nef", "raf", "orf", "rw2", "pef", "srw",
  "jpg", "jpeg", "tif", "tiff", "png",
]);

function isOwner(ctx: Ctx): boolean {
  return ctx.viewer?.isOwner === true;
}
function requireOwner(ctx: Ctx): void {
  if (!isOwner(ctx)) throw new Error("This editor is private to its owner.");
}
function uid(): string {
  return crypto.randomUUID();
}
function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}
function mimeOf(name: string, fallback: string): string {
  const ext = extOf(name);
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "tif" || ext === "tiff") return "image/tiff";
  if (ext === "pp3") return "text/plain";
  return fallback || "application/octet-stream";
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function hashText(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** External files a PP3 references by path (DCP/ICC input profile, HaldCLUT). */
export function externalRefsOf(pp3: string): Array<{ kind: string; path: string; basename: string }> {
  const refs: Array<{ kind: string; path: string; basename: string }> = [];
  const base = (path: string) => path.split(/[\\/]/).pop() ?? path;
  for (const line of pp3.split("\n")) {
    const m = /^(InputProfile|OutputProfile|ClutFilename|DarkFrame|FlatFieldFile)\s*=\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1] ?? "";
    let value = (m[2] ?? "").trim();
    if (!value || value === "(embedded)" || value === "(camera)" || value === "None") continue;
    if (value.startsWith("file:")) value = value.slice(5);
    if (!/\.(dcp|icc|icm|tif|tiff|png|jpg|jpeg)$/i.test(value)) continue;
    refs.push({
      kind: key === "ClutFilename" ? "HaldCLUT" : key === "InputProfile" ? "Camera profile (DCP/ICC)" : key,
      path: value,
      basename: base(value),
    });
  }
  return refs;
}

/**
 * Tool values a PP3 carries, for the Processing Profiles panel.
 *
 * Loading a profile in desktop RawTherapee replaces the current tool
 * values with the profile's, so selecting a base profile here sets the
 * sliders to these values. Only the keys the tool panel covers are
 * parsed (clamped to the slider schema); everything else in the profile
 * (tone-curve shapes, wavelet, vignette, color management, ...) still
 * reaches the engine through the base-profile layer itself.
 */
export function pp3ToSliders(pp3: string, base: Sliders = NEUTRAL_SLIDERS): Sliders {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const rawLine of pp3.split("\n")) {
    const line = rawLine.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      current = new Map();
      sections.set(header[1] ?? "", current);
      continue;
    }
    const eqAt = line.indexOf("=");
    if (current && eqAt > 0) {
      current.set(line.slice(0, eqAt).trim(), line.slice(eqAt + 1).trim());
    }
  }
  const get = (section: string, key: string): string | null =>
    sections.get(section)?.get(key) ?? null;
  const clamp = (v: number, min: number, max: number) =>
    Math.min(max, Math.max(min, v));
  const num = (
    section: string, key: string, fallback: number,
    min: number, max: number, round = false,
  ): number => {
    const raw = get(section, key);
    const v = raw === null ? NaN : Number(raw);
    if (!Number.isFinite(v)) return fallback;
    return clamp(round ? Math.round(v) : v, min, max);
  };
  const bool = (section: string, key: string, fallback: boolean): boolean => {
    const raw = get(section, key)?.toLowerCase();
    return raw === "true" ? true : raw === "false" ? false : fallback;
  };
  const curve = (key: string, fallback: Sliders["curveMode"]): Sliders["curveMode"] => {
    const raw = get("Exposure", key);
    const modes = ["Standard", "FilmLike", "SatAndValueBlending", "WeightedStd", "Luminance", "Perceptual"];
    return raw !== null && modes.includes(raw) ? (raw as Sliders["curveMode"]) : fallback;
  };
  const hrRaw = get("HLRecovery", "Method");
  const hrMethods = ["Blend", "InpaintOpposed", "ColorPropagation", "Inpaint"];
  const wbSetting = get("White Balance", "Setting");
  const localAmountRaw = get("Local Contrast", "Amount");
  const localAmount = localAmountRaw === null ? NaN : Number(localAmountRaw);
  return {
    exposure: num("Exposure", "Compensation", base.exposure, -5, 12),
    brightness: num("Exposure", "Brightness", base.brightness, -100, 100),
    contrast: num("Exposure", "Contrast", base.contrast, -100, 100),
    saturation: num("Exposure", "Saturation", base.saturation, -100, 100),
    highlightCompr: num("Exposure", "HighlightCompr", base.highlightCompr, 0, 100),
    shadowCompr: num("Exposure", "ShadowCompr", base.shadowCompr, 0, 100),
    vibrancePastels: num("Vibrance", "Pastels", base.vibrancePastels, -100, 100),
    vibranceSaturated: num("Vibrance", "Saturated", base.vibranceSaturated, -100, 100),
    wbEnabled: bool("White Balance", "Enabled", wbSetting !== null ? true : base.wbEnabled),
    temperature: num("White Balance", "Temperature", base.temperature, 2000, 12000, true),
    green: num("White Balance", "Green", base.green, 0.4, 1.6),
    sharpenAmount: num("Sharpening", "DeconvAmount", base.sharpenAmount, 0, 100, true),
    clipOOG: bool("Exposure", "ClampOOG", base.clipOOG),
    autoLevels: bool("Exposure", "Auto", base.autoLevels),
    clipPercent: num("Exposure", "Clip", base.clipPercent, 0, 0.1),
    hrEnabled: bool("HLRecovery", "Enabled", base.hrEnabled),
    hrMethod: hrRaw !== null && hrMethods.includes(hrRaw)
      ? (hrRaw as Sliders["hrMethod"]) : base.hrMethod,
    hrBlur: num("HLRecovery", "Hlbl", base.hrBlur, 0, 100, true),
    hrGain: num("HLRecovery", "Hlth", base.hrGain, 0, 5),
    black: num("Exposure", "Black", base.black, -16384, 32768, true),
    hlComprThreshold: num("Exposure", "HighlightComprThreshold", base.hlComprThreshold, 0, 100, true),
    curveMode: curve("CurveMode", base.curveMode),
    curveMode2: curve("CurveMode2", base.curveMode2),
    shEnabled: bool("Shadows & Highlights", "Enabled", base.shEnabled),
    shHighlights: num("Shadows & Highlights", "Highlights", base.shHighlights, -100, 100, true),
    shHighlightWidth: num("Shadows & Highlights", "HighlightTonalWidth", base.shHighlightWidth, 0, 100, true),
    shShadows: num("Shadows & Highlights", "Shadows", base.shShadows, -100, 100, true),
    shShadowWidth: num("Shadows & Highlights", "ShadowTonalWidth", base.shShadowWidth, 0, 100, true),
    shLab: bool("Shadows & Highlights", "Lab", base.shLab),
    sharpenEnabled: bool("Sharpening", "Enabled", base.sharpenEnabled),
    localContrastEnabled: bool("Local Contrast", "Enabled", base.localContrastEnabled),
    // PP3 Local Contrast Amount is -1..1; the slider shows percent.
    localContrastAmount: Number.isFinite(localAmount)
      ? clamp(Math.round(localAmount * 100), -100, 100)
      : base.localContrastAmount,
    localContrastRadius: num("Local Contrast", "Radius", base.localContrastRadius, 0, 100, true),
    microEnabled: bool("SharpenMicro", "Enabled", base.microEnabled),
    microStrength: num("SharpenMicro", "Strength", base.microStrength, 0, 100, true),
    microContrast: num("SharpenMicro", "Contrast", base.microContrast, 0, 100, true),
    microUniformity: num("SharpenMicro", "Uniformity", base.microUniformity, 0, 100, true),
    impulseEnabled: bool("Impulse Denoising", "Enabled", base.impulseEnabled),
    impulseThreshold: num("Impulse Denoising", "Threshold", base.impulseThreshold, 0, 100, true),
    nrEnabled: bool("Directional Pyramid Denoising", "Enabled", base.nrEnabled),
    nrLuma: num("Directional Pyramid Denoising", "Luma", base.nrLuma, 0, 100, true),
    nrChroma: num("Directional Pyramid Denoising", "Chroma", base.nrChroma, 0, 100, true),
    defringeEnabled: bool("Defringing", "Enabled", base.defringeEnabled),
    defringeRadius: num("Defringing", "Radius", base.defringeRadius, 0.5, 5),
    defringeThreshold: num("Defringing", "Threshold", base.defringeThreshold, 0, 100, true),
    dehazeEnabled: bool("Dehaze", "Enabled", base.dehazeEnabled),
    dehazeStrength: num("Dehaze", "Strength", base.dehazeStrength, 0, 100, true),
  };
}

/**
 * Series-adjustment partial PP3 layered over the base profile: only the
 * tool values that differ from the baseline (the base profile's own
 * values, or neutral with no base) are written. Writing the full slider
 * set instead would silently rewrite profile semantics the panel cannot
 * represent -- e.g. a profile's Setting=Camera white balance would
 * become Custom, and a disabled USM sharpening section would come back
 * as enabled deconvolution. A value the owner moves back to zero still
 * overrides the profile, because it differs from the baseline.
 */
export function slidersAdjustmentPp3(
  s: Sliders,
  baseline: Sliders = NEUTRAL_SLIDERS,
): string {
  const b = baseline;
  const differs = (x: number, y: number) => Math.abs(x - y) > 1e-9;
  const parts: string[] = [];
  const exp: string[] = [];
  if (s.clipOOG !== b.clipOOG) exp.push(`ClampOOG=${s.clipOOG}`);
  if (
    s.autoLevels !== b.autoLevels ||
    (s.autoLevels && differs(s.clipPercent, b.clipPercent)) ||
    (!s.autoLevels && differs(s.exposure, b.exposure))
  ) {
    exp.push(`Auto=${s.autoLevels}`);
    exp.push(s.autoLevels
      ? `Clip=${Number(s.clipPercent.toFixed(4))}`
      : `Compensation=${Number(s.exposure.toFixed(4))}`);
  }
  if (differs(s.brightness, b.brightness)) exp.push(`Brightness=${Math.round(s.brightness)}`);
  if (differs(s.contrast, b.contrast)) exp.push(`Contrast=${Math.round(s.contrast)}`);
  if (differs(s.saturation, b.saturation)) exp.push(`Saturation=${Math.round(s.saturation)}`);
  if (differs(s.black, b.black)) exp.push(`Black=${Math.round(s.black)}`);
  if (differs(s.highlightCompr, b.highlightCompr)) exp.push(`HighlightCompr=${Math.round(s.highlightCompr)}`);
  if (differs(s.hlComprThreshold, b.hlComprThreshold)) exp.push(`HighlightComprThreshold=${Math.round(s.hlComprThreshold)}`);
  if (differs(s.shadowCompr, b.shadowCompr)) exp.push(`ShadowCompr=${Math.round(s.shadowCompr)}`);
  if (s.curveMode !== b.curveMode) exp.push(`CurveMode=${s.curveMode}`);
  if (s.curveMode2 !== b.curveMode2) exp.push(`CurveMode2=${s.curveMode2}`);
  if (exp.length) parts.push(`[Exposure]\n${exp.join("\n")}`);
  if (s.hrEnabled !== b.hrEnabled && !s.hrEnabled) {
    parts.push("[HLRecovery]\nEnabled=false");
  } else if (
    s.hrEnabled &&
    (s.hrEnabled !== b.hrEnabled || s.hrMethod !== b.hrMethod ||
      differs(s.hrBlur, b.hrBlur) || differs(s.hrGain, b.hrGain))
  ) {
    parts.push(`[HLRecovery]\nEnabled=true\nMethod=${s.hrMethod}\nHlbl=${Math.round(s.hrBlur)}\nHlth=${s.hrGain}`);
  }
  if (s.shEnabled !== b.shEnabled && !s.shEnabled) {
    parts.push("[Shadows & Highlights]\nEnabled=false");
  } else if (
    s.shEnabled &&
    (s.shEnabled !== b.shEnabled || differs(s.shHighlights, b.shHighlights) ||
      differs(s.shHighlightWidth, b.shHighlightWidth) ||
      differs(s.shShadows, b.shShadows) ||
      differs(s.shShadowWidth, b.shShadowWidth) || s.shLab !== b.shLab)
  ) {
    parts.push(`[Shadows & Highlights]\nEnabled=true\nHighlights=${Math.round(s.shHighlights)}\nHighlightTonalWidth=${Math.round(s.shHighlightWidth)}\nShadows=${Math.round(s.shShadows)}\nShadowTonalWidth=${Math.round(s.shShadowWidth)}\nLab=${s.shLab}`);
  }
  if (differs(s.vibrancePastels, b.vibrancePastels) || differs(s.vibranceSaturated, b.vibranceSaturated)) {
    parts.push(`[Vibrance]\nEnabled=true\nPastels=${Math.round(s.vibrancePastels)}\nSaturated=${Math.round(s.vibranceSaturated)}`);
  }
  if (s.wbEnabled !== b.wbEnabled && !s.wbEnabled) {
    parts.push("[White Balance]\nEnabled=false");
  } else if (
    s.wbEnabled &&
    (s.wbEnabled !== b.wbEnabled || differs(s.temperature, b.temperature) ||
      differs(s.green, b.green))
  ) {
    parts.push(`[White Balance]\nEnabled=true\nSetting=Custom\nTemperature=${Math.round(s.temperature)}\nGreen=${s.green}`);
  }
  if (s.localContrastEnabled !== b.localContrastEnabled && !s.localContrastEnabled) {
    parts.push("[Local Contrast]\nEnabled=false");
  } else if (
    s.localContrastEnabled &&
    (s.localContrastEnabled !== b.localContrastEnabled ||
      differs(s.localContrastRadius, b.localContrastRadius) ||
      differs(s.localContrastAmount, b.localContrastAmount))
  ) {
    parts.push(`[Local Contrast]\nEnabled=true\nRadius=${Math.round(s.localContrastRadius)}\nAmount=${s.localContrastAmount / 100}`);
  }
  if (s.sharpenEnabled !== b.sharpenEnabled && !s.sharpenEnabled) {
    parts.push("[Sharpening]\nEnabled=false");
  } else if (
    s.sharpenEnabled &&
    (s.sharpenEnabled !== b.sharpenEnabled || differs(s.sharpenAmount, b.sharpenAmount))
  ) {
    parts.push(`[Sharpening]\nEnabled=true\nMethod=deconv\nDeconvRadius=0.75\nDeconvAmount=${Math.round(s.sharpenAmount)}\nDeconvDamping=20\nDeconvIterations=30`);
  }
  if (s.microEnabled !== b.microEnabled && !s.microEnabled) {
    parts.push("[SharpenMicro]\nEnabled=false");
  } else if (
    s.microEnabled &&
    (s.microEnabled !== b.microEnabled || differs(s.microStrength, b.microStrength) ||
      differs(s.microContrast, b.microContrast) ||
      differs(s.microUniformity, b.microUniformity))
  ) {
    parts.push(`[SharpenMicro]\nEnabled=true\nStrength=${Math.round(s.microStrength)}\nContrast=${Math.round(s.microContrast)}\nUniformity=${Math.round(s.microUniformity)}`);
  }
  if (s.impulseEnabled !== b.impulseEnabled && !s.impulseEnabled) {
    parts.push("[Impulse Denoising]\nEnabled=false");
  } else if (
    s.impulseEnabled &&
    (s.impulseEnabled !== b.impulseEnabled || differs(s.impulseThreshold, b.impulseThreshold))
  ) {
    parts.push(`[Impulse Denoising]\nEnabled=true\nThreshold=${Math.round(s.impulseThreshold)}`);
  }
  if (s.nrEnabled !== b.nrEnabled && !s.nrEnabled) {
    parts.push("[Directional Pyramid Denoising]\nEnabled=false");
  } else if (
    s.nrEnabled &&
    (s.nrEnabled !== b.nrEnabled || differs(s.nrLuma, b.nrLuma) ||
      differs(s.nrChroma, b.nrChroma))
  ) {
    parts.push(`[Directional Pyramid Denoising]\nEnabled=true\nLuma=${Math.round(s.nrLuma)}\nChroma=${Math.round(s.nrChroma)}`);
  }
  if (s.defringeEnabled !== b.defringeEnabled && !s.defringeEnabled) {
    parts.push("[Defringing]\nEnabled=false");
  } else if (
    s.defringeEnabled &&
    (s.defringeEnabled !== b.defringeEnabled ||
      differs(s.defringeRadius, b.defringeRadius) ||
      differs(s.defringeThreshold, b.defringeThreshold))
  ) {
    parts.push(`[Defringing]\nEnabled=true\nRadius=${s.defringeRadius}\nThreshold=${Math.round(s.defringeThreshold)}`);
  }
  if (s.dehazeEnabled !== b.dehazeEnabled && !s.dehazeEnabled) {
    parts.push("[Dehaze]\nEnabled=false");
  } else if (
    s.dehazeEnabled &&
    (s.dehazeEnabled !== b.dehazeEnabled || differs(s.dehazeStrength, b.dehazeStrength))
  ) {
    parts.push(`[Dehaze]\nEnabled=true\nStrength=${Math.round(s.dehazeStrength)}`);
  }
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

/**
 * Per-photo sidecar PP3 (last layer, -s). PP3 layering replaces values, so
 * the exposure written here is series exposure + per-photo tweak.
 */
function sidecarPp3(
  sliders: Sliders,
  tweakExposure: number,
  tweakTemp: number | null,
): string | null {
  const parts: string[] = [];
  if (tweakExposure !== 0) {
    parts.push(
      `[Exposure]\nAuto=false\nCompensation=${(sliders.exposure + tweakExposure).toFixed(2)}`,
    );
  }
  if (tweakTemp !== null) {
    parts.push(
      `[White Balance]\nSetting=Custom\nTemperature=${tweakTemp}\nGreen=${sliders.wbEnabled ? sliders.green : 1}`,
    );
  }
  return parts.length ? `${parts.join("\n\n")}\n` : null;
}

async function getSetting(ctx: Ctx, key: string): Promise<string> {
  const rows = await ctx.db<typeof schema>().select().from(schema.settings)
    .where(eq(schema.settings.key, key));
  return rows[0]?.value ?? "";
}
async function setSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await getSetting(ctx, key);
  if (existing === "" && value === "") return;
  const rows = await db.select().from(schema.settings).where(eq(schema.settings.key, key));
  if (rows.length) {
    await db.update(schema.settings).set({ value }).where(eq(schema.settings.key, key));
  } else {
    await db.insert(schema.settings).values({ key, value });
  }
}
async function loadCloudDrive(ctx: Ctx): Promise<CloudDrive> {
  try {
    const raw = await getSetting(ctx, "cloudDrive");
    if (raw) return cloudDriveSchema.parse(JSON.parse(raw));
  } catch { /* fall through to defaults */ }
  return cloudDriveSchema.parse({});
}
async function saveCloudDrive(ctx: Ctx, cfg: CloudDrive): Promise<void> {
  await setSetting(ctx, "cloudDrive", JSON.stringify(cloudDriveSchema.parse(cfg)));
}

async function loadSliders(ctx: Ctx): Promise<Sliders> {
  try {
    const raw = await getSetting(ctx, "sliders");
    if (raw) return slidersSchema.parse(JSON.parse(raw));
  } catch { /* fall through to neutral */ }
  return NEUTRAL_SLIDERS;
}

async function chunkRows(ctx: Ctx, ownerKind: string, ownerId: string, fileName?: string) {
  const db = ctx.db<typeof schema>();
  const where = fileName === undefined
    ? and(eq(schema.stagingChunks.ownerKind, ownerKind), eq(schema.stagingChunks.ownerId, ownerId))
    : and(
        eq(schema.stagingChunks.ownerKind, ownerKind),
        eq(schema.stagingChunks.ownerId, ownerId),
        eq(schema.stagingChunks.fileName, fileName),
      );
  return db.select().from(schema.stagingChunks).where(where).orderBy(asc(schema.stagingChunks.idx));
}
async function clearChunks(ctx: Ctx, ownerKind: string, ownerId: string, fileName?: string) {
  const db = ctx.db<typeof schema>();
  const where = fileName === undefined
    ? and(eq(schema.stagingChunks.ownerKind, ownerKind), eq(schema.stagingChunks.ownerId, ownerId))
    : and(
        eq(schema.stagingChunks.ownerKind, ownerKind),
        eq(schema.stagingChunks.ownerId, ownerId),
        eq(schema.stagingChunks.fileName, fileName),
      );
  await db.delete(schema.stagingChunks).where(where);
}
function assemble(rows: { data: string }[]): Uint8Array {
  const parts = rows.map((r) => b64ToBytes(r.data));
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { bytes.set(p, off); off += p.length; }
  return bytes;
}

/**
 * Engine-source chunks: the durable copy renders materialize from.
 *
 * The privileged work dir is not shared between calls, and shipping a
 * whole original in one privileged call resets the transport (read
 * ECONNRESET on a 9.2 MB JPEG, ~12 MB of base64, 2026-12-28). The engine
 * handler can, however, read this Space's durable database directly
 * (node:sqlite read-only), so renders pass only ids: the handler
 * materializes the original + references from these DB chunks
 * (ownerKind "engine-photo" / "engine-reference") inside the render
 * call. No privileged call carries file bytes in either direction except
 * the bounded render output (previews are small; oversized exports fail
 * with an explicit size message).
 */
async function moveChunksToEngine(
  ctx: Ctx,
  fromKind: string,
  fromId: string,
  toKind: "engine-photo" | "engine-reference",
  toId: string,
  fileName?: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await clearChunks(ctx, toKind, toId);
  const where = fileName === undefined
    ? and(eq(schema.stagingChunks.ownerKind, fromKind), eq(schema.stagingChunks.ownerId, fromId))
    : and(
        eq(schema.stagingChunks.ownerKind, fromKind),
        eq(schema.stagingChunks.ownerId, fromId),
        eq(schema.stagingChunks.fileName, fileName),
      );
  await db.update(schema.stagingChunks)
    .set({ ownerKind: toKind, ownerId: toId })
    .where(where);
}

/** Owner ids that have durable engine-source chunks of the given kind. */
async function engineReadyIds(
  ctx: Ctx,
  kind: "engine-photo" | "engine-reference" | "engine-working",
): Promise<Set<string>> {
  const rows = await ctx.db<typeof schema>()
    .select({ ownerId: schema.stagingChunks.ownerId })
    .from(schema.stagingChunks)
    .where(eq(schema.stagingChunks.ownerKind, kind));
  return new Set(rows.map((r) => r.ownerId));
}

/**
 * Store a generated fast-preview working copy (returned by the engine
 * handler as base64 chunks) as durable DB chunks the handler
 * materializes directly on later previews. Replaces any previous copy.
 */
async function storeWorkingCopy(
  ctx: Ctx,
  photoId: string,
  chunks: string[],
): Promise<void> {
  if (!chunks.length) return;
  const db = ctx.db<typeof schema>();
  await clearChunks(ctx, "engine-working", photoId);
  for (let i = 0; i < chunks.length; i++) {
    await db.insert(schema.stagingChunks).values({
      ownerKind: "engine-working", ownerId: photoId,
      fileName: "working.jpg", mime: "image/jpeg",
      idx: i, total: chunks.length, data: chunks[i] ?? "",
    });
  }
}

/**
 * A recipe with an enabled crop carries full-res crop coordinates;
 * applying it to the 1280 px working copy would crop the wrong region,
 * so cropped previews render full-res exact instead of fast.
 */
function recipeHasCrop(texts: string[]): boolean {
  for (const text of texts) {
    let inCrop = false;
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      const header = /^\[(.+)\]$/.exec(line);
      if (header) {
        inCrop = (header[1] ?? "").toLowerCase() === "crop";
        continue;
      }
      if (inCrop && /^Enabled\s*=\s*true$/i.test(line)) return true;
    }
  }
  return false;
}

/**
 * Engine verification at upload/finish time: the handler materializes the
 * file from its durable DB chunks and reports the assembled size. Call
 * after the chunks have been moved to their engine ownerKind. Non-fatal:
 * the stored bytes are durable regardless; renders re-materialize.
 */
async function verifyEngineFile(
  ctx: Ctx,
  kind: "photo" | "reference",
  ownerId: string,
  fileName: string,
): Promise<{ ok: boolean; size: number; detail: string }> {
  try {
    return await ctx.executePrivileged(Privileged.verifyFromStore, {
      spaceDir: ctx.spaceDir, kind, ownerId, fileName,
    });
  } catch (err) {
    return {
      ok: false, size: 0,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Store a reference file's blob + row, upserting by file name
 * (case-insensitive) so re-uploading/restoring an already-stored reference
 * (e.g. the Leica/Sony DCPs and HaldCLUT uploaded before the engine-copy
 * fix) replaces it in place instead of duplicating or losing it. The
 * caller moves the upload chunks to "engine-reference"/<returned id>.
 */
async function storeReferenceBlob(
  ctx: Ctx,
  name: string,
  bytes: Uint8Array,
  preferredId: string,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const existing = (await db.select().from(schema.referenceFiles))
    .find((r) => r.name.toLowerCase() === name.toLowerCase());
  const id = existing?.id ?? preferredId;
  const blobKey = existing?.blobKey ?? `references/${id}`;
  await ctx.blobs.put(blobKey, bytes, { contentType: "application/octet-stream" });
  if (existing) {
    await db.update(schema.referenceFiles)
      .set({ name, size: bytes.length, blobKey })
      .where(eq(schema.referenceFiles.id, id));
  } else {
    await db.insert(schema.referenceFiles).values({
      id, name, size: bytes.length, blobKey, createdAt: Date.now(),
    });
  }
  return id;
}

/**
 * Duplicate guard for every import path (direct upload, typed-folder
 * bridge import, browse-selected bridge import): a photo with the same
 * file name (case-insensitive) and byte size is already in the editor,
 * so re-importing it is skipped and reported instead of creating a
 * second copy. No content hash is stored, so name+size is the identity;
 * a same-name file with a different size imports normally.
 */
async function findDuplicatePhoto(ctx: Ctx, name: string, size: number) {
  if (size <= 0) return undefined;
  const rows = await ctx.db<typeof schema>().select().from(schema.photos);
  return rows.find(
    (p) => p.name.toLowerCase() === name.toLowerCase() && p.size === size,
  );
}

/** Remove one photo and everything derived from it in this editor. */
async function deleteOnePhoto(ctx: Ctx, photoId: string): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const photo = (await db.select().from(schema.photos)
    .where(eq(schema.photos.id, photoId)))[0];
  if (!photo) return false;
  await ctx.blobs.delete(photo.blobKey).catch(() => undefined);
  if (photo.beforeBlobKey) await ctx.blobs.delete(photo.beforeBlobKey).catch(() => undefined);
  if (photo.afterBlobKey) await ctx.blobs.delete(photo.afterBlobKey).catch(() => undefined);
  const exportRows = await db.select().from(schema.exports)
    .where(eq(schema.exports.photoId, photoId));
  for (const e of exportRows) await ctx.blobs.delete(e.blobKey).catch(() => undefined);
  await db.delete(schema.exports).where(eq(schema.exports.photoId, photoId));
  await db.delete(schema.renders).where(eq(schema.renders.photoId, photoId));
  await db.delete(schema.photos).where(eq(schema.photos.id, photoId));
  await clearChunks(ctx, "engine-photo", photoId);
  await clearChunks(ctx, "engine-working", photoId);
  return true;
}

async function jobByToken(ctx: Ctx, token: string) {
  const rows = await ctx.db<typeof schema>().select().from(schema.bridgeJobs)
    .where(eq(schema.bridgeJobs.token, token));
  const job = rows[0];
  if (!job) throw new Error("Bridge job not found or token invalid.");
  if (job.status === "done" || job.status === "failed") {
    throw new Error(`Bridge job already ${job.status}.`);
  }
  return job;
}

const photoOut = z.object({
  id: z.string(), name: z.string(), mime: z.string(), size: z.number(),
  source: z.string(), series: z.string(), approved: z.boolean(),
  tweakExposure: z.number(), tweakTemp: z.number().nullable(),
  meanLuma: z.number().nullable(), inputReady: z.boolean(),
  // Cached 1280 px working copy stored, so previews render fast.
  workingCopyReady: z.boolean(),
  beforeUrl: z.string().nullable(), afterUrl: z.string().nullable(),
  originalUrl: z.string(),
  afterStale: z.boolean(), createdAt: z.number(),
  rank: z.number(), colorLabel: z.string(),
});
const profileOut = z.object({
  id: z.string(), name: z.string(), pp3: z.string(), source: z.string(),
  // Tool values parsed from the PP3, so selecting the profile loads them
  // into the Processing Profiles panel like desktop RawTherapee.
  sliders: slidersSchema,
  parentId: z.string().nullable(), version: z.number(), isOriginal: z.boolean(),
  createdAt: z.number(), size: z.number(),
  externalRefs: z.array(z.object({
    kind: z.string(), path: z.string(), basename: z.string(),
    // present = usable at render time (engine copy stored);
    // stored = blob exists but engine copy still needs restore.
    present: z.boolean(), stored: z.boolean(),
  })),
});
const referenceOut = z.object({
  id: z.string(), name: z.string(), size: z.number(), createdAt: z.number(),
  // engineReady: durable engine-source chunks exist, so renders can
  // materialize + path-remap to this file. url lets the client restore the
  // engine copy from the stored blob for references uploaded before the fix.
  engineReady: z.boolean(), url: z.string(),
});
const renderOut = z.object({
  id: z.string(), photoId: z.string(), photoName: z.string(), kind: z.string(),
  format: z.string(), status: z.string(), detail: z.string(),
  ms: z.number().nullable(), createdAt: z.number(),
});
const exportOut = z.object({
  id: z.string(), photoId: z.string(), name: z.string(), mime: z.string(),
  size: z.number(), url: z.string(), sidecarPp3: z.string(), createdAt: z.number(),
});
const bridgeJobOut = z.object({
  id: z.string(), kind: z.string(), status: z.string(), folder: z.string(),
  driveName: z.string(),
  detail: z.string(), createdAt: z.number(), updatedAt: z.number(),
});
/** One entry in a Cloud Drive browse listing Muse writes back. */
const bridgeListingEntry = z.object({
  // Full path in the Drive, "/" separated, no leading slash
  // (e.g. "RawTherapee Test/DSC05300.ARW").
  path: z.string().min(1).max(500),
  name: z.string().min(1).max(255),
  kind: z.enum(["folder", "file"]),
  size: z.number().int().min(0).default(0),
  mime: z.string().max(120).default(""),
  // Epoch ms of last modification when the Drive reports it (0 = unknown).
  modifiedAt: z.number().int().min(0).default(0),
  // Optional small thumbnail data URI (<=160px JPEG) for image files,
  // so the browse grid can show real previews like the iOS picker.
  // Sanitized + budget-capped in bridgePutListing; "" = type tile.
  thumb: z.string().max(40_000).default(""),
});
/** One AI mode job (stored as a bridgeJobs row, kind "ai-edit"). */
const aiJobOut = z.object({
  id: z.string(), status: z.string(), detail: z.string(),
  photoId: z.string(), photoName: z.string(),
  scenario: z.string(), scenarioLabel: z.string(),
  strength: z.string(), resultPhotoId: z.string(), resultName: z.string(),
  // The job's own inputs, so the banner's Retry re-runs it exactly
  // and "Open AI mode" can prefill the panel for rewording.
  text: z.string(), placement: z.string(),
  // What visibly changed (agent-verified), so the owner can check it
  // with the compare slider; "" until a verified result is stored.
  changeSummary: z.string(), attempts: z.number(),
  createdAt: z.number(), updatedAt: z.number(),
});
interface AiJobMeta {
  photoId: string; photoName: string; scenario: string;
  strength: AiStrength; text: string; placement: "bottom" | "top";
  resultPhotoId: string; resultName: string;
  /** 2 = difference-verified jobs (aiFinalize enforces the gate). */
  version?: number;
  changeSummary?: string;
  attempts?: number;
  diff?: AiDifferenceMetrics;
}
function aiMetaOf(job: { listingJson: string }): AiJobMeta | null {
  try {
    const m = JSON.parse(job.listingJson) as Partial<AiJobMeta>;
    if (!m.photoId || !m.scenario) return null;
    return {
      photoId: m.photoId, photoName: m.photoName ?? "",
      scenario: m.scenario, strength: m.strength ?? "standard",
      text: m.text ?? "", placement: m.placement ?? "bottom",
      resultPhotoId: m.resultPhotoId ?? "", resultName: m.resultName ?? "",
      version: m.version ?? 1,
      changeSummary: m.changeSummary ?? "",
      attempts: m.attempts ?? 0,
      diff: m.diff,
    };
  } catch { return null; }
}
const bridgeListingOut = z.object({
  jobId: z.string(), driveName: z.string(), status: z.string(),
  detail: z.string(), fetchedAt: z.number(),
  entries: z.array(bridgeListingEntry),
}).nullable();
const engineOut = z.object({
  ok: z.boolean(), version: z.string(), binaryPath: z.string(),
  forkCommit: z.string(), detail: z.string(), checkedAt: z.number(),
}).nullable();

/** Idempotent seeding: example profile + owner's five uploaded profiles. */
async function seedProfiles(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  if ((await getSetting(ctx, "seededExample")) !== "1") {
    await db.insert(schema.profiles).values({
      id: uid(), name: "Dim Sushi Counter (example series adjustment)",
      pp3: SUSHI_EXAMPLE_PP3, source: "example", parentId: null,
      version: 1, isOriginal: 1, createdAt: Date.now(),
    });
    await setSetting(ctx, "seededExample", "1");
  }
  if ((await getSetting(ctx, "seededOwnerProfiles")) !== "1") {
    const existing = await db.select().from(schema.profiles);
    for (const prof of OWNER_PROFILES) {
      if (!existing.some((p) => p.name === prof.name)) {
        await db.insert(schema.profiles).values({
          id: uid(), name: prof.name, pp3: prof.pp3, source: "owner-upload",
          parentId: null, version: 1, isOriginal: 1, createdAt: Date.now(),
        });
      }
    }
    await setSetting(ctx, "seededOwnerProfiles", "1");
  }
  return (await db.select().from(schema.profiles)).length;
}

/**
 * Run the oldest queued render (previewOnly: oldest queued preview).
 * Shared by the owner-gated processNextRender action and the bootstrap
 * preview heal; callers enforce their own access/bounds.
 */
async function processNextRenderCore(
  ctx: Ctx,
  previewOnly = false,
): Promise<{
  processed: boolean; remaining: number; busy: boolean; detail: string;
}> {
  const db = ctx.db<typeof schema>();
  const remainingQueued = async (): Promise<number> => {
    const rows = await db.select().from(schema.renders)
      .where(eq(schema.renders.status, "queued"));
    return previewOnly ? rows.filter((r) => r.kind !== "export").length : rows.length;
  };
  // Reset stale running jobs (action died mid-render).
  const runningRows = await db.select().from(schema.renders)
    .where(eq(schema.renders.status, "running"));
  for (const r of runningRows) {
    if (r.startedAt && Date.now() - r.startedAt > 10 * 60_000) {
      await db.update(schema.renders)
        .set({ status: "queued", startedAt: null })
        .where(eq(schema.renders.id, r.id));
    }
  }
  const stillRunning = await db.select().from(schema.renders)
    .where(eq(schema.renders.status, "running"));
  const allQueued = await db.select().from(schema.renders)
    .where(eq(schema.renders.status, "queued"))
    .orderBy(asc(schema.renders.createdAt));
  const queuedRows = previewOnly
    ? allQueued.filter((r) => r.kind !== "export")
    : allQueued;
  if (stillRunning.length > 0) {
    return { processed: false, remaining: queuedRows.length, busy: true, detail: "A render is already running." };
  }
  const job = queuedRows[0];
  if (!job) return { processed: false, remaining: 0, busy: false, detail: "" };
  const photo = (await db.select().from(schema.photos)
    .where(eq(schema.photos.id, job.photoId)))[0];
  if (!photo) {
    await db.update(schema.renders)
      .set({ status: "failed", detail: "Photo was deleted.", finishedAt: Date.now() })
      .where(eq(schema.renders.id, job.id));
    ctx.invalidateQueries();
    return { processed: true, remaining: queuedRows.length - 1, busy: false, detail: "Photo was deleted." };
  }
  await db.update(schema.renders)
    .set({ status: "running", startedAt: Date.now() })
    .where(eq(schema.renders.id, job.id));
  ctx.invalidateQueries();
  const freshJob = (await db.select().from(schema.renders)
    .where(eq(schema.renders.id, job.id)))[0];
  if (freshJob) {
    job.layersJson = freshJob.layersJson;
    job.sidecarPp3 = freshJob.sidecarPp3;
    job.recipeHash = freshJob.recipeHash;
  }

  let layers: { name: string; pp3: string }[] = [];
  try {
    layers = JSON.parse(job.layersJson) as { name: string; pp3: string }[];
  } catch { layers = []; }
  const preview = job.kind !== "export";

  // Durable engine copy of the original (DB chunks). Photos imported
  // before the engine-copy fix have none until restored.
  const inputChunkCount = (await engineReadyIds(ctx, "engine-photo"))
    .has(photo.id) ? 1 : 0;
  if (inputChunkCount === 0) {
    const detail =
      "INPUT_MISSING: no engine copy stored for this photo. Restore it " +
      "from the stored original (Editor → Restore from stored original), then render again.";
    await db.update(schema.photos).set({ inputReady: 0 })
      .where(eq(schema.photos.id, photo.id));
    await db.update(schema.renders).set({
      status: "failed", detail, finishedAt: Date.now(),
    }).where(eq(schema.renders.id, job.id));
    ctx.invalidateQueries();
    return {
      processed: true, remaining: queuedRows.length - 1, busy: false, detail,
    };
  }

  // Reference files the layer stack actually references (DCP/ICC/
  // HaldCLUT), with their durable engine chunks. A stored reference
  // without engine chunks is reported missing by the engine call so
  // the fallback is never silent.
  const neededRefs = new Set<string>();
  for (const text of [...layers.map((l) => l.pp3), job.sidecarPp3 ?? ""]) {
    for (const ref of externalRefsOf(text)) {
      neededRefs.add(ref.basename.toLowerCase());
    }
  }
  const referenceRows = neededRefs.size
    ? await db.select().from(schema.referenceFiles)
    : [];
  const readyRefIds = await engineReadyIds(ctx, "engine-reference");
  const references: { id: string; name: string }[] = [];
  for (const row of referenceRows) {
    if (!neededRefs.has(row.name.toLowerCase())) continue;
    if (readyRefIds.has(row.id)) {
      references.push({ id: row.id, name: row.name });
    }
  }

  // Render from the durable store: only ids + PP3 layers cross the
  // transport; the handler materializes the original and references
  // from DB chunks itself. (Shipping the original as base64 reset
  // the transport on a 9.2 MB photo: read ECONNRESET.)
  // Previews render fast from the cached 1280 px working copy (desktop
  // RawTherapee's approach); exports and cropped recipes render the
  // full-res original exact.
  const cropped = recipeHasCrop([
    ...layers.map((l) => l.pp3), job.sidecarPp3 ?? "",
  ]);
  const fastPreview = preview && !cropped;
  let result: {
    ok: boolean; ms: number; outputSize: number;
    outputChunks: string[]; sidecarPp3: string;
    usedRefs: string[]; missingRefs: string[]; detail: string;
    usedWorkingCopy: boolean; generatedWorkingCopy: boolean;
    workingCopyMs: number; workingCopyChunks: string[];
  };
  try {
    result = await ctx.executePrivileged(Privileged.renderFromStore, {
      spaceDir: ctx.spaceDir, jobId: job.id,
      photoId: photo.id, fileName: photo.name,
      references, layers, sidecarPp3: job.sidecarPp3,
      format: job.format === "tiff" ? "tiff" : "jpeg",
      quality: job.quality, preview,
      fastPreview, measureLuma: false,
    });
  } catch (err) {
    result = {
      ok: false, ms: 0, outputSize: 0, outputChunks: [], sidecarPp3: "",
      usedRefs: [], missingRefs: [],
      detail: `Engine invocation failed: ${err instanceof Error ? err.message : String(err)}`,
      usedWorkingCopy: false, generatedWorkingCopy: false,
      workingCopyMs: 0, workingCopyChunks: [],
    };
  }
  if (preview && cropped && result.ok) {
    result.detail =
      "Cropped recipe: preview rendered full-res exact " +
      `(crop coordinates do not scale to the working copy). ${result.detail}`.trim();
  }
  // Cache a freshly generated working copy for later previews, even if
  // this render failed or was cancelled meanwhile.
  if (result.generatedWorkingCopy && result.workingCopyChunks.length) {
    await storeWorkingCopy(ctx, photo.id, result.workingCopyChunks)
      .catch(() => undefined);
  }

  // Respect a cancellation that landed while rendering.
  const current = (await db.select().from(schema.renders)
    .where(eq(schema.renders.id, job.id)))[0];
  if (current?.status === "cancelled") {
    ctx.invalidateQueries();
    return {
      processed: true, remaining: await remainingQueued(),
      busy: false, detail: "Render cancelled.",
    };
  }

  if (!result.ok) {
    await db.update(schema.renders).set({
      status: "failed", detail: result.detail, ms: result.ms,
      finishedAt: Date.now(),
    }).where(eq(schema.renders.id, job.id));
    ctx.invalidateQueries();
    return {
      processed: true, remaining: await remainingQueued(),
      busy: false, detail: result.detail,
    };
  }

  // Output bytes + merged sidecar came back in the render response.
  const outputBytes = assemble(result.outputChunks.map((data) => ({ data })));
  const sidecarText = result.sidecarPp3;

  if (job.kind === "preview-before" || job.kind === "preview-after") {
    // A fresh blob key per render: overwriting one fixed key left the
    // preview URL unchanged, so the canvas could keep showing the
    // previous profile from browser cache after a re-render.
    const key = `previews/${photo.id}-${job.kind === "preview-before" ? "before" : "after"}-${job.id}.jpg`;
    const oldKey = job.kind === "preview-before"
      ? photo.beforeBlobKey : photo.afterBlobKey;
    await ctx.blobs.put(key, outputBytes, { contentType: "image/jpeg" });
    await db.update(schema.photos).set(
      job.kind === "preview-before"
        ? { beforeBlobKey: key, inputReady: 1 }
        : { afterBlobKey: key, afterRecipeHash: job.recipeHash, inputReady: 1 },
    ).where(eq(schema.photos.id, photo.id));
    if (oldKey && oldKey !== key) {
      await ctx.blobs.delete(oldKey).catch(() => undefined);
    }
  } else {
    const dot = photo.name.lastIndexOf(".");
    const baseName = dot > 0 ? photo.name.slice(0, dot) : photo.name;
    const ext = job.format === "tiff" ? "tif" : "jpg";
    const exportId = uid();
    const key = `exports/${exportId}.${ext}`;
    await ctx.blobs.put(key, outputBytes, {
      contentType: job.format === "tiff" ? "image/tiff" : "image/jpeg",
    });
    await db.insert(schema.exports).values({
      id: exportId, photoId: photo.id,
      name: `${baseName}_edited.${ext}`,
      mime: job.format === "tiff" ? "image/tiff" : "image/jpeg",
      size: outputBytes.length, blobKey: key,
      sidecarPp3: sidecarText, createdAt: Date.now(),
    });
  }
  await db.update(schema.renders).set({
    status: "done", detail: result.detail.slice(0, 600), ms: result.ms,
    finishedAt: Date.now(),
  }).where(eq(schema.renders.id, job.id));
  ctx.invalidateQueries();
  const remaining = await remainingQueued();
  const refNote = result.usedRefs.length
    ? ` References applied: ${result.usedRefs.join(", ")}.`
    : result.missingRefs.length
      ? ` Missing reference(s): ${result.missingRefs.join(", ")} — engine fallback used.`
      : "";
  const fastNote = result.generatedWorkingCopy
    ? ` Fast preview (working copy generated in ${(result.workingCopyMs / 1000).toFixed(1)}s, cached).`
    : result.usedWorkingCopy
      ? " Fast preview (cached working copy)."
      : "";
  return {
    processed: true, remaining, busy: false,
    detail: `${photo.name} rendered in ${(result.ms / 1000).toFixed(1)}s.${fastNote}${refNote}`,
  };
    
}

/**
 * Queue and run missing before/after previews (bounded), so a photo
 * whose previews failed under an older build heals without the owner
 * having to re-queue by hand. Returns counts/status only.
 */
async function healMissingPreviews(
  ctx: Ctx,
  maxJobs = 4,
): Promise<{ ok: boolean; note: string }> {
  const db = ctx.db<typeof schema>();
  const sliders = await loadSliders(ctx);
  const baseProfileId = await getSetting(ctx, "baseProfileId");
  const base = baseProfileId
    ? (await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, baseProfileId)))[0]
    : undefined;
  const seriesPp3 = slidersAdjustmentPp3(
    sliders, base ? pp3ToSliders(base.pp3) : NEUTRAL_SLIDERS,
  );
  const photoRows = await db.select().from(schema.photos)
    .orderBy(asc(schema.photos.createdAt));
  const readyIds = await engineReadyIds(ctx, "engine-photo");
  const pending = await db.select().from(schema.renders)
    .where(eq(schema.renders.status, "queued"));
  const runningRows = await db.select().from(schema.renders)
    .where(eq(schema.renders.status, "running"));
  const busy = new Set([...pending, ...runningRows]
    .map((r) => `${r.photoId}:${r.kind}`));
  let queued = 0;
  for (const photo of photoRows) {
    if (!readyIds.has(photo.id)) continue;
    for (const kind of ["preview-before", "preview-after"] as const) {
      const missing = kind === "preview-before"
        ? !photo.beforeBlobKey : !photo.afterBlobKey;
      if (!missing || busy.has(`${photo.id}:${kind}`)) continue;
      if (queued >= maxJobs) break;
      const layers = kind === "preview-before"
        ? []
        : [
            ...(base ? [{ name: `Base: ${base.name}`, pp3: base.pp3 }] : []),
            ...(seriesPp3 ? [{ name: "Series adjustment", pp3: seriesPp3 }] : []),
          ];
      const sidecar = kind === "preview-before"
        ? null
        : sidecarPp3(sliders, photo.tweakExposure, photo.tweakTemp);
      await db.insert(schema.renders).values({
        id: uid(), photoId: photo.id, kind,
        format: "jpeg", quality: 92, status: "queued",
        layersJson: JSON.stringify(layers), sidecarPp3: sidecar,
        recipeHash: hashText(JSON.stringify([
          base?.pp3 ?? "", seriesPp3, sidecar ?? "",
        ])),
        detail: "", ms: null, createdAt: Date.now(),
        startedAt: null, finishedAt: null,
      });
      queued++;
    }
  }
  const details: string[] = [];
  let ok = true;
  for (let i = 0; i < maxJobs; i++) {
    const r = await processNextRenderCore(ctx, true);
    if (!r.processed) break;
    if (r.detail) details.push(r.detail);
    if (/failed|INPUT_MISSING|Engine invocation/.test(r.detail)) ok = false;
  }
  const after = await db.select().from(schema.photos);
  const withBefore = after.filter((ph) => ph.beforeBlobKey).length;
  const withAfter = after.filter((ph) => ph.afterBlobKey).length;
  return {
    ok,
    note:
      `Preview heal: queued ${queued} missing preview(s); ` +
      `${withBefore}/${after.length} photo(s) have before previews, ` +
      `${withAfter}/${after.length} have after previews.` +
      (details.length ? ` ${details.join(" ")}` : ""),
  };
}

/**
 * Fast-preview self-test on the owner's largest stored photo: renders
 * one profile preview through the real fast path (generating + caching
 * the 1280 px working copy on first run; later runs reuse it, which is
 * the subsequent profile/slider timing — live previews are one render
 * per action, and extra render calls inside one action measure sandbox
 * CPU throttling instead, ~4x slower, verified 2026-12-28). Output is
 * discarded (previews, recipe, and base-profile selection are
 * untouched); only timings, sizes, and mean luma are reported.
 */
async function verifyFastPreview(
  ctx: Ctx,
): Promise<{ ok: boolean; note: string }> {
  const db = ctx.db<typeof schema>();
  const photoRows = await db.select().from(schema.photos)
    .orderBy(desc(schema.photos.size));
  const readyIds = await engineReadyIds(ctx, "engine-photo");
  const photo = photoRows.find((p) => readyIds.has(p.id));
  if (!photo) return { ok: true, note: "Fast preview check skipped: no stored photo with an engine copy." };
  const profileRows = await db.select().from(schema.profiles);
  const profile =
    profileRows.find((p) => p.name.includes("Brighten_More_Plus_Shadow")) ??
    profileRows.find((p) => p.name.startsWith("Brighten")) ??
    profileRows[0];
  if (!profile) return { ok: true, note: "Fast preview check skipped: no profile stored." };
  const neededRefs = new Set(
    externalRefsOf(profile.pp3).map((r) => r.basename.toLowerCase()),
  );
  const referenceRows = neededRefs.size
    ? await db.select().from(schema.referenceFiles)
    : [];
  const readyRefIds = await engineReadyIds(ctx, "engine-reference");
  const references = referenceRows
    .filter((r) => neededRefs.has(r.name.toLowerCase()) && readyRefIds.has(r.id))
    .map((r) => ({ id: r.id, name: r.name }));
  const render = (jobId: string, layers: { name: string; pp3: string }[]) =>
    ctx.executePrivileged(Privileged.renderFromStore, {
      spaceDir: ctx.spaceDir, jobId,
      photoId: photo.id, fileName: photo.name,
      references, layers, sidecarPp3: null,
      format: "jpeg" as const, quality: 92, preview: true,
      fastPreview: true, measureLuma: true,
    });
  const first = await render(`bootstrap-fast-${uid()}`, [
    { name: `Base: ${profile.name}`, pp3: profile.pp3 },
  ]);
  if (first.generatedWorkingCopy && first.workingCopyChunks.length) {
    await storeWorkingCopy(ctx, photo.id, first.workingCopyChunks)
      .catch(() => undefined);
  }
  if (!first.ok) {
    return {
      ok: false,
      note: `Fast preview check failed on ${photo.name} with "${profile.name}": ${first.detail}`,
    };
  }
  const luma = first.meanLuma === null
    ? "unmeasured" : first.meanLuma.toFixed(3);
  return {
    ok: true,
    note:
      `Fast preview check on ${photo.name} (${(photo.size / (1024 * 1024)).toFixed(1)} MB) ` +
      `with "${profile.name}": render ${first.ms} ms total` +
      (first.generatedWorkingCopy
        ? ` (working copy generated in ${first.workingCopyMs} ms, ` +
          `${(first.workingCopySize / 1024).toFixed(0)} KB, now cached; ` +
          `profile render itself ${first.ms - first.workingCopyMs} ms — ` +
          "invoke bootstrap again to time the cached subsequent-render path)"
        : first.usedWorkingCopy
          ? ` (cached working copy reused — this is the subsequent ` +
            `profile/slider render time; working copy ` +
            `${(first.workingCopySize / 1024).toFixed(0)} KB)`
          : " (rendered direct)") +
      `, mean luma ${luma}.`,
  };
}

export const Actions = {
  bootstrapOwnerData: defineAction({
    description:
      "Idempotent first-load bootstrap: seeds the owner's five uploaded PP3 profiles as immutable originals, runs the engine health check, and self-tests the large-photo render path: heals missing before/after previews through the real render queue (originals materialized engine-side from durable DB chunks), verifies fast previews on the largest stored photo (1280 px working copy generation/reuse timings and mean luma, outputs discarded), and preview-renders a synthetic 24 MB ARW-sized input with a profile and the uploaded DCP/HaldCLUT references. Returns only counts, sizes, timings, and engine status, no private data.",
    request: z.object({}),
    response: z.object({
      profiles: z.number(), engineOk: z.boolean(), version: z.string(), detail: z.string(),
      renderOk: z.boolean(), renderDetail: z.string(),
      referencesStored: z.number(), referencesEngineReady: z.number(),
      referencesApplied: z.number(), referencesMissing: z.number(),
    }),
    privileged: [
      Privileged.engineHealth, Privileged.renderFromStore,
      Privileged.smokeRender,
    ],
    async handler(ctx) {
      const profiles = await seedProfiles(ctx);
      const result = await ctx.executePrivileged(Privileged.engineHealth, {
        spaceDir: ctx.spaceDir,
      });
      await setSetting(ctx, "engineHealth", JSON.stringify({
        ok: result.ok, version: result.version, binaryPath: result.binaryPath,
        forkCommit: result.forkCommit, detail: result.detail, checkedAt: Date.now(),
      }));
      // Self-test + heal the large-photo render path at real scale (the
      // path that reset with read ECONNRESET on a 9.2 MB photo when the
      // whole original crossed the transport): (1) heal missing
      // previews through the queue; (2) synthetic 24 MB (ARW-sized)
      // input with a profile + stored references. Counts/sizes only.
      const db = ctx.db<typeof schema>();
      const referenceRows = await db.select().from(schema.referenceFiles);
      const readyIds = await engineReadyIds(ctx, "engine-reference");
      const readyRefs = referenceRows.filter((r) => readyIds.has(r.id));
      const smokeProfile =
        OWNER_PROFILES.find((prof) => externalRefsOf(prof.pp3).length > 0)
        ?? OWNER_PROFILES[0];
      // Heal missing previews through the real queue path (bounded,
      // preview kinds only): queues preview-before/preview-after for
      // photos lacking them and processes them, storing the preview
      // blobs. This is what repairs a photo whose previews failed under
      // the old transport; output is the owner's own derived previews in
      // the owner's private store, counts only in the reply.
      let photoNote = "Preview heal skipped: engine not responding.";
      let photoOk = true;
      if (result.ok) {
        try {
          const heal = await healMissingPreviews(ctx);
          photoOk = heal.ok;
          photoNote = heal.note;
        } catch (err) {
          photoOk = false;
          photoNote =
            "Preview heal failed: " +
            (err instanceof Error ? err.message : String(err));
        }
        // Fast-preview timing/luma self-test on the largest photo;
        // also caches its working copy so the owner's next profile or
        // slider change is already fast.
        try {
          const fast = await verifyFastPreview(ctx);
          photoOk = photoOk && fast.ok;
          photoNote = `${photoNote} ${fast.note}`;
        } catch (err) {
          photoOk = false;
          photoNote =
            `${photoNote} Fast preview check failed: ` +
            (err instanceof Error ? err.message : String(err));
        }
      }
      const smoke = result.ok
        ? await ctx.executePrivileged(Privileged.smokeRender, {
            spaceDir: ctx.spaceDir,
            pp3: smokeProfile?.pp3 ?? "",
            references: readyRefs.map((r) => ({ id: r.id, name: r.name })),
          }).catch((err: unknown) => ({
            ok: false, inputSize: 0, outputSize: 0,
            usedRefs: [] as string[], missingRefs: [] as string[],
            detail: err instanceof Error ? err.message : String(err),
          }))
        : {
            ok: false, inputSize: 0, outputSize: 0,
            usedRefs: [] as string[], missingRefs: [] as string[],
            detail: "Skipped: engine not responding.",
          };
      smoke.ok = smoke.ok && photoOk;
      smoke.detail = `${photoNote} ${smoke.detail}`;
      ctx.invalidateQueries();
      return {
        profiles, engineOk: result.ok, version: result.version, detail: result.detail,
        renderOk: smoke.ok,
        renderDetail:
          `Smoke render ${smoke.ok ? "OK" : "failed"} with profile ` +
          `"${smokeProfile?.name ?? ""}": ${smoke.usedRefs.length} reference(s) ` +
          `applied, ${smoke.missingRefs.length} missing. ${smoke.detail}`,
        referencesStored: referenceRows.length,
        referencesEngineReady: readyRefs.length,
        referencesApplied: smoke.usedRefs.length,
        referencesMissing: smoke.missingRefs.length,
      };
    },
  }),

  getState: defineAction({
    description:
      "Returns the editor state for the owner: photos with before/after preview URLs, PP3 profile library, render queue, exports, bridge jobs, series recipe, and last engine health. Non-owners receive only a denied flag.",
    request: z.object({}),
    response: z.object({
      denied: z.boolean(),
      photos: z.array(photoOut),
      profiles: z.array(profileOut),
      renders: z.array(renderOut),
      exports: z.array(exportOut),
      bridgeJobs: z.array(bridgeJobOut),
      aiJobs: z.array(aiJobOut),
      bridgeListing: bridgeListingOut,
      seriesName: z.string(),
      baseProfileId: z.string(),
      sliders: slidersSchema,
      seriesPp3: z.string(),
      engine: engineOut,
      queueSettings: queueSettingsSchema,
      cloudDrive: cloudDriveSchema,
      snapshots: z.array(snapshotSchema),
      references: z.array(referenceOut),
    }),
    async handler(ctx) {
      if (!isOwner(ctx)) {
        return {
          denied: true, photos: [], profiles: [], renders: [], exports: [],
          bridgeJobs: [], aiJobs: [], bridgeListing: null,
          seriesName: "", baseProfileId: "",
          sliders: NEUTRAL_SLIDERS, seriesPp3: "", engine: null,
          queueSettings: queueSettingsSchema.parse({}),
          cloudDrive: cloudDriveSchema.parse({}),
          snapshots: [], references: [],
        };
      }
      const db = ctx.db<typeof schema>();
      await seedProfiles(ctx);
      const sliders = await loadSliders(ctx);
      const baseProfileId = await getSetting(ctx, "baseProfileId");
      const profileRows = await db.select().from(schema.profiles)
        .orderBy(asc(schema.profiles.createdAt));
      const referenceRows = await db.select().from(schema.referenceFiles)
        .orderBy(asc(schema.referenceFiles.createdAt));
      const referenceReadyIds = await engineReadyIds(ctx, "engine-reference");
      const photoReadyIds = await engineReadyIds(ctx, "engine-photo");
      const workingReadyIds = await engineReadyIds(ctx, "engine-working");
      const storedRefNames = new Set(referenceRows.map((r) => r.name.toLowerCase()));
      const readyRefNames = new Set(
        referenceRows.filter((r) => referenceReadyIds.has(r.id))
          .map((r) => r.name.toLowerCase()),
      );
      const base = profileRows.find((p) => p.id === baseProfileId);
      const seriesPp3 = slidersAdjustmentPp3(
        sliders, base ? pp3ToSliders(base.pp3) : NEUTRAL_SLIDERS,
      );
      const currentHash = (tweakExposure: number, tweakTemp: number | null) =>
        hashText(JSON.stringify([
          base?.pp3 ?? "", seriesPp3, sidecarPp3(sliders, tweakExposure, tweakTemp) ?? "",
        ]));
      const photoRows = await db.select().from(schema.photos)
        .orderBy(asc(schema.photos.createdAt));
      const renderRows = await db.select().from(schema.renders)
        .orderBy(desc(schema.renders.createdAt)).limit(60);
      const exportRows = await db.select().from(schema.exports)
        .orderBy(desc(schema.exports.createdAt));
      const jobRows = await db.select().from(schema.bridgeJobs)
        .orderBy(desc(schema.bridgeJobs.createdAt)).limit(30);
      const aiJobRows = jobRows.filter((j) => j.kind === "ai-edit").slice(0, 10);
      let engine: z.infer<typeof engineOut> = null;
      try {
        const raw = await getSetting(ctx, "engineHealth");
        if (raw) engine = JSON.parse(raw) as z.infer<typeof engineOut>;
      } catch { engine = null; }
      let queueSettings: QueueSettings = queueSettingsSchema.parse({});
      try {
        const rawQ = await getSetting(ctx, "queueSettings");
        if (rawQ) queueSettings = queueSettingsSchema.parse(JSON.parse(rawQ));
      } catch { /* defaults */ }
      let snapshots: z.infer<typeof snapshotSchema>[] = [];
      try {
        const rawS = await getSetting(ctx, "snapshots");
        if (rawS) snapshots = z.array(snapshotSchema).parse(JSON.parse(rawS));
      } catch { snapshots = []; }
      const nameOf = (photoId: string) =>
        photoRows.find((p) => p.id === photoId)?.name ?? "(deleted photo)";
      // Latest browse listing Muse wrote back (newest browse job that
      // has one), so the Browse popup can render the Drive tree and
      // the export destination picker can reuse it.
      let bridgeListing: z.infer<typeof bridgeListingOut> = null;
      const listingJob = jobRows.find(
        (j) => j.kind === "browse" && j.listingJson !== "",
      );
      if (listingJob) {
        try {
          bridgeListing = {
            jobId: listingJob.id, driveName: listingJob.driveName,
            status: listingJob.status, detail: listingJob.detail,
            fetchedAt: listingJob.updatedAt,
            entries: z.array(bridgeListingEntry)
              .parse(JSON.parse(listingJob.listingJson)),
          };
        } catch { bridgeListing = null; }
      }
      return {
        denied: false,
        photos: await Promise.all(photoRows.map(async (p) => ({
          id: p.id, name: p.name, mime: p.mime, size: p.size,
          source: p.source, series: p.series, approved: p.approved === 1,
          tweakExposure: p.tweakExposure, tweakTemp: p.tweakTemp,
          meanLuma: p.meanLuma, inputReady: photoReadyIds.has(p.id),
          workingCopyReady: workingReadyIds.has(p.id),
          originalUrl: await ctx.blobs.getUrl(p.blobKey),
          beforeUrl: p.beforeBlobKey ? await ctx.blobs.getUrl(p.beforeBlobKey) : null,
          afterUrl: p.afterBlobKey ? await ctx.blobs.getUrl(p.afterBlobKey) : null,
          afterStale: p.afterBlobKey !== null &&
            p.afterRecipeHash !== currentHash(p.tweakExposure, p.tweakTemp),
          createdAt: p.createdAt, rank: p.rank, colorLabel: p.colorLabel,
        }))),
        profiles: profileRows.map((p) => ({
          id: p.id, name: p.name, pp3: p.pp3, source: p.source,
          sliders: pp3ToSliders(p.pp3),
          parentId: p.parentId, version: p.version,
          isOriginal: p.isOriginal === 1, createdAt: p.createdAt, size: p.pp3.length,
          externalRefs: externalRefsOf(p.pp3).map((r) => ({
            ...r,
            present: readyRefNames.has(r.basename.toLowerCase()),
            stored: storedRefNames.has(r.basename.toLowerCase()),
          })),
        })),
        renders: renderRows.map((r) => ({
          id: r.id, photoId: r.photoId, photoName: nameOf(r.photoId),
          kind: r.kind, format: r.format, status: r.status,
          detail: r.detail, ms: r.ms, createdAt: r.createdAt,
        })),
        exports: await Promise.all(exportRows.map(async (e) => ({
          id: e.id, photoId: e.photoId, name: e.name, mime: e.mime,
          size: e.size, url: await ctx.blobs.getUrl(e.blobKey),
          sidecarPp3: e.sidecarPp3, createdAt: e.createdAt,
        }))),
        bridgeJobs: jobRows.filter((j) => j.kind !== "ai-edit").slice(0, 15).map((j) => ({
          id: j.id, kind: j.kind, status: j.status, folder: j.folder,
          driveName: j.driveName,
          detail: j.detail, createdAt: j.createdAt, updatedAt: j.updatedAt,
        })),
        aiJobs: aiJobRows.flatMap((j) => {
          const meta = aiMetaOf(j);
          if (!meta) return [];
          return [{
            id: j.id, status: j.status, detail: j.detail,
            photoId: meta.photoId, photoName: meta.photoName,
            scenario: meta.scenario,
            scenarioLabel: aiScenario(meta.scenario)?.label ?? meta.scenario,
            strength: meta.strength,
            text: meta.text, placement: meta.placement,
            resultPhotoId: meta.resultPhotoId, resultName: meta.resultName,
            changeSummary: meta.changeSummary ?? "",
            attempts: meta.attempts ?? 0,
            createdAt: j.createdAt, updatedAt: j.updatedAt,
          }];
        }),
        bridgeListing,
        seriesName: await getSetting(ctx, "seriesName"),
        baseProfileId,
        sliders,
        seriesPp3,
        engine,
        queueSettings,
        cloudDrive: await loadCloudDrive(ctx),
        snapshots,
        references: await Promise.all(referenceRows.map(async (r) => ({
          id: r.id, name: r.name, size: r.size, createdAt: r.createdAt,
          engineReady: referenceReadyIds.has(r.id),
          url: await ctx.blobs.getUrl(r.blobKey),
        }))),
      };
    },
  }),

  engineHealthCheck: defineAction({
    description:
      "Runs the compiled RawTherapee CLI headless on the host and reports whether it responds, its version, binary path, and fork commit.",
    request: z.object({}),
    response: z.object({ engine: engineOut }),
    privileged: [Privileged.engineHealth],
    async handler(ctx) {
      requireOwner(ctx);
      const result = await ctx.executePrivileged(Privileged.engineHealth, {
        spaceDir: ctx.spaceDir,
      });
      const engine = {
        ok: result.ok, version: result.version, binaryPath: result.binaryPath,
        forkCommit: result.forkCommit, detail: result.detail, checkedAt: Date.now(),
      };
      await setSetting(ctx, "engineHealth", JSON.stringify(engine));
      ctx.invalidateQueries();
      return { engine };
    },
  }),

  setSeries: defineAction({
    description:
      "Saves the series name, chosen base PP3 profile, and series-adjustment slider values.",
    request: z.object({
      seriesName: z.string().max(120),
      baseProfileId: z.string().max(80),
      sliders: slidersSchema,
    }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      if (args.baseProfileId) {
        const found = (await ctx.db<typeof schema>().select()
          .from(schema.profiles)
          .where(eq(schema.profiles.id, args.baseProfileId)))[0];
        if (!found) throw new Error("That processing profile no longer exists.");
      }
      await setSetting(ctx, "seriesName", args.seriesName);
      await setSetting(ctx, "baseProfileId", args.baseProfileId);
      await setSetting(ctx, "sliders", JSON.stringify(args.sliders));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  beginPhotoUpload: defineAction({
    description:
      "Starts a chunked upload of one original photo (RAW/JPEG/TIFF/PNG). If a photo with the same name and size is already in the editor, returns duplicate=true so the client skips the upload instead of importing a second copy.",
    request: z.object({
      name: z.string().min(1).max(255),
      size: z.number().int().min(0).max(2_147_483_647).default(0),
    }),
    response: z.object({
      photoId: z.string(), duplicate: z.boolean(), detail: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const ext = extOf(args.name);
      if (ext === "heic" || ext === "heif") {
        throw new Error(
          "HEIC/HEIF cannot be developed by RawTherapee. Convert to JPEG/TIFF first, or upload the RAW file.",
        );
      }
      if (!SUPPORTED_EXT.has(ext)) {
        throw new Error(`Unsupported file type ".${ext}". Supported: ARW/DNG and other RAW, JPEG, TIFF, PNG.`);
      }
      const duplicate = await findDuplicatePhoto(ctx, args.name, args.size);
      if (duplicate) {
        return {
          photoId: duplicate.id, duplicate: true,
          detail: `${args.name} is already in the editor — skipped (duplicate).`,
        };
      }
      return { photoId: uid(), duplicate: false, detail: "" };
    },
  }),

  uploadChunk: defineAction({
    description: "Uploads one base64 chunk (~1 MB) of a photo, restore, or bridge staging file.",
    request: z.object({
      ownerKind: z.enum(["photo", "restore", "bridge-export", "reference"]),
      ownerId: z.string().min(1).max(80),
      fileName: z.string().max(255).default(""),
      mime: z.string().max(120).default(""),
      idx: z.number().int().min(0).max(400),
      total: z.number().int().min(1).max(400),
      data: z.string().max(1_600_000),
    }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      await ctx.db<typeof schema>().insert(schema.stagingChunks).values({
        ownerKind: args.ownerKind, ownerId: args.ownerId,
        fileName: args.fileName, mime: args.mime,
        idx: args.idx, total: args.total, data: args.data,
      });
      return { ok: true };
    },
  }),

  finishPhotoUpload: defineAction({
    description:
      "Assembles an uploaded original into private blob storage, keeps its chunks as the durable engine copy renders materialize from, and verifies the file engine-side from those chunks. The original bytes are stored untouched.",
    request: z.object({
      photoId: z.string().min(1).max(80),
      name: z.string().min(1).max(255),
      mime: z.string().max(120).default(""),
      series: z.string().max(120).default(""),
      total: z.number().int().min(1).max(400),
      // "ai-edit" for in-app AI mode results (Add text caption render).
      source: z.enum(["upload", "ai-edit"]).default("upload"),
    }),
    response: z.object({
      ok: z.boolean(), size: z.number(), detail: z.string(),
      duplicate: z.boolean(), existingPhotoId: z.string(),
    }),
    privileged: [Privileged.verifyFromStore],
    async handler(ctx, args) {
      requireOwner(ctx);
      const rows = await chunkRows(ctx, "photo", args.photoId);
      if (rows.length !== args.total) {
        throw new Error(`Upload incomplete: ${rows.length} of ${args.total} chunks received.`);
      }
      const bytes = assemble(rows);
      // Final duplicate guard (covers races and clients that did not
      // pass a size to beginPhotoUpload): same name + size already in
      // the editor means skip, never a second copy.
      const duplicate = await findDuplicatePhoto(ctx, args.name, bytes.length);
      if (duplicate && duplicate.id !== args.photoId) {
        await clearChunks(ctx, "photo", args.photoId);
        ctx.invalidateQueries();
        return {
          ok: true, size: bytes.length, duplicate: true,
          existingPhotoId: duplicate.id,
          detail: `${args.name} is already in the editor — skipped (duplicate).`,
        };
      }
      const mime = mimeOf(args.name, args.mime);
      const blobKey = `originals/${args.photoId}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: mime });
      await ctx.db<typeof schema>().insert(schema.photos).values({
        id: args.photoId, name: args.name, mime, size: bytes.length,
        blobKey, source: args.source, series: args.series, approved: 1,
        tweakExposure: 0, tweakTemp: null, meanLuma: null,
        beforeBlobKey: null, afterBlobKey: null, afterRecipeHash: "",
        inputReady: 1, createdAt: Date.now(),
      });
      // Keep the chunks as the durable engine copy (the engine handler
      // materializes renders from them directly); do not clear them.
      await moveChunksToEngine(ctx, "photo", args.photoId, "engine-photo", args.photoId);
      await clearChunks(ctx, "engine-working", args.photoId);
      const engine = await verifyEngineFile(ctx, "photo", args.photoId, args.name);
      ctx.invalidateQueries();
      return {
        ok: true, size: bytes.length, duplicate: false,
        existingPhotoId: args.photoId,
        detail: engine.ok ? "" : `Stored; engine verification failed: ${engine.detail}`,
      };
    },
  }),

  finishRestore: defineAction({
    description:
      "Restores a photo's durable engine copy from chunks the client re-sent from the stored original, verifying it engine-side from those chunks.",
    request: z.object({
      photoId: z.string().min(1).max(80),
      total: z.number().int().min(1).max(400),
    }),
    response: z.object({ ok: z.boolean(), detail: z.string() }),
    privileged: [Privileged.verifyFromStore],
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const photo = (await db.select().from(schema.photos)
        .where(eq(schema.photos.id, args.photoId)))[0];
      if (!photo) throw new Error("Photo not found.");
      const rows = await chunkRows(ctx, "restore", args.photoId);
      if (rows.length !== args.total) {
        throw new Error(`Restore incomplete: ${rows.length} of ${args.total} chunks received.`);
      }
      await moveChunksToEngine(ctx, "restore", args.photoId, "engine-photo", args.photoId);
      // The restored original may differ; drop any cached working copy.
      await clearChunks(ctx, "engine-working", args.photoId);
      const engine = await verifyEngineFile(ctx, "photo", args.photoId, photo.name);
      await db.update(schema.photos)
        .set({ inputReady: 1 })
        .where(eq(schema.photos.id, args.photoId));
      ctx.invalidateQueries();
      return {
        ok: true,
        detail: engine.ok ? "" : `Engine copy restored; verification failed: ${engine.detail}`,
      };
    },
  }),

  updatePhoto: defineAction({
    description:
      "Updates one photo's approval, per-photo exposure/WB tweaks, series, or measured mean luma.",
    request: z.object({
      photoId: z.string().min(1).max(80),
      approved: z.boolean().optional(),
      tweakExposure: z.number().min(-3).max(3).optional(),
      tweakTemp: z.number().int().min(2000).max(12000).nullable().optional(),
      series: z.string().max(120).optional(),
      meanLuma: z.number().min(0).max(1).optional(),
      rank: z.number().int().min(0).max(5).optional(),
      colorLabel: z.enum(["", "red", "yellow", "green", "blue", "purple"]).optional(),
    }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      const set: Partial<typeof schema.photos.$inferInsert> = {};
      if (args.approved !== undefined) set.approved = args.approved ? 1 : 0;
      if (args.tweakExposure !== undefined) set.tweakExposure = args.tweakExposure;
      if (args.tweakTemp !== undefined) set.tweakTemp = args.tweakTemp;
      if (args.series !== undefined) set.series = args.series;
      if (args.meanLuma !== undefined) set.meanLuma = args.meanLuma;
      if (args.rank !== undefined) set.rank = args.rank;
      if (args.colorLabel !== undefined) set.colorLabel = args.colorLabel;
      if (Object.keys(set).length) {
        await ctx.db<typeof schema>().update(schema.photos).set(set)
          .where(eq(schema.photos.id, args.photoId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deletePhoto: defineAction({
    description:
      "Removes one photo, its previews and exports, and its engine copy from this editor. Muse Cloud Drive originals are untouched.",
    request: z.object({ photoId: z.string().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      await deleteOnePhoto(ctx, args.photoId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deletePhotos: defineAction({
    description:
      "Removes several photos at once (multi-select delete), with their previews, exports, and engine copies. Muse Cloud Drive originals are untouched.",
    request: z.object({
      photoIds: z.array(z.string().min(1).max(80)).min(1).max(200),
    }),
    response: z.object({ ok: z.boolean(), deleted: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      let deleted = 0;
      for (const photoId of [...new Set(args.photoIds)]) {
        if (await deleteOnePhoto(ctx, photoId)) deleted++;
      }
      ctx.invalidateQueries();
      return { ok: true, deleted };
    },
  }),

  addProfile: defineAction({
    description:
      "Adds a PP3 profile to the library as an immutable original (uploaded or pasted).",
    request: z.object({
      name: z.string().trim().min(1).max(160),
      pp3: z.string().min(1).max(524_288),
      source: z.enum(["upload", "paste", "bridge"]).default("upload"),
    }),
    response: z.object({ profileId: z.string(), duplicate: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (!/^\s*\[/m.test(args.pp3)) {
        throw new Error("That does not look like a PP3 profile (no [Section] headers found).");
      }
      const existing = (await ctx.db<typeof schema>().select()
        .from(schema.profiles)).find(
          (p) => p.name.toLowerCase() === args.name.toLowerCase() &&
            p.pp3 === args.pp3,
        );
      if (existing) return { profileId: existing.id, duplicate: true };
      const id = uid();
      await ctx.db<typeof schema>().insert(schema.profiles).values({
        id, name: args.name, pp3: args.pp3, source: args.source,
        parentId: null, version: 1, isOriginal: 1, createdAt: Date.now(),
      });
      ctx.invalidateQueries();
      return { profileId: id, duplicate: false };
    },
  }),

  newProfileVersion: defineAction({
    description:
      "Saves edited PP3 text as a new versioned copy; the original profile is never modified.",
    request: z.object({
      profileId: z.string().min(1).max(80),
      name: z.string().trim().min(1).max(160),
      pp3: z.string().min(1).max(524_288),
    }),
    response: z.object({ profileId: z.string(), version: z.number() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const parent = (await db.select().from(schema.profiles)
        .where(eq(schema.profiles.id, args.profileId)))[0];
      if (!parent) throw new Error("Profile not found.");
      const siblings = await db.select().from(schema.profiles);
      const rootId = parent.parentId ?? parent.id;
      const version = Math.max(
        ...siblings.filter((p) => p.id === rootId || p.parentId === rootId)
          .map((p) => p.version),
        parent.version,
      ) + 1;
      const id = uid();
      await db.insert(schema.profiles).values({
        id, name: args.name, pp3: args.pp3, source: "version",
        parentId: rootId, version, isOriginal: 0, createdAt: Date.now(),
      });
      ctx.invalidateQueries();
      return { profileId: id, version };
    },
  }),

  deleteProfile: defineAction({
    description: "Deletes one PP3 profile from the library.",
    request: z.object({ profileId: z.string().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      await ctx.db<typeof schema>().delete(schema.profiles)
        .where(eq(schema.profiles.id, args.profileId));
      if ((await getSetting(ctx, "baseProfileId")) === args.profileId) {
        await setSetting(ctx, "baseProfileId", "");
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  queueRenders: defineAction({
    description:
      "Queues engine renders for photos: neutral before-previews, after-previews with the current layer stack (base profile, series adjustment, per-photo sidecar), or full-res exports of approved photos.",
    request: z.object({
      photoIds: z.array(z.string().min(1).max(80)).min(1).max(200),
      kind: z.enum(["preview-before", "preview-after", "export"]),
      format: z.enum(["jpeg", "tiff"]).default("jpeg"),
      quality: z.number().int().min(50).max(100).default(92),
    }),
    response: z.object({ queued: z.number(), skipped: z.number(), detail: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const sliders = await loadSliders(ctx);
      const baseProfileId = await getSetting(ctx, "baseProfileId");
      const base = baseProfileId
        ? (await db.select().from(schema.profiles)
            .where(eq(schema.profiles.id, baseProfileId)))[0]
        : undefined;
      const seriesPp3 = slidersAdjustmentPp3(
        sliders, base ? pp3ToSliders(base.pp3) : NEUTRAL_SLIDERS,
      );
      const pending = await db.select().from(schema.renders)
        .where(eq(schema.renders.status, "queued"));
      const runningRows = await db.select().from(schema.renders)
        .where(eq(schema.renders.status, "running"));
      const busy = new Set([...pending, ...runningRows]
        .map((r) => `${r.photoId}:${r.kind}`));
      let queued = 0;
      let skipped = 0;
      const notes: string[] = [];
      for (const photoId of args.photoIds) {
        const photo = (await db.select().from(schema.photos)
          .where(eq(schema.photos.id, photoId)))[0];
        if (!photo) { skipped++; continue; }
        if (args.kind === "export" && photo.approved !== 1) {
          skipped++;
          notes.push(`${photo.name} not approved`);
          continue;
        }
        if (args.kind === "export" && busy.has(`${photoId}:${args.kind}`)) {
          skipped++; continue;
        }
        const layers = args.kind === "preview-before"
          ? []
          : [
              ...(base ? [{ name: `Base: ${base.name}`, pp3: base.pp3 }] : []),
              ...(seriesPp3 ? [{ name: "Series adjustment", pp3: seriesPp3 }] : []),
            ];
        const sidecar = args.kind === "preview-before"
          ? null
          : sidecarPp3(sliders, photo.tweakExposure, photo.tweakTemp);
        const recipeHash = hashText(JSON.stringify([
          base?.pp3 ?? "", seriesPp3, sidecar ?? "",
        ]));
        // A preview request supersedes a still-queued preview of the
        // same kind: profile/slider changes arrive faster than renders,
        // and dropping the newest recipe (the old busy-skip) left the
        // canvas showing the previous profile. A running preview is
        // left to finish; the new job queues behind it.
        const queuedJob = args.kind === "export" ? undefined
          : pending.find((r) => r.photoId === photoId && r.kind === args.kind);
        if (queuedJob) {
          await db.update(schema.renders).set({
            layersJson: JSON.stringify(layers), sidecarPp3: sidecar,
            recipeHash, detail: "",
          }).where(eq(schema.renders.id, queuedJob.id));
          queuedJob.layersJson = JSON.stringify(layers);
          queuedJob.sidecarPp3 = sidecar;
          queuedJob.recipeHash = recipeHash;
          queued++;
          continue;
        }
        const jobId = uid();
        await db.insert(schema.renders).values({
          id: jobId, photoId, kind: args.kind,
          format: args.kind === "export" ? args.format : "jpeg",
          quality: args.quality, status: "queued",
          layersJson: JSON.stringify(layers), sidecarPp3: sidecar,
          recipeHash,
          detail: "", ms: null, createdAt: Date.now(),
          startedAt: null, finishedAt: null,
        });
        pending.push({
          id: jobId, photoId, kind: args.kind,
          format: args.kind === "export" ? args.format : "jpeg",
          quality: args.quality, status: "queued",
          layersJson: JSON.stringify(layers), sidecarPp3: sidecar,
          recipeHash, detail: "", ms: null, createdAt: Date.now(),
          startedAt: null, finishedAt: null,
        });
        queued++;
      }
      ctx.invalidateQueries();
      return { queued, skipped, detail: notes.join("; ") };
    },
  }),

  processNextRender: defineAction({
    description:
      "Runs the oldest queued render through the RawTherapee engine (one at a time): the engine handler materializes the original + referenced DCP/ICC/HaldCLUT files directly from their durable DB chunks (only ids and PP3 layers cross the transport, so large originals cannot reset it), renders with path-remapped layer copies, and returns the bounded output to store. Previews render fast from a cached 1280 px working copy (generated on first preview; scale-dependent tools approximate, like desktop RawTherapee); exports and cropped recipes render full-res exact. Call repeatedly until remaining is 0.",
    request: z.object({
      // Editor previews render immediately even when the export queue's
      // Auto-start is off; previewOnly runs previews without starting
      // queued exports.
      previewOnly: z.boolean().default(false),
    }),
    response: z.object({
      processed: z.boolean(), remaining: z.number(), busy: z.boolean(),
      detail: z.string(),
    }),
    privileged: [Privileged.renderFromStore],
    async handler(ctx, args) {
      requireOwner(ctx);
      return processNextRenderCore(ctx, args.previewOnly);
    },
  }),

  cancelRender: defineAction({
    description: "Cancels a queued render; a running render result is discarded when it lands.",
    request: z.object({ renderId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), wasRunning: z.boolean() }),
    privileged: [Privileged.cancelRender],
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.renders)
        .where(eq(schema.renders.id, args.renderId)))[0];
      if (!job || job.status === "done" || job.status === "failed" || job.status === "cancelled") {
        return { ok: true, wasRunning: false };
      }
      await db.update(schema.renders)
        .set({ status: "cancelled", finishedAt: Date.now() })
        .where(eq(schema.renders.id, args.renderId));
      let wasRunning = false;
      if (job.status === "running") {
        const res = await ctx.executePrivileged(Privileged.cancelRender, {
          jobId: args.renderId,
        }).catch(() => ({ ok: false, wasRunning: false }));
        wasRunning = res.wasRunning;
      }
      ctx.invalidateQueries();
      return { ok: true, wasRunning };
    },
  }),

  deleteExport: defineAction({
    description: "Deletes one saved edited export from this editor.",
    request: z.object({ exportId: z.string().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const row = (await db.select().from(schema.exports)
        .where(eq(schema.exports.id, args.exportId)))[0];
      if (row) await ctx.blobs.delete(row.blobKey).catch(() => undefined);
      await db.delete(schema.exports).where(eq(schema.exports.id, args.exportId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setQueueSettings: defineAction({
    description: "Saves Queue tab settings: output location template/folder, file format, BigTIFF, save processing parameters, auto-start, JPEG quality.",
    request: queueSettingsSchema,
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      await setSetting(ctx, "queueSettings", JSON.stringify(args));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveSnapshot: defineAction({
    description: "Saves a named snapshot of the current series recipe (base profile + sliders), like RawTherapee Editor snapshots.",
    request: z.object({ name: z.string().trim().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      let snapshots: z.infer<typeof snapshotSchema>[] = [];
      try {
        const raw = await getSetting(ctx, "snapshots");
        if (raw) snapshots = z.array(snapshotSchema).parse(JSON.parse(raw));
      } catch { snapshots = []; }
      snapshots.push({
        id: uid(), name: args.name, createdAt: Date.now(),
        baseProfileId: await getSetting(ctx, "baseProfileId"),
        sliders: await loadSliders(ctx),
      });
      await setSetting(ctx, "snapshots", JSON.stringify(snapshots.slice(-50)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  applySnapshot: defineAction({
    description: "Restores the series recipe from a saved snapshot.",
    request: z.object({ snapshotId: z.string().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      let snapshots: z.infer<typeof snapshotSchema>[] = [];
      try {
        const raw = await getSetting(ctx, "snapshots");
        if (raw) snapshots = z.array(snapshotSchema).parse(JSON.parse(raw));
      } catch { snapshots = []; }
      const snap = snapshots.find((x) => x.id === args.snapshotId);
      if (!snap) throw new Error("Snapshot not found.");
      await setSetting(ctx, "baseProfileId", snap.baseProfileId);
      await setSetting(ctx, "sliders", JSON.stringify(snap.sliders));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteSnapshot: defineAction({
    description: "Deletes one saved recipe snapshot.",
    request: z.object({ snapshotId: z.string().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      let snapshots: z.infer<typeof snapshotSchema>[] = [];
      try {
        const raw = await getSetting(ctx, "snapshots");
        if (raw) snapshots = z.array(snapshotSchema).parse(JSON.parse(raw));
      } catch { snapshots = []; }
      await setSetting(ctx, "snapshots",
        JSON.stringify(snapshots.filter((x) => x.id !== args.snapshotId)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  beginReferenceUpload: defineAction({
    description: "Starts a chunked upload of an external file a PP3 references (camera DCP, ICC profile, or HaldCLUT TIFF).",
    request: z.object({ name: z.string().min(1).max(255) }),
    response: z.object({ referenceId: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      if (!/\.(dcp|icc|icm|tif|tiff|png)$/i.test(args.name)) {
        throw new Error("Reference files must be .dcp, .icc/.icm, .tif/.tiff (HaldCLUT), or .png.");
      }
      return { referenceId: uid() };
    },
  }),

  finishReferenceUpload: defineAction({
    description: "Assembles an uploaded DCP/ICC/HaldCLUT reference file into private storage, keeps its chunks as the durable engine copy renders materialize and path-remap to, and verifies it engine-side from those chunks. Re-uploading an existing name replaces it in place. Profile originals are never rewritten.",
    request: z.object({
      referenceId: z.string().min(1).max(80),
      name: z.string().min(1).max(255),
      total: z.number().int().min(1).max(400),
    }),
    response: z.object({
      ok: z.boolean(), size: z.number(), detail: z.string(), referenceId: z.string(),
    }),
    privileged: [Privileged.verifyFromStore],
    async handler(ctx, args) {
      requireOwner(ctx);
      const rows = await chunkRows(ctx, "reference", args.referenceId);
      if (rows.length !== args.total) {
        throw new Error(`Upload incomplete: ${rows.length} of ${args.total} chunks received.`);
      }
      const bytes = assemble(rows);
      const id = await storeReferenceBlob(ctx, args.name, bytes, args.referenceId);
      // Durable engine copy: keep the chunks; each render materializes
      // them engine-side and path-remaps layer copies to the assembled
      // references/<name>.
      await moveChunksToEngine(ctx, "reference", args.referenceId, "engine-reference", id);
      const engine = await verifyEngineFile(ctx, "reference", id, args.name);
      ctx.invalidateQueries();
      return {
        ok: true, size: bytes.length, referenceId: id,
        detail: engine.ok
          ? "Engine copy stored; renders materialize and path-remap to it."
          : `Stored; engine verification failed: ${engine.detail}`,
      };
    },
  }),

  deleteReference: defineAction({
    description: "Deletes one uploaded DCP/ICC/HaldCLUT reference file. Profiles referencing it will warn as missing again.",
    request: z.object({ referenceId: z.string().min(1).max(80) }),
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const row = (await db.select().from(schema.referenceFiles)
        .where(eq(schema.referenceFiles.id, args.referenceId)))[0];
      if (row) await ctx.blobs.delete(row.blobKey).catch(() => undefined);
      await db.delete(schema.referenceFiles).where(eq(schema.referenceFiles.id, args.referenceId));
      await clearChunks(ctx, "engine-reference", args.referenceId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  searchDcpCatalogue: defineAction({
    description:
      "Searches the catalogue (names/sizes only) of the owner's Camera_Profiles DCP library by brand/model. The DCP bytes are not bundled in this Space; extract the chosen file from its zip (ask Muse) and upload it as a reference, or upload the .dcp directly.",
    request: z.object({ query: z.string().trim().max(120).default("") }),
    response: z.object({
      total: z.number(),
      catalogueSize: z.number(),
      results: z.array(z.object({
        brand: z.string(), name: z.string(), size: z.number(), zip: z.string(),
        uploaded: z.boolean(),
      })),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const q = args.query.toLowerCase();
      const uploadedNames = new Set(
        (await ctx.db<typeof schema>().select().from(schema.referenceFiles))
          .map((r) => r.name.toLowerCase()),
      );
      const matches = DCP_CATALOGUE.filter(([brand, name]) =>
        !q || `${brand} ${name}`.toLowerCase().includes(q));
      return {
        total: matches.length,
        catalogueSize: DCP_CATALOGUE.length,
        results: matches.slice(0, 50).map(([brand, name, size, zip]) => ({
          brand, name, size, zip,
          uploaded: uploadedNames.has(name.toLowerCase()),
        })),
      };
    },
  }),

  // ---- AI mode ------------------------------------------------------------
  // Under Muse: Optimal edit. A scenario job runs through the owner's
  // Muse (ctx.agent.spawnTask, same bridge pattern as Cloud Drive):
  // the agent fetches the selected photo's preview/original chunks
  // with the one-time job token, edits it with image editing using
  // the scenario prompt template (server/src/aiScenarios.ts), and
  // returns the result through token-authorized staging as a NEW
  // photo "<name>_ai-<scenario>.jpg". The original is never touched.
  // If image editing is unavailable the agent must fail the job with
  // the reason — no fake filter. "Add text" is rendered in-app on a
  // canvas instead (exact wording, bilingual), so it needs no job.
  //
  // Difference verification (after a custom "align the two tables"
  // job silently returned an unchanged copy): the agent must compare
  // result vs source — visually in the target area AND by pixel
  // metrics above the recompression-noise floor (assessAiDifference;
  // strength guides the prompt, not acceptance, so a local geometric
  // edit is never rejected for modest global metrics) — retry once
  // with the stronger retry prompt if the target end-state was not
  // reached or the metrics are within noise, and fail honestly if the
  // retry also shows no visible change. aiFinalize re-checks the
  // reported metrics server-side and refuses to store an unchanged
  // copy, so no silent identical photo can be created.

  startAiEdit: defineAction({
    description:
      "Starts an AI mode edit of one photo for a chosen scenario (beauty portrait, remove anonymous people, food hero, wine label, restaurant ambience, landmark cleanup, sky enhance, low-light clean-up, architecture straighten, Instagram ready, vintage film, dramatic B&W, Muse avatars dining with avatar reference images attached so the owner's and network Muses dine as stylized characters, never invented strangers, custom instruction) at subtle/standard/strong strength. Muse edits the photo, verifies a visible difference (retrying once stronger, else failing honestly instead of storing an unchanged copy), and returns the verified result as a new AI-labelled photo with a change summary; the original stays untouched.",
    request: z.object({
      photoId: z.string().min(1).max(80),
      scenario: z.enum(AI_SCENARIO_IDS as [string, ...string[]]),
      strength: z.enum(["subtle", "standard", "strong"]).default("standard"),
      text: z.string().max(500).default(""),
      placement: z.enum(["bottom", "top"]).default("bottom"),
    }),
    response: z.object({
      jobId: z.string(), ok: z.boolean(), detail: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const scenario = aiScenario(args.scenario);
      if (!scenario) throw new Error(`Unknown AI scenario "${args.scenario}".`);
      if (scenario.needsText && !args.text.trim()) {
        throw new Error(
          args.scenario === "custom"
            ? "Describe the custom edit first, then Apply AI mode."
            : "Type the caption text first, then Apply AI mode.",
        );
      }
      const db = ctx.db<typeof schema>();
      const photo = (await db.select().from(schema.photos)
        .where(eq(schema.photos.id, args.photoId)))[0];
      if (!photo) throw new Error("Select a photo first, then Apply AI mode.");
      // Source for the image model: the cached 1280 px working copy
      // when present, else a JPEG/PNG original. A RAW original with
      // no working copy has nothing the model can open yet.
      const working = await chunkRows(ctx, "engine-working", photo.id);
      const ext = extOf(photo.name);
      if (!working.length && ext !== "jpg" && ext !== "jpeg" && ext !== "png") {
        throw new Error(
          `No preview of ${photo.name} for AI mode yet — render its preview ` +
          "(or tap Muse: Optimal edit) first, then Apply AI mode again.",
        );
      }
      // One running job per photo+scenario: a double-tap returns it.
      const active = (await db.select().from(schema.bridgeJobs)
        .where(and(
          eq(schema.bridgeJobs.kind, "ai-edit"),
          eq(schema.bridgeJobs.status, "pending"),
        ))
        .orderBy(desc(schema.bridgeJobs.createdAt)).limit(10))
        .find((j) => {
          const m = aiMetaOf(j);
          return m?.photoId === photo.id && m?.scenario === args.scenario &&
            Date.now() - j.createdAt <= 30 * 60 * 1000;
        });
      if (active) {
        return {
          jobId: active.id, ok: true,
          detail: `AI ${scenario.label} is already working on ${photo.name}…`,
        };
      }
      const id = uid();
      const token = uid() + uid();
      // Optional-text scenarios (Muse avatars dining) run with their
      // default when the field is blank; store the effective text so
      // retry / Open AI mode prefill shows what actually ran.
      const effectiveText = effectiveAiText(args.scenario, args.text);
      const meta: AiJobMeta = {
        photoId: photo.id, photoName: photo.name, scenario: args.scenario,
        strength: args.strength, text: effectiveText,
        placement: args.placement, resultPhotoId: "",
        resultName: aiResultName(photo.name, args.scenario),
        version: 2, changeSummary: "", attempts: 0,
      };
      await db.insert(schema.bridgeJobs).values({
        id, token, kind: "ai-edit", status: "pending",
        folder: scenario.label, driveName: photo.name,
        detail: "", listingJson: JSON.stringify(meta),
        createdAt: Date.now(), updatedAt: Date.now(),
      });
      const promptArgs = {
        scenarioId: args.scenario, strength: args.strength,
        text: effectiveText, placement: args.placement,
      };
      const prompt = buildAiPrompt(promptArgs);
      const retryPrompt = buildAiRetryPrompt(promptArgs);
      const t = AI_DIFF_THRESHOLDS[args.strength];
      const target = args.scenario === "custom" && args.text.trim()
        ? `the owner's instruction "${args.text.trim()}"`
        : `the "${scenario.label}" change`;
      // Muse avatars dining: the whole point is reference images.
      // Without them the model invents random photoreal strangers
      // (it did, five of them, at this very table), and with only
      // the owner's reference it invented generic stand-ins for the
      // network Muses (including a Disney-style Minnie). The owner
      // pointed out their avatars are on the Muse Network page, so
      // the job now attaches exact crops from that page — 小小,
      // Minnie, Jeng Lee's Muse — plus the owner's mosaic avatar.
      // Noor is not on that page: she joins only if a reference
      // for her has been supplied, never as a generic substitute.
      const isMuseDining = args.scenario === "muse-avatars-dining";
      const avatarReferenceStep = isMuseDining
        ? `1b. AVATAR REFERENCES — MANDATORY, before any editing. Guests requested: "${effectiveText}". Use these EXACT reference files, in this fixed order, for the default guests (or the named subset of them; if the request only names an occasion, use all four): (i) My Muse (mosaic) — the latest plain avatar-*.webp in ~/workspace/avatars/ (newest by name/mtime; skip avatar-options-*, *-darkmode, *-alpha, *-keyed and video files; open it to confirm it is the colorful mosaic Muse with the small yellow figure at the front); (ii) 小小 (shark-hood cat) — ~/workspace/muse-avatar-refs/xiaoxiao.jpg (grey-and-white tabby cat in a grey shark hood with dorsal fin and jagged white teeth); (iii) Minnie (poodle in straw hat) — ~/workspace/muse-avatar-refs/minnie.jpg (brown/orange pixel-art poodle in a yellow straw hat with pink tulip and pink gingham dress; a poodle, NOT Disney/Minnie Mouse); (iv) Jeng Lee's Muse (grey figure) — ~/workspace/muse-avatar-refs/jenglee-muse.jpg (matte grey figure, cream spherical head with black X eyes, white gloved hands). Open each file to confirm it matches its description before editing. Do NOT search for, download, or substitute other avatar images for these four. If any named default reference file is missing or unreadable, stop and invoke "bridgeComplete" with status "failed" naming the missing file — never invent or genericize that guest. Noor is NOT on the owner's Muse Network page: include Noor only if she is named AND a reference for her has been supplied (e.g. ~/workspace/muse-avatar-refs/noor.jpg, .png, or .webp exists, or the request gives her reference path); otherwise omit Noor entirely and note in the changeSummary and final detail that no Noor reference was supplied. The same rule applies to any other named Muse: supplied reference attached, or omitted and noted — never a generic substitute. Never edit this scenario from the words alone.`
        : "";
      const museVisualCheck = isMuseDining
        ? ` For this scenario the visual check ALSO requires: every diner matches its attached exact avatar reference and description — owner's colorful mosaic Muse; 小小 the grey-and-white tabby cat in a grey shark hood; Minnie the brown/orange poodle in a yellow straw hat and pink gingham dress (a poodle, NOT Disney/Minnie Mouse: mouse ears or a bow FAIL); Jeng Lee's Muse the matte grey figure with cream spherical X-eyed head and white gloves — seated at the table, with NO generic substitutes, NO Noor or other Muse without an attached supplied reference, NO invented human strangers, and NO photorealistic human faces anywhere. A lively dinner of random or generic people FAILS verification even though it differs visibly.`
        : "";
      const museReferenceNote = isMuseDining
        ? ` The changeSummary must also state which exact avatar references were attached (e.g. "References: owner's mosaic Muse, 小小 (xiaoxiao.jpg), Minnie the poodle (minnie.jpg), Jeng Lee's Muse (jenglee-muse.jpg)"), and note any named Muse omitted for lack of a supplied reference (e.g. "Noor omitted — no reference supplied").`
        : "";
      const message = [
        `AI mode edit for the RawTherapee Batch Editor (slug "rawtherapee-batch-editor"): scenario "${scenario.label}" (${args.strength}) on the owner's photo "${photo.name}". The result must come back as a NEW photo; the original must not be modified. A previous custom job silently returned an unchanged copy — that must never happen again: verify a visible difference (step 3) before uploading anything.`,
        `1. Invoke "aiGetSource" on slug "rawtherapee-batch-editor" with { token: "${token}" } — it returns { fileName, mime, total, resultName, prompt, retryPrompt, diffThresholds }. Then fetch every chunk via "aiGetSourceChunk" { token: "${token}", idx } for idx 0..total-1 and reassemble the exact bytes (base64 chunks in idx order) into a local image file. Keep that source file for the step-3 comparison.`,
        ...(avatarReferenceStep ? [avatarReferenceStep] : []),
        isMuseDining
          ? `2. Edit with your image-editing tool (media.image_gen), passing the source scene image FIRST and then the exact avatar reference files from step 1b as additional input images, in the fixed order: owner's latest mosaic avatar from ~/workspace/avatars/, then ~/workspace/muse-avatar-refs/xiaoxiao.jpg, then ~/workspace/muse-avatar-refs/minnie.jpg, then ~/workspace/muse-avatar-refs/jenglee-muse.jpg (skipping any guest the request clearly excluded; a supplied Noor reference, if any, goes last). Prepend one line mapping the actual inputs in order (for the default four: "First image: the restaurant scene. Second image: My Muse (mosaic) avatar reference. Third image: 小小 (shark-hood cat) avatar reference. Fourth image: Minnie (poodle in straw hat) avatar reference — a poodle, not Disney. Fifth image: Jeng Lee's Muse (grey figure) avatar reference."), then use this prompt VERBATIM:\n---\n${prompt}\n---`
          : `2. Edit that image with your image-editing tool (media.image_gen), passing the source image file as the input image and using this prompt VERBATIM:\n---\n${prompt}\n---`,
        `3. VERIFY THE DIFFERENCE before uploading. (a) Visual target check: open/view both the source and the result and confirm ${target} actually happened in the target area — e.g. for alignment, the named objects' edges really form one straight line. A regenerated near-copy that merely looks similar FAILS this check even if pixels differ.${museVisualCheck} (b) Pixel metrics: resize source and result to identical dimensions (long edge capped at 512 px, RGB) and compute meanAbsDiff (mean per-channel absolute difference, 0-255), changedPixelFraction (fraction of pixels with any channel |diff| > 24), and maxTileChangedFraction (largest such fraction over an 8x8 grid). Python with PIL is available; compute real numbers, never estimate or invent them. The metrics are only a recompression-noise floor, the same at every strength (${args.strength} guides how pronounced the edit should be, not acceptance): they pass when ANY of meanAbsDiff > ${t.meanAbsDiff}, changedPixelFraction > ${t.changedPixelFraction}, maxTileChangedFraction >= ${t.maxTileChangedFraction}. A local geometric edit legitimately scores modest global numbers (a confirmed table alignment measured meanAbsDiff 3.24, changedPixelFraction 0.0128) — if the visual target check passes and the metrics clear this noise floor, ACCEPT the result; never retry or reject it for not being "strong enough".`,
        `4. If the visual target check fails OR the metrics are within recompression noise (all of meanAbsDiff <= ${t.meanAbsDiff}, changedPixelFraction <= ${t.changedPixelFraction}, maxTileChangedFraction < ${t.maxTileChangedFraction}), RETRY ONCE: edit the SOURCE image again with media.image_gen${isMuseDining ? ", re-attaching the same avatar reference images after the scene image with the same input-mapping line" : ""} using this stronger prompt VERBATIM, then repeat step 3 on the new result:\n---\n${retryPrompt}\n---`,
        isMuseDining
          ? `5. If the retry also fails verification (unchanged, OR diners who are invented human strangers / photoreal faces / generic substitutes instead of the exact reference-matching characters — including Minnie drawn as Disney/Minnie Mouse instead of the straw-hat poodle), do NOT upload or finalize it. Invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "failed", detail: "AI ${scenario.label} couldn't seat the Muse avatars after 2 attempts — no photo was added; original untouched. <one sentence on what went wrong, e.g. which character did not match its reference or that the model kept inventing people, with the measured metrics>" } and stop.`
          : `5. If the retry also fails verification, do NOT upload or finalize an unchanged copy. Invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "failed", detail: "AI ${scenario.label} made no visible change after 2 attempts — no photo was added; original untouched. <one sentence on what did not change, with the measured metrics>" } and stop.`,
        `6. If image editing is unavailable or fails, do NOT substitute a filter, a stock image, or a regenerated scene: invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "failed", detail: "<the explicit reason image editing could not be done>" } and stop.`,
        `7. Only with a verified result: save it as a JPEG (convert if needed, quality ~92, keep the source aspect ratio unless the prompt says otherwise). Upload it back in ~1 MB base64 slices via "aiPutChunk" on slug "rawtherapee-batch-editor" with { token: "${token}", idx, total, data } (uploading idx 0 discards any earlier staged attempt).`,
        `8. Invoke "aiFinalize" with { token: "${token}", changeSummary: "<one sentence naming exactly what visibly changed and where, e.g. 'The two marble tables were moved/rotated so their front edges form one straight line'>", targetVisible: true, attempts: <1 or 2>, meanAbsDiff: <measured>, changedPixelFraction: <measured>, maxTileChangedFraction: <measured> } — it re-checks the metrics, stores the result as the new photo "${meta.resultName}", and returns { resultPhotoId, resultName, detail }.${museReferenceNote} If aiFinalize rejects the result as no visible change, treat that as a failed verification: retry per step 4 if you have not yet, otherwise fail per step 5.`,
        `9. Finish by invoking "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "done", detail: "AI ${scenario.label} done — ${meta.resultName} added; original untouched. Change: <the same changeSummary> (attempt <1 or 2>, verified visible difference)." } so the owner can check it with the compare slider.${isMuseDining ? " The detail must keep the avatar-reference note from the changeSummary, including any named Muse omitted because no reference was supplied (e.g. Noor)." : ""}`,
        `You must invoke "bridgeComplete" exactly once in every outcome — success or any error (status "failed" with the reason) — because the editor shows this AI job as working until you do. Never claim success without aiFinalize returning a resultPhotoId, and never store a result you have not verified visibly differs in the target area.`,
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(message, { expectsAction: "bridgeComplete" });
      const detail = spawned.ok
        ? `AI ${scenario.label} working on ${photo.name}…`
        : `Could not start the AI task: ${spawned.error}`;
      if (!spawned.ok) {
        await db.update(schema.bridgeJobs)
          .set({ status: "failed", detail, updatedAt: Date.now() })
          .where(eq(schema.bridgeJobs.id, id));
      }
      ctx.invalidateQueries();
      return { jobId: id, ok: spawned.ok, detail };
    },
  }),

  aiGetSource: defineAction({
    description:
      "AI bridge only: describes the source image for an AI mode job (file name, MIME, chunk count, result name, scenario prompt, stronger retry prompt, and the difference-verification thresholds the result must clear). Requires the one-time job token.",
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      fileName: z.string(), mime: z.string(), total: z.number(),
      resultName: z.string(), prompt: z.string(), retryPrompt: z.string(),
      diffThresholds: z.object({
        meanAbsDiff: z.number(), changedPixelFraction: z.number(),
        maxTileChangedFraction: z.number(),
      }),
    }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "ai-edit") throw new Error("This token is not an AI mode job.");
      const meta = aiMetaOf(job);
      if (!meta) throw new Error("AI job metadata is missing.");
      const working = await chunkRows(ctx, "engine-working", meta.photoId);
      const rows = working.length
        ? working
        : await chunkRows(ctx, "engine-photo", meta.photoId);
      if (!rows.length) {
        throw new Error("No source image chunks stored for this photo.");
      }
      return {
        fileName: working.length
          ? `${meta.photoName.replace(/\.[^.]+$/, "")}_preview.jpg`
          : meta.photoName,
        mime: working.length ? "image/jpeg" : mimeOf(meta.photoName, ""),
        total: rows.length,
        resultName: meta.resultName,
        prompt: buildAiPrompt({
          scenarioId: meta.scenario, strength: meta.strength,
          text: meta.text, placement: meta.placement,
        }),
        retryPrompt: buildAiRetryPrompt({
          scenarioId: meta.scenario, strength: meta.strength,
          text: meta.text, placement: meta.placement,
        }),
        diffThresholds: AI_DIFF_THRESHOLDS[meta.strength],
      };
    },
  }),

  aiGetSourceChunk: defineAction({
    description:
      "AI bridge only: returns one base64 chunk of the AI mode job's source image. Requires the one-time job token.",
    request: z.object({
      token: z.string().min(1).max(200),
      idx: z.number().int().min(0).max(400),
    }),
    response: z.object({ data: z.string(), total: z.number() }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "ai-edit") throw new Error("This token is not an AI mode job.");
      const meta = aiMetaOf(job);
      if (!meta) throw new Error("AI job metadata is missing.");
      const working = await chunkRows(ctx, "engine-working", meta.photoId);
      const rows = working.length
        ? working
        : await chunkRows(ctx, "engine-photo", meta.photoId);
      const row = rows[args.idx];
      if (!row) throw new Error(`Source chunk ${args.idx} not found.`);
      return { data: row.data, total: rows.length };
    },
  }),

  aiPutChunk: defineAction({
    description:
      "AI bridge only: stages one base64 chunk of the verified AI-edited result image; uploading idx 0 discards any earlier staged attempt (e.g. after a verification retry). Requires the one-time job token.",
    request: z.object({
      token: z.string().min(1).max(200),
      idx: z.number().int().min(0).max(400),
      total: z.number().int().min(1).max(400),
      data: z.string().max(1_600_000),
    }),
    response: ok,
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "ai-edit") throw new Error("This token is not an AI mode job.");
      const meta = aiMetaOf(job);
      // A fresh upload (idx 0) supersedes any earlier staged attempt,
      // so a verification retry never mixes chunks from both results.
      if (args.idx === 0) await clearChunks(ctx, "ai-result", job.id);
      await ctx.db<typeof schema>().insert(schema.stagingChunks).values({
        ownerKind: "ai-result", ownerId: job.id,
        fileName: meta?.resultName ?? "ai-result.jpg", mime: "image/jpeg",
        idx: args.idx, total: args.total, data: args.data,
      });
      return { ok: true };
    },
  }),

  aiFinalize: defineAction({
    description:
      "AI bridge only: assembles the staged, difference-verified AI-edited result into a new AI-labelled photo in the editor (original untouched) and returns its id, name, and change detail. Requires the one-time job token plus the verification report (changeSummary, targetVisible, attempts, and measured pixel-difference metrics); a result with no visible change is rejected and no photo is created.",
    request: z.object({
      token: z.string().min(1).max(200),
      // Difference-verification report (required for version-2 jobs;
      // optional in the schema only so a pre-upgrade in-flight job
      // can still finish).
      changeSummary: z.string().trim().max(500).default(""),
      targetVisible: z.boolean().default(false),
      attempts: z.number().int().min(1).max(2).default(1),
      meanAbsDiff: z.number().min(0).max(255).optional(),
      changedPixelFraction: z.number().min(0).max(1).optional(),
      maxTileChangedFraction: z.number().min(0).max(1).optional(),
    }),
    response: z.object({
      resultPhotoId: z.string(), resultName: z.string(), detail: z.string(),
    }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "ai-edit") throw new Error("This token is not an AI mode job.");
      const meta = aiMetaOf(job);
      if (!meta) throw new Error("AI job metadata is missing.");
      if (meta.resultPhotoId) {
        return {
          resultPhotoId: meta.resultPhotoId, resultName: meta.resultName,
          detail: meta.changeSummary
            ? `Change: ${meta.changeSummary}` : "",
        };
      }
      // Difference gate: never store a silent identical copy. The
      // agent must attest the target change is visually present and
      // report measured pixel metrics clearing the recompression-
      // noise floor; otherwise the staged result is refused (chunks
      // stay staged until a retry upload replaces them or the job
      // is completed as failed, which clears them).
      let diff: AiDifferenceMetrics | undefined;
      if ((meta.version ?? 1) >= 2) {
        if (!args.targetVisible || args.changeSummary.length < 8) {
          throw new Error(
            "AI result rejected: no verified visible change reported " +
            "(targetVisible + a changeSummary naming what changed are " +
            "required). Retry once with the stronger retry prompt, or " +
            "complete the job as failed with a no-visible-change " +
            "detail. No photo was created.",
          );
        }
        if (args.meanAbsDiff === undefined ||
            args.changedPixelFraction === undefined ||
            args.maxTileChangedFraction === undefined) {
          throw new Error(
            "AI result rejected: measured difference metrics " +
            "(meanAbsDiff, changedPixelFraction, " +
            "maxTileChangedFraction) are required. Compute them from " +
            "source vs result; do not estimate. No photo was created.",
          );
        }
        diff = {
          meanAbsDiff: args.meanAbsDiff,
          changedPixelFraction: args.changedPixelFraction,
          maxTileChangedFraction: args.maxTileChangedFraction,
        };
        const verdict = assessAiDifference(diff, meta.strength);
        if (!verdict.visible) {
          throw new Error(
            `AI result rejected: ${verdict.reason} Retry once with ` +
            "the stronger retry prompt, or complete the job as failed " +
            "with a no-visible-change detail. No photo was created.",
          );
        }
      }
      const rows = await chunkRows(ctx, "ai-result", job.id);
      const total = rows[0]?.total ?? 0;
      if (!rows.length || rows.length !== total) {
        throw new Error(
          `AI result incomplete: ${rows.length} of ${total} chunks received.`,
        );
      }
      const bytes = assemble(rows);
      const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
      const isPng = bytes.length > 4 && bytes[0] === 0x89 && bytes[1] === 0x50;
      if (!isJpeg && !isPng) {
        throw new Error("AI result is not a JPEG/PNG image — not stored.");
      }
      const db = ctx.db<typeof schema>();
      // Keep the canonical name; suffix only on a real name clash.
      const existing = new Set(
        (await db.select().from(schema.photos)).map((p) => p.name.toLowerCase()),
      );
      let resultName = isPng
        ? meta.resultName.replace(/\.jpg$/, ".png")
        : meta.resultName;
      if (existing.has(resultName.toLowerCase())) {
        const stem = resultName.replace(/\.[^.]+$/, "");
        const ext = resultName.slice(stem.length);
        let n = 2;
        while (existing.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
        resultName = `${stem}-${n}${ext}`;
      }
      const photoId = uid();
      const mime = isPng ? "image/png" : "image/jpeg";
      const blobKey = `originals/${photoId}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: mime });
      const label = aiScenario(meta.scenario)?.label ?? meta.scenario;
      await db.insert(schema.photos).values({
        id: photoId, name: resultName, mime, size: bytes.length, blobKey,
        source: "ai-edit", series: `AI · ${label}`, approved: 1,
        tweakExposure: 0, tweakTemp: null, meanLuma: null,
        // The result itself is its before-preview, so it shows in the
        // filmstrip/grid immediately; the engine renders after next.
        beforeBlobKey: blobKey, afterBlobKey: null, afterRecipeHash: "",
        inputReady: 1, createdAt: Date.now(),
      });
      await moveChunksToEngine(ctx, "ai-result", job.id, "engine-photo", photoId);
      const changeSummary = args.changeSummary.trim();
      await db.update(schema.bridgeJobs).set({
        listingJson: JSON.stringify({
          ...meta, resultPhotoId: photoId, resultName,
          changeSummary, attempts: args.attempts, diff,
        }),
        updatedAt: Date.now(),
      }).where(eq(schema.bridgeJobs.id, job.id));
      ctx.invalidateQueries();
      return {
        resultPhotoId: photoId, resultName,
        detail: changeSummary
          ? `Change: ${changeSummary} (attempt ${args.attempts}, ` +
            "verified visible difference)."
          : "",
      };
    },
  }),

  // ---- Muse bridge to Muse Cloud Drive -----------------------------------
  // A separate Space cannot browse Muse Cloud Drive directly. Muse carries
  // files between the two apps using these token-authorized staging actions.

  setCloudDrive: defineAction({
    description:
      "Saves the Muse Cloud Drive connection: the Drive Space's display name (flexible, any name) and the default import/export folders.",
    request: cloudDriveSchema,
    response: ok,
    async handler(ctx, args) {
      requireOwner(ctx);
      await saveCloudDrive(ctx, args);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getCloudDriveSetupGuide: defineAction({
    description:
      "Returns the Markdown instructions for connecting a Muse Cloud Drive Space (any name; create one first if none exists) to this editor for photo import and export saving. Generic setup text only, no user data.",
    request: z.object({}),
    response: z.object({ fileName: z.string(), markdown: z.string() }),
    async handler(ctx) {
      // No owner check: the guide is generic instructions another user
      // or their Muse may fetch before/without owning this copy. It
      // carries only the saved Drive/folder names when the owner asks.
      const cfg = isOwner(ctx)
        ? await loadCloudDrive(ctx)
        : cloudDriveSchema.parse({});
      return {
        fileName: "connect-muse-cloud-drive.md",
        markdown: cloudDriveGuide(cfg),
      };
    },
  }),

  startBridgeImport: defineAction({
    description:
      "Asks Muse to import photos, PP3 profiles, and reference files from a folder in the user's Muse Cloud Drive Space (named by driveName, flexible) into this editor. Originals stay untouched.",
    request: z.object({
      folder: z.string().trim().min(1).max(200),
      driveName: z.string().trim().min(1).max(120).default("Muse Cloud Drive"),
    }),
    response: z.object({
      jobId: z.string(), ok: z.boolean(), detail: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const cfg = await loadCloudDrive(ctx);
      await saveCloudDrive(ctx, {
        ...cfg, driveName: args.driveName, importFolder: args.folder,
      });
      // One carry at a time: a double-tap (or a tap while a previous
      // import is still running) returns the running job instead of
      // spawning a second agent importing the same folder twice.
      // Jobs pending over 30 minutes are treated as stuck and a new
      // one may start, matching the dialog's stale-job rule.
      const active = (await ctx.db<typeof schema>().select()
        .from(schema.bridgeJobs)
        .where(and(
          eq(schema.bridgeJobs.kind, "import"),
          eq(schema.bridgeJobs.status, "pending"),
        ))
        .orderBy(desc(schema.bridgeJobs.createdAt)).limit(1))[0];
      if (active && Date.now() - active.createdAt <= 30 * 60 * 1000) {
        return {
          jobId: active.id, ok: true,
          detail:
            `An import is already running — Muse is carrying files ` +
            `from "${active.driveName}" / ${active.folder}.`,
        };
      }
      const id = uid();
      const token = uid() + uid();
      await ctx.db<typeof schema>().insert(schema.bridgeJobs).values({
        id, token, kind: "import", status: "pending", folder: args.folder,
        driveName: args.driveName,
        detail: "", createdAt: Date.now(), updatedAt: Date.now(),
      });
      const message = [
        `Bridge import for the RawTherapee Batch Editor (slug "rawtherapee-batch-editor").`,
        `1. Find the user's Muse Cloud Drive Space: its display name is "${args.driveName}" (the name is flexible; its slug may differ — locate the Space by that exact display name, e.g. slug "muse-cloud-drive" when the name is "Muse Cloud Drive"). If no such Space exists, invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "failed", detail: "No Cloud Drive Space named \\"${args.driveName}\\" was found. Create a private Muse Cloud Drive Space first (any name), then enter its exact name in the editor's Muse Cloud Drive dialog (the button beside Add photos) and retry." } and stop.`,
        `2. In that Drive, list the folder "${args.folder}" (and its "Profiles" subfolder if present). If the folder does not exist or is empty, still finish via bridgeComplete with status "done" and a detail saying 0 files were imported and why.`,
        `3. For each photo file (ARW/DNG/other RAW, JPEG, TIFF, PNG; skip HEIC/HEIF and note it), each .pp3 profile, and each DCP/ICC/HaldCLUT reference file, download its exact bytes via that app's actions.`,
        `4. Transfer each file into slug "rawtherapee-batch-editor" by invoking "bridgePutChunk" with { token: "${token}", fileName, mime, idx, total, data } where data is base64 of ~1MB slices. Keep original filenames.`,
        `5. Then invoke "bridgeFinalizeImport" with { token: "${token}" }.`,
        `6. Finish by invoking "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "done" or "failed", detail: "<how many photos/profiles/references imported, Drive and folder used, duplicates skipped (already in editor — use the duplicates count and skipped list bridgeFinalizeImport returned), any other skipped files or errors>" }.`,
        `You must invoke "bridgeComplete" exactly once in every outcome — including an empty or missing folder (status "done", 0 files imported, detail saying why) and any error (status "failed" with the reason) — because the editor's dialog and File Browser show this job as running until you do.`,
        `Originals in the Cloud Drive must not be modified or deleted.`,
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(message, { expectsAction: "bridgeComplete" });
      const detail = spawned.ok
        ? `Muse is carrying files from "${args.driveName}"…`
        : `Could not start the bridge task: ${spawned.error}`;
      if (!spawned.ok) {
        await ctx.db<typeof schema>().update(schema.bridgeJobs)
          .set({ status: "failed", detail, updatedAt: Date.now() })
          .where(eq(schema.bridgeJobs.id, id));
      }
      ctx.invalidateQueries();
      return { jobId: id, ok: spawned.ok, detail };
    },
  }),

  startBridgeBrowse: defineAction({
    description:
      "Asks Muse to list the folder tree of the user's Muse Cloud Drive Space (named by driveName, flexible) and write the listing back, so the file-manager browse dialog can show folders and files to pick from. Read-only; nothing is moved.",
    request: z.object({
      driveName: z.string().trim().min(1).max(120).default("Muse Cloud Drive"),
    }),
    response: z.object({
      jobId: z.string(), ok: z.boolean(), detail: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const cfg = await loadCloudDrive(ctx);
      await saveCloudDrive(ctx, { ...cfg, driveName: args.driveName });
      // One listing at a time, same rule as import: a second tap
      // while one is running returns the running job.
      const active = (await ctx.db<typeof schema>().select()
        .from(schema.bridgeJobs)
        .where(and(
          eq(schema.bridgeJobs.kind, "browse"),
          eq(schema.bridgeJobs.status, "pending"),
        ))
        .orderBy(desc(schema.bridgeJobs.createdAt)).limit(1))[0];
      if (active && Date.now() - active.createdAt <= 30 * 60 * 1000) {
        return {
          jobId: active.id, ok: true,
          detail: `Already browsing "${active.driveName}" — the folder list appears here when Muse reports back.`,
        };
      }
      const id = uid();
      const token = uid() + uid();
      await ctx.db<typeof schema>().insert(schema.bridgeJobs).values({
        id, token, kind: "browse", status: "pending", folder: "(browse)",
        driveName: args.driveName,
        detail: "", createdAt: Date.now(), updatedAt: Date.now(),
      });
      const message = [
        `Bridge browse for the RawTherapee Batch Editor (slug "rawtherapee-batch-editor"). This is READ-ONLY: list files, move nothing.`,
        `1. Find the user's Muse Cloud Drive Space: its display name is "${args.driveName}" (the name is flexible; its slug may differ — locate the Space by that exact display name, e.g. slug "muse-cloud-drive" when the name is "Muse Cloud Drive"). If no such Space exists, invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "failed", detail: "No Cloud Drive Space named \\"${args.driveName}\\" was found. Create a private Muse Cloud Drive Space first (any name), then enter its exact name in the editor's Muse Cloud Drive dialog (the button beside Add photos) and tap Browse again." } and stop.`,
        `2. List that Drive's ENTIRE folder tree using its own actions (list folders/files recursively from the root; follow its pagination if any). Cap at 3000 entries; if the Drive has more, include the first 3000 and say so in the final detail.`,
        `3. Invoke "bridgePutListing" on slug "rawtherapee-batch-editor" with { token: "${token}", entries: [...] } where each entry is { path, name, kind, size, mime, modifiedAt, thumb } (thumb optional, see step 3b): path is the full "/"-separated path from the Drive root with NO leading slash (e.g. "RawTherapee Test/DSC05300.ARW"; a root file's path is just its name), name is the bare file/folder name, kind is "folder" or "file", size is bytes (0 for folders or unknown), mime is the file's MIME type or "", modifiedAt is the last-modified time as epoch milliseconds when the Drive reports one (its updatedAt/modified field; convert ISO strings with Date.parse), else 0. Include every folder (even empty ones) and every file at every level, of every type.`,
        `3b. Thumbnails (best effort, NEVER block or fail the listing on them): for image files (JPEG/PNG/WebP, not RAW/HEIC) include thumb as a data URI "data:image/jpeg;base64,..." of the image downscaled to at most 160px on the long edge, JPEG quality ~60, at most ~24 KB of base64 each. Cap at 80 thumbnails total (prefer the most recently modified images) and skip any file you cannot fetch/downscale cheaply — those entries simply omit thumb and the editor shows a type tile. For RAW files omit thumb unless an embedded preview is extractable with tools you already have at hand; do not install anything for this.`,
        `4. Then invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "done", detail: "<N folders and M files listed in \\"${args.driveName}\\">" }.`,
        `You must invoke "bridgeComplete" exactly once in every outcome — success, missing Drive, or any error (status "failed" with the reason) — because the editor's browse dialog shows this job as running until you do. Do not modify, move, or delete anything in the Drive.`,
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(message, { expectsAction: "bridgeComplete" });
      const detail = spawned.ok
        ? `Muse is listing "${args.driveName}"…`
        : `Could not start the browse task: ${spawned.error}`;
      if (!spawned.ok) {
        await ctx.db<typeof schema>().update(schema.bridgeJobs)
          .set({ status: "failed", detail, updatedAt: Date.now() })
          .where(eq(schema.bridgeJobs.id, id));
      }
      ctx.invalidateQueries();
      return { jobId: id, ok: spawned.ok, detail };
    },
  }),

  startBridgeImportSelected: defineAction({
    description:
      "Asks Muse to import only the selected files/folders (full Drive paths picked in the browse dialog) from the user's Muse Cloud Drive Space into this editor. A selected folder imports its importable contents recursively. Originals stay untouched.",
    request: z.object({
      driveName: z.string().trim().min(1).max(120).default("Muse Cloud Drive"),
      paths: z.array(z.string().trim().min(1).max(500)).min(1).max(200),
    }),
    response: z.object({
      jobId: z.string(), ok: z.boolean(), detail: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const paths = [...new Set(args.paths)];
      const cfg = await loadCloudDrive(ctx);
      await saveCloudDrive(ctx, { ...cfg, driveName: args.driveName });
      const active = (await ctx.db<typeof schema>().select()
        .from(schema.bridgeJobs)
        .where(and(
          eq(schema.bridgeJobs.kind, "import"),
          eq(schema.bridgeJobs.status, "pending"),
        ))
        .orderBy(desc(schema.bridgeJobs.createdAt)).limit(1))[0];
      if (active && Date.now() - active.createdAt <= 30 * 60 * 1000) {
        return {
          jobId: active.id, ok: true,
          detail:
            `An import is already running — Muse is carrying files ` +
            `from "${active.driveName}" / ${active.folder}.`,
        };
      }
      const id = uid();
      const token = uid() + uid();
      const label = `Browse selection (${paths.length} item${paths.length === 1 ? "" : "s"})`;
      await ctx.db<typeof schema>().insert(schema.bridgeJobs).values({
        id, token, kind: "import", status: "pending", folder: label,
        driveName: args.driveName,
        detail: "", createdAt: Date.now(), updatedAt: Date.now(),
      });
      const message = [
        `Bridge import (selected items) for the RawTherapee Batch Editor (slug "rawtherapee-batch-editor").`,
        `1. Find the user's Muse Cloud Drive Space: its display name is "${args.driveName}" (the name is flexible; its slug may differ — locate the Space by that exact display name, e.g. slug "muse-cloud-drive" when the name is "Muse Cloud Drive"). If no such Space exists, invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "failed", detail: "No Cloud Drive Space named \\"${args.driveName}\\" was found. Create a private Muse Cloud Drive Space first (any name), then enter its exact name in the editor's Muse Cloud Drive dialog and retry." } and stop.`,
        `2. The owner picked exactly these Drive paths in the editor's browse dialog (full "/"-separated paths from the Drive root): ${JSON.stringify(paths)}. Import ONLY these. A path that is a folder imports its importable contents RECURSIVELY (all subfolders). A path that no longer exists is skipped and noted in the final detail.`,
        `3. For each selected photo file (ARW/DNG/other RAW, JPEG, TIFF, PNG; skip HEIC/HEIF and note it), each .pp3 profile, and each DCP/ICC/HaldCLUT reference file, download its exact bytes via that app's actions. Skip other file types and note them.`,
        `4. Transfer each file into slug "rawtherapee-batch-editor" by invoking "bridgePutChunk" with { token: "${token}", fileName, mime, idx, total, data } where data is base64 of ~1MB slices. Keep original filenames (bare names, no folder prefix). If two selected files share a bare name, transfer both anyway and note it.`,
        `5. Then invoke "bridgeFinalizeImport" with { token: "${token}" }.`,
        `6. Finish by invoking "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${token}", status: "done" or "failed", detail: "<how many photos/profiles/references imported from the ${paths.length} selected item(s) in \\"${args.driveName}\\", any skipped files or errors>" }.`,
        `You must invoke "bridgeComplete" exactly once in every outcome — including nothing importable among the selection (status "done", 0 files, detail saying why) and any error (status "failed" with the reason) — because the editor's dialog shows this job as running until you do.`,
        `Originals in the Cloud Drive must not be modified or deleted.`,
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(message, { expectsAction: "bridgeComplete" });
      const detail = spawned.ok
        ? `Muse is carrying the ${paths.length} selected item(s) from "${args.driveName}"…`
        : `Could not start the bridge task: ${spawned.error}`;
      if (!spawned.ok) {
        await ctx.db<typeof schema>().update(schema.bridgeJobs)
          .set({ status: "failed", detail, updatedAt: Date.now() })
          .where(eq(schema.bridgeJobs.id, id));
      }
      ctx.invalidateQueries();
      return { jobId: id, ok: spawned.ok, detail };
    },
  }),

  createBridgeExportJob: defineAction({
    description:
      "Creates a bridge export job; the client then stages edited copies (and PP3 sidecars, each file 4 MB or smaller) as chunks for Muse to carry into the user's Muse Cloud Drive Space (named by driveName, flexible).",
    request: z.object({
      folder: z.string().trim().min(1).max(200),
      driveName: z.string().trim().min(1).max(120).default("Muse Cloud Drive"),
    }),
    response: z.object({ jobId: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const cfg = await loadCloudDrive(ctx);
      await saveCloudDrive(ctx, {
        ...cfg, driveName: args.driveName, exportFolder: args.folder,
      });
      const id = uid();
      await ctx.db<typeof schema>().insert(schema.bridgeJobs).values({
        id, token: uid() + uid(), kind: "export", status: "staging",
        driveName: args.driveName,
        folder: args.folder, detail: "", createdAt: Date.now(), updatedAt: Date.now(),
      });
      ctx.invalidateQueries();
      return { jobId: id };
    },
  }),

  launchBridgeExport: defineAction({
    description:
      "Asks Muse to carry the staged edited copies into the chosen Muse Cloud Drive folder (originals untouched).",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean(), detail: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const job = (await db.select().from(schema.bridgeJobs)
        .where(eq(schema.bridgeJobs.id, args.jobId)))[0];
      if (!job || job.kind !== "export") throw new Error("Export job not found.");
      const staged = await chunkRows(ctx, "bridge-export", job.id);
      if (staged.length === 0) throw new Error("No edited copies staged for this job yet.");
      // Explicit per-file cap: the bounded transport cannot carry a
      // larger file (typical for full-res 16-bit TIFF). Fail here with
      // guidance instead of letting the carry task die mid-transfer.
      const bytesByFile = new Map<string, number>();
      for (const row of staged) {
        bytesByFile.set(
          row.fileName,
          (bytesByFile.get(row.fileName) ?? 0) + Math.floor((row.data.length * 3) / 4),
        );
      }
      const oversized = [...bytesByFile.entries()]
        .filter(([, bytes]) => bytes > BRIDGE_EXPORT_MAX_BYTES);
      if (oversized.length) {
        const names = oversized
          .map(([name, bytes]) => `${name} (${(bytes / (1024 * 1024)).toFixed(1)} MB)`)
          .join(", ");
        const detail =
          `Too large to save to Muse Cloud Drive: ${names}. Each file sent ` +
          `through the bridge must be 4 MB or smaller (full-res 16-bit TIFF ` +
          `usually exceeds this). Re-export as JPEG for the Drive, or use ` +
          `ZIP download for the TIFF master. Nothing was sent.`;
        await db.update(schema.bridgeJobs).set({
          status: "failed", detail, updatedAt: Date.now(),
        }).where(eq(schema.bridgeJobs.id, job.id));
        await clearChunks(ctx, "bridge-export", job.id);
        ctx.invalidateQueries();
        throw new Error(detail);
      }
      const message = [
        `Bridge export for the RawTherapee Batch Editor (slug "rawtherapee-batch-editor").`,
        `1. Find the user's Muse Cloud Drive Space: its display name is "${job.driveName}" (the name is flexible; its slug may differ — locate the Space by that exact display name, e.g. slug "muse-cloud-drive" when the name is "Muse Cloud Drive"). If no such Space exists, invoke "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${job.token}", status: "failed", detail: "No Cloud Drive Space named \\"${job.driveName}\\" was found. Create a private Muse Cloud Drive Space first (any name), then enter its exact name in the editor's Muse Cloud Drive dialog or the Queue tab's Save to Muse Cloud Drive controls and retry." } and stop.`,
        `2. Invoke "bridgeListOutbox" on slug "rawtherapee-batch-editor" with { token: "${job.token}" } to list staged files.`,
        `3. For each file, fetch every chunk via "bridgeGetChunk" { token: "${job.token}", fileName, idx } and reassemble the exact bytes (base64 chunks in idx order).`,
        job.folder === "/"
          ? `4. Upload each file into that Drive's ROOT (no folder) using that app's chunked upload actions, keeping filenames (edited copies and their .pp3 sidecars). Never overwrite or modify originals; if a name already exists, keep both by adding a suffix and note it.`
          : `4. Upload each file into that Drive's folder "${job.folder}" (a "/"-separated path from the root) using that app's chunked upload actions, keeping filenames (edited copies and their .pp3 sidecars). Create the folder (and any missing parents) if needed. Never overwrite or modify originals; if a name already exists, keep both by adding a suffix and note it.`,
        `5. Finish by invoking "bridgeComplete" on "rawtherapee-batch-editor" with { token: "${job.token}", status: "done" or "failed", detail: "<files written to ${job.folder} in ${job.driveName}, any renames or errors>" }.`,
      ].join("\n");
      const spawned = await ctx.agent.spawnTask(message, { expectsAction: "bridgeComplete" });
      const detail = spawned.ok
        ? `Muse is carrying edited copies to "${job.driveName}"…`
        : `Could not start the bridge task: ${spawned.error}`;
      await db.update(schema.bridgeJobs).set({
        status: spawned.ok ? "pending" : "failed", detail, updatedAt: Date.now(),
      }).where(eq(schema.bridgeJobs.id, job.id));
      ctx.invalidateQueries();
      return { ok: spawned.ok, detail };
    },
  }),

  bridgePutListing: defineAction({
    description:
      "Bridge only: stores the Cloud Drive folder-tree listing Muse gathered for a browse job, so the file-manager browse dialog can render it. Requires the one-time job token.",
    request: z.object({
      token: z.string().min(1).max(200),
      entries: z.array(bridgeListingEntry).max(3000),
    }),
    response: z.object({ ok: z.boolean(), entries: z.number() }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "browse") throw new Error("This token is not a browse job.");
      // Normalize: strip leading/trailing slashes, drop duplicates,
      // folders before files within a parent, alphabetical.
      const seen = new Set<string>();
      // Thumbnail budget: valid image data URIs only, <=32 KB each,
      // <=80 thumbs, <=1.2 MB total — the listing stays light and a
      // bad/oversized thumb degrades to a type tile, never an error.
      let thumbCount = 0;
      let thumbChars = 0;
      const cleanThumb = (t: string): string => {
        if (!t || thumbCount >= 80 || t.length > 32_768) return "";
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(t)) return "";
        if (thumbChars + t.length > 1_200_000) return "";
        thumbCount++;
        thumbChars += t.length;
        return t;
      };
      const entries = args.entries
        .map((e) => ({
          ...e,
          path: e.path.replace(/^\/+|\/+$/g, ""),
          name: e.name.replace(/^\/+|\/+$/g, ""),
          thumb: e.kind === "file" ? cleanThumb(e.thumb) : "",
        }))
        .filter((e) => {
          if (!e.path || seen.has(e.path)) return false;
          seen.add(e.path);
          return true;
        })
        .sort((a, b) =>
          a.path.localeCompare(b.path) ||
          (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1));
      await ctx.db<typeof schema>().update(schema.bridgeJobs).set({
        listingJson: JSON.stringify(entries), updatedAt: Date.now(),
      }).where(eq(schema.bridgeJobs.id, job.id));
      ctx.invalidateQueries();
      return { ok: true, entries: entries.length };
    },
  }),

  bridgePutChunk: defineAction({
    description:
      "Bridge only: stages one base64 chunk of a photo or PP3 profile Muse is importing from Muse Cloud Drive. Requires the one-time job token.",
    request: z.object({
      token: z.string().min(1).max(200),
      fileName: z.string().min(1).max(255),
      mime: z.string().max(120).default(""),
      idx: z.number().int().min(0).max(400),
      total: z.number().int().min(1).max(400),
      data: z.string().max(1_600_000),
    }),
    response: ok,
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "import") throw new Error("This token is not an import job.");
      await ctx.db<typeof schema>().insert(schema.stagingChunks).values({
        ownerKind: "bridge-import", ownerId: job.id,
        fileName: args.fileName, mime: args.mime,
        idx: args.idx, total: args.total, data: args.data,
      });
      return { ok: true };
    },
  }),

  bridgeFinalizeImport: defineAction({
    description:
      "Bridge only: assembles staged import files into photos (with durable engine copies), PP3 profiles, and DCP/ICC reference files. Requires the one-time job token.",
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      photos: z.number(), profiles: z.number(), references: z.number(),
      duplicates: z.number(), skipped: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "import") throw new Error("This token is not an import job.");
      const db = ctx.db<typeof schema>();
      const rows = await chunkRows(ctx, "bridge-import", job.id);
      const byFile = new Map<string, typeof rows>();
      for (const row of rows) {
        const list = byFile.get(row.fileName) ?? [];
        list.push(row);
        byFile.set(row.fileName, list);
      }
      let photos = 0;
      let profiles = 0;
      let references = 0;
      let duplicates = 0;
      const skipped: string[] = [];
      for (const [fileName, fileRows] of byFile) {
        const total = fileRows[0]?.total ?? 0;
        if (fileRows.length !== total) {
          skipped.push(`${fileName} (incomplete: ${fileRows.length}/${total} chunks)`);
          continue;
        }
        const ext = extOf(fileName);
        if (ext === "pp3") {
          const pp3 = new TextDecoder().decode(assemble(fileRows));
          const profileName = fileName.replace(/\.pp3$/i, "");
          const existingProfile = (await db.select().from(schema.profiles))
            .find((pr) => pr.name.toLowerCase() === profileName.toLowerCase() &&
              pr.pp3 === pp3);
          if (existingProfile) {
            duplicates++;
            skipped.push(`${fileName} (already in editor, skipped — duplicate)`);
            continue;
          }
          await db.insert(schema.profiles).values({
            id: uid(), name: fileName.replace(/\.pp3$/i, ""), pp3,
            source: "bridge", parentId: null, version: 1, isOriginal: 1,
            createdAt: Date.now(),
          });
          profiles++;
        } else if (ext === "dcp" || ext === "icc" || ext === "icm") {
          const bytes = assemble(fileRows);
          const existingRef = (await db.select().from(schema.referenceFiles))
            .find((r) => r.name.toLowerCase() === fileName.toLowerCase() &&
              r.size === bytes.length);
          if (existingRef) {
            duplicates++;
            skipped.push(`${fileName} (already in editor, skipped — duplicate)`);
            continue;
          }
          const id = await storeReferenceBlob(ctx, fileName, bytes, uid());
          await moveChunksToEngine(
            ctx, "bridge-import", job.id, "engine-reference", id, fileName,
          );
          references++;
        } else if (SUPPORTED_EXT.has(ext)) {
          const bytes = assemble(fileRows);
          // Same name + size already in the editor (including a file
          // imported earlier in this same job): skip and report, so
          // importing twice by accident never creates a second copy.
          if (await findDuplicatePhoto(ctx, fileName, bytes.length)) {
            duplicates++;
            skipped.push(`${fileName} (already in editor, skipped — duplicate)`);
            continue;
          }
          const photoId = uid();
          const mime = mimeOf(fileName, fileRows[0]?.mime ?? "");
          const blobKey = `originals/${photoId}`;
          await ctx.blobs.put(blobKey, bytes, { contentType: mime });
          await db.insert(schema.photos).values({
            id: photoId, name: fileName, mime, size: bytes.length, blobKey,
            source: "cloud-drive", series: job.folder, approved: 1,
            tweakExposure: 0, tweakTemp: null, meanLuma: null,
            beforeBlobKey: null, afterBlobKey: null, afterRecipeHash: "",
            inputReady: 1, createdAt: Date.now(),
          });
          await moveChunksToEngine(
            ctx, "bridge-import", job.id, "engine-photo", photoId, fileName,
          );
          photos++;
        } else {
          skipped.push(`${fileName} (unsupported type)`);
        }
      }
      await clearChunks(ctx, "bridge-import", job.id);
      ctx.invalidateQueries();
      return { photos, profiles, references, duplicates, skipped };
    },
  }),

  bridgeListOutbox: defineAction({
    description:
      "Bridge only: lists edited copies staged for export to Muse Cloud Drive. Requires the one-time job token.",
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      folder: z.string(),
      driveName: z.string(),
      files: z.array(z.object({
        fileName: z.string(), mime: z.string(), total: z.number(),
      })),
    }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "export") throw new Error("This token is not an export job.");
      const rows = await chunkRows(ctx, "bridge-export", job.id);
      const byFile = new Map<string, { mime: string; total: number }>();
      for (const row of rows) {
        if (!byFile.has(row.fileName)) {
          byFile.set(row.fileName, { mime: row.mime, total: row.total });
        }
      }
      return {
        folder: job.folder,
        driveName: job.driveName,
        files: [...byFile.entries()].map(([fileName, v]) => ({
          fileName, mime: v.mime, total: v.total,
        })),
      };
    },
  }),

  bridgeGetChunk: defineAction({
    description:
      "Bridge only: returns one base64 chunk of a staged edited copy. Requires the one-time job token.",
    request: z.object({
      token: z.string().min(1).max(200),
      fileName: z.string().min(1).max(255),
      idx: z.number().int().min(0).max(400),
    }),
    response: z.object({ data: z.string(), total: z.number() }),
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      if (job.kind !== "export") throw new Error("This token is not an export job.");
      const rows = await chunkRows(ctx, "bridge-export", job.id, args.fileName);
      const row = rows.find((r) => r.idx === args.idx);
      if (!row) throw new Error(`Chunk ${args.idx} of ${args.fileName} not found.`);
      return { data: row.data, total: row.total };
    },
  }),

  bridgeComplete: defineAction({
    description:
      "Bridge only: marks a Cloud Drive bridge job done or failed with a detail note. Requires the one-time job token.",
    request: z.object({
      token: z.string().min(1).max(200),
      status: z.enum(["done", "failed"]),
      detail: z.string().max(1000).default(""),
    }),
    response: ok,
    async handler(ctx, args) {
      const job = await jobByToken(ctx, args.token);
      let status = args.status;
      let detail = args.detail;
      // An AI job cannot be "done" without a stored result photo.
      if (job.kind === "ai-edit" && status === "done" && !aiMetaOf(job)?.resultPhotoId) {
        status = "failed";
        detail =
          "AI edit reported done but no result photo was stored — " +
          "nothing was changed. Try Apply AI mode again.";
      }
      // A verified AI result always reports what changed, even if
      // the agent's detail omitted it, so the owner can check the
      // change with the compare slider.
      if (job.kind === "ai-edit" && status === "done") {
        const meta = aiMetaOf(job);
        if (meta?.changeSummary && !detail.includes(meta.changeSummary)) {
          detail = `${detail} Change: ${meta.changeSummary}`.trim();
        }
      }
      await ctx.db<typeof schema>().update(schema.bridgeJobs).set({
        status, detail, updatedAt: Date.now(),
      }).where(eq(schema.bridgeJobs.id, job.id));
      await clearChunks(ctx, "ai-result", job.id);
      if (status === "done") {
        await clearChunks(ctx, "bridge-export", job.id);
        await clearChunks(ctx, "bridge-import", job.id);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
