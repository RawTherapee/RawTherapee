// Muse Cloud Drive connection UI: the separate "Muse Cloud Drive"
// button's import/export dialog (file-manager browse with Import /
// Export tabs + typed-folder fallback), the setup-instructions
// (Markdown) dialog, and the File Browser panel. The Drive is a
// separate Space (any display name); the listing and transfers run
// through the owner's Muse via the bridge actions, because no Space
// can browse another Space directly.
//
// Add Photos is deliberately NOT here: it is a plain native file
// input, so one tap opens the iOS sheet (Photo Library / Take Photo /
// Choose Files) directly. Cloud Drive is the fourth source, set
// aside as its own button beside Add Photos — no in-app source menu
// in between (that menu made every import two taps, and its
// bottom-anchored sheet made the Cloud Drive row a dead tap on iOS).

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import {
  allHereSelected, applyRangeSelection, breadcrumbs, buildTree, childrenOf, coveredFiles,
  fileTypeLabel, fmtSize, indexTree, parentOf, searchNodes,
  selectionState, toggleSelectAllHere, toggleSelection,
  type ListingEntry, type SelectionState, type SortMode, type TreeNode,
} from "./driveListing";

export { fileTypeLabel, fmtSize };

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
export type CloudDriveCfg = State["cloudDrive"];
type BridgeJob = State["bridgeJobs"][number];

/** Per-file cap for saving exports to Muse Cloud Drive (transport limit). */
export const BRIDGE_EXPORT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A bridge job still marked pending/staging after this long is treated
 * as stuck: the dialog says so and lets the owner start again instead
 * of leaving Start permanently disabled.
 */
const STALE_JOB_MS = 30 * 60 * 1000;

// touch-manipulation: no double-tap-zoom delay swallowing the tap on
// iOS; select-none so a tap never starts a text selection instead.
const btn =
  "cursor-pointer touch-manipulation select-none rounded border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-sm text-[var(--text)] hover:bg-[#5a5a5a] active:bg-[#6a6a6a] disabled:opacity-50";
const btnPrimary =
  "cursor-pointer touch-manipulation select-none rounded border border-[#2f6db3] bg-[var(--accent)] px-2.5 py-1 text-sm font-semibold text-[var(--on-accent)] active:brightness-125 disabled:opacity-50";
const inputCls =
  "rounded border border-[var(--border)] bg-[var(--surface2)] px-2 py-1 text-sm text-[var(--text)]";
const dimCls = "text-xs text-[var(--dim)]";

/** One-line summary of a bridge job; full detail lives in History. */
export function shortJobSummary(j: BridgeJob): string {
  const d = j.detail ?? "";
  if (j.status === "pending" || j.status === "staging") {
    return j.kind === "export" ? "○ Saving to Drive…" : "○ Importing…";
  }
  if (j.status === "failed") {
    return j.kind === "export" ? "✕ Save failed" : "✕ Import failed";
  }
  if (j.kind === "export") {
    const m = d.match(/(?<![A-Za-z])(\d+)\s+(?:exports?|files?)/i);
    return m ? `✓ Saved ${m[1]} to Drive` : "✓ Saved to Drive";
  }
  const imp = d.match(/Imported\s+(\d+)\s+photos?/i);
  const prof = d.match(/(?<![A-Za-z])(\d+)\s+(?:PP3\s+)?profiles?/i);
  const dup = (d.match(/already in (?:the )?editor/gi) ?? []).length;
  const parts = [imp ? `✓ Imported ${imp[1]}` : "✓ Import done"];
  if (prof && Number(prof[1]) > 0) {
    parts.push(`${prof[1]} profile${prof[1] === "1" ? "" : "s"}`);
  }
  if (dup > 0) parts.push(`${dup} duplicate${dup === 1 ? "" : "s"} skipped`);
  return parts.join(" · ");
}

function JobHistory(props: { jobs: BridgeJob[] }) {
  return (
    <ul aria-label="Cloud Drive history" className="pb-1">
      {props.jobs.slice(0, 6).map((j) => (
        <li key={j.id} className="border-t border-[var(--border)] py-1 text-xs break-words text-[var(--dim)]">
          <span aria-hidden>
            {j.status === "done" ? "● " : j.status === "failed" ? "✕ " : "○ "}
          </span>
          {j.kind === "import" ? "←" : "→"} “{j.driveName}” / {j.folder}: {j.status}
          {j.detail ? ` — ${j.detail}` : ""}
        </li>
      ))}
    </ul>
  );
}

/**
 * Latest job as one tappable line; tapping expands the full History.
 * Fixed-height row so status changes never shift the layout.
 */
function LatestJobLine(props: { jobs: BridgeJob[]; label: string }) {
  const [open, setOpen] = useState(false);
  const latest = props.jobs[0];
  if (!latest) return null;
  return (
    <div className="min-w-0 flex-1">
      <button type="button"
        className="flex h-8 w-full touch-manipulation items-center gap-1 text-left text-xs text-[var(--dim)] select-none active:bg-[#5a5a5a]"
        aria-expanded={open}
        aria-label={`${props.label}: ${shortJobSummary(latest)}. ${open ? "Hide" : "Show"} history`}
        title={latest.detail || undefined}
        onClick={() => setOpen((v) => !v)}>
        <span role="status" className="min-w-0 flex-1 truncate">
          {shortJobSummary(latest)}
        </span>
        <span aria-hidden className="shrink-0">
          History {open ? "▾" : "▸"}
        </span>
      </button>
      {open && <JobHistory jobs={props.jobs} />}
    </div>
  );
}

export function BridgeJobLines(props: { jobs: BridgeJob[]; kind: "import" | "export" }) {
  const jobs = props.jobs.filter((j) => j.kind === props.kind);
  if (jobs.length === 0) return null;
  return (
    <div className="flex" aria-label={`Cloud Drive ${props.kind} status`}>
      <LatestJobLine jobs={jobs} label={`Cloud Drive ${props.kind} status`} />
    </div>
  );
}

/**
 * File Browser strip under the buttons: latest import/export as one
 * line (tap for History) plus a small setup-guide icon. The Add
 * photos / Muse Cloud Drive / Load profiles buttons above are the
 * whole entry surface — no explanatory text here.
 */
export function CloudDrivePanel(props: {
  cfg: CloudDriveCfg;
  jobs: BridgeJob[];
  onOpen: () => void;
  onHelp: () => void;
}) {
  const jobs = props.jobs.filter((j) => j.kind === "import" || j.kind === "export");
  return (
    <div className="flex items-start gap-1">
      {jobs.length > 0 ? (
        <LatestJobLine jobs={jobs} label="Cloud Drive status" />
      ) : (
        <span className="h-8 min-w-0 flex-1" aria-hidden />
      )}
      <button type="button"
        className="flex h-8 w-8 shrink-0 touch-manipulation items-center justify-center text-sm text-[var(--dim)] select-none active:bg-[#5a5a5a]"
        aria-label="Connect Muse Cloud Drive (setup guide)"
        title="Connect Muse Cloud Drive (setup guide)"
        onClick={props.onHelp}>
        ⓘ
      </button>
    </div>
  );
}

function DialogShell(props: {
  title: string;
  label: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
  /** Fixed height so the file list never jitters as status changes. */
  tall?: boolean;
  /** Children manage their own scrolling (file-manager layout). */
  flush?: boolean;
  /** Custom header row (iOS-picker top bar) replacing title + ✕. */
  header?: ReactNode;
}) {
  // Centered, not bottom-anchored: a bottom sheet sits under the
  // shell's tab bar / home indicator on iPhone, which is where the
  // old Add Photos menu's Cloud Drive row became a dead tap.
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3"
      role="dialog" aria-modal="true" aria-label={props.label}>
      <div className={`flex w-full max-w-2xl flex-col border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] ${props.tall ? "h-[88dvh]" : "max-h-[88dvh]"}`}>
        {props.header ?? (
          <div className="flex h-11 shrink-0 items-center border-b border-[var(--border)] bg-[var(--panel)] px-3">
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{props.title}</h2>
            <button type="button" className="h-11 w-11 shrink-0 px-2 active:bg-[#5a5a5a]"
              aria-label={`Close ${props.label}`}
              onClick={props.onClose}>✕</button>
          </div>
        )}
        <div className={props.flush
          ? "flex min-h-0 flex-1 flex-col overflow-hidden"
          : "stable-scroll min-h-0 flex-1 overflow-y-auto px-3 py-2"}>
          {props.children}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] px-3 py-2 pb-safe">
          {props.footer}
        </div>
      </div>
    </div>
  );
}

function activeJob(jobs: BridgeJob[], kind: "import" | "export" | "browse"): BridgeJob | undefined {
  return jobs.find(
    (j) => j.kind === kind && (j.status === "pending" || j.status === "staging"),
  );
}


// ---- File-manager browse ----------------------------------------------
// The listing is a snapshot Muse fetched from the Drive (bridge browse
// job); this presents it like iOS Files / Google Drive: Import and
// Export tabs, tap a folder to enter it, breadcrumb + Back, only the
// current folder's contents (subfolders first, then files), search
// across the listing, sort by name/date/size. Import selection is
// path-based and persists across navigation; a checked folder imports
// its importable contents recursively. Export saves into the folder
// currently open. Pure logic lives in driveListing.ts.

export type BridgeListing = State["bridgeListing"];

function FolderIcon(props: { size?: number }) {
  const size = props.size ?? 26;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden
      className="shrink-0 text-[#e0b34c]">
      <path fill="currentColor" d="M3 5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z" opacity="0.9" />
      <path fill="#000" opacity="0.18" d="M3 9h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9z" />
    </svg>
  );
}

function FileIcon(props: { importable: boolean }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden
      className={`shrink-0 ${props.importable ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}>
      <path fill="none" stroke="currentColor" strokeWidth="1.6"
        d="M6 3h8l4 4v14H6V3z" />
      <path fill="none" stroke="currentColor" strokeWidth="1.6" d="M14 3v4h4" />
    </svg>
  );
}

/** Large custom checkbox (native ones render as black squares here). */
function CheckBox(props: {
  state: SelectionState;
  disabled: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button type="button" role="checkbox"
      aria-checked={props.state === "all" ? true : props.state === "some" ? "mixed" : false}
      aria-label={props.label}
      disabled={props.disabled}
      className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center select-none disabled:opacity-30"
      onClick={(e) => { e.stopPropagation(); props.onToggle(); }}>
      <span aria-hidden
        className={`flex h-6 w-6 items-center justify-center rounded-[4px] border text-sm font-bold ${
          props.state === "none"
            ? "border-[var(--border2)] bg-[var(--surface)] text-transparent"
            : "border-[#2f6db3] bg-[var(--accent)] text-[var(--on-accent)]"
        }`}>
        {props.state === "some" ? "–" : "✓"}
      </span>
    </button>
  );
}

function fmtDate(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric", month: "short", day: "numeric",
  });
}

function DriveRows(props: {
  nodes: TreeNode[];
  mode: "import" | "export";
  selected: Set<string>;
  /** name|size keys already in the editor (duplicate guard). */
  existingKeys: Set<string>;
  searching: boolean;
  emptyText: string;
  onEnter: (path: string) => void;
  onToggle: (node: TreeNode) => void;
}) {
  if (props.nodes.length === 0) {
    return (
      <p role="status" className="px-3 py-4 text-sm text-[var(--dim)]">
        {props.emptyText}
      </p>
    );
  }
  return (
    <div role="list" aria-label="Muse Cloud Drive files">
      {props.nodes.map((node) => {
        const parent = parentOf(node.path);
        const where = props.searching
          ? (parent ? `in ${parent}` : "in Drive root")
          : "";
        if (node.kind === "folder") {
          const items = node.children.length;
          const sub = [
            `${items} item${items === 1 ? "" : "s"}`,
            items === 0
              ? "empty"
              : `${node.importableFiles} importable`,
            fmtDate(node.modifiedAt),
            where,
          ].filter(Boolean).join(" · ");
          return (
            <div key={node.path} role="listitem"
              className="flex h-14 shrink-0 items-center border-b border-[var(--border)] pr-1">
              {props.mode === "import" ? (
                <CheckBox
                  state={selectionState(node, props.selected)}
                  disabled={node.importableFiles === 0}
                  label={`Select folder ${node.path} (imports its importable contents, recursively)`}
                  onToggle={() => props.onToggle(node)} />
              ) : (
                <span className="w-2 shrink-0" aria-hidden />
              )}
              <button type="button"
                className="flex h-14 min-w-0 flex-1 touch-manipulation items-center gap-2 text-left select-none active:bg-[#5a5a5a]"
                aria-label={`Open folder ${node.path}`}
                onClick={() => props.onEnter(node.path)}>
                <FolderIcon />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{node.name}</span>
                  <span className="block truncate text-xs text-[var(--dim)]">{sub}</span>
                </span>
                <span aria-hidden className="shrink-0 px-1 text-base text-[var(--dim)]">›</span>
              </button>
            </div>
          );
        }
        const t = fileTypeLabel(node.name);
        const alreadyInEditor = t.importable &&
          props.existingKeys.has(`${node.name.toLowerCase()}|${node.size}`);
        const sub = [
          t.label,
          fmtSize(node.size),
          fmtDate(node.modifiedAt),
          alreadyInEditor ? "Already in editor — will be skipped" : "",
          t.importable ? "" : t.reason,
          where,
        ].filter(Boolean).join(" · ");
        const rowInner = (
          <>
            <FileIcon importable={t.importable} />
            <span className="min-w-0 flex-1">
              <span className={`block truncate text-sm ${t.importable && props.mode === "import" ? "" : "text-[var(--dim)]"}`}>
                {node.name}
              </span>
              <span className="block truncate text-xs text-[var(--dim)]">{sub}</span>
            </span>
          </>
        );
        return (
          <div key={node.path} role="listitem"
            className="flex h-14 shrink-0 items-center border-b border-[var(--border)] pr-2">
            {props.mode === "import" ? (
              <>
                <CheckBox
                  state={selectionState(node, props.selected)}
                  disabled={!t.importable}
                  label={t.importable
                    ? `Select file ${node.path}`
                    : `File ${node.path} cannot be imported (${t.reason})`}
                  onToggle={() => props.onToggle(node)} />
                <button type="button" disabled={!t.importable}
                  className="flex h-14 min-w-0 flex-1 touch-manipulation items-center gap-2 text-left select-none active:bg-[#5a5a5a] disabled:cursor-default"
                  aria-label={t.importable
                    ? `Toggle file ${node.path} for import`
                    : `File ${node.path} cannot be imported (${t.reason})`}
                  onClick={() => props.onToggle(node)}>
                  {rowInner}
                </button>
              </>
            ) : (
              <div className="flex h-14 min-w-0 flex-1 items-center gap-2 pl-2">
                {rowInner}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}


/** iOS-picker check badge: blue circle, white tick, top-right. */
function CheckBadge(props: { state: SelectionState }) {
  if (props.state === "none") {
    return (
      <span aria-hidden
        className="absolute top-1 right-1 z-10 flex h-6 w-6 items-center justify-center rounded-full border-2 border-white/80 bg-black/25 text-xs font-bold text-transparent">
        ✓
      </span>
    );
  }
  return (
    <span aria-hidden
      className="absolute top-1 right-1 z-10 flex h-6 w-6 items-center justify-center rounded-full border-2 border-white bg-[#0a84ff] text-xs font-bold text-white shadow">
      {props.state === "some" ? "–" : "✓"}
    </span>
  );
}

/**
 * iOS Photos-picker grid: 3 columns on iPhone, square tiles, tap a
 * file tile anywhere to toggle (blue outline + check badge + slight
 * dim when selected), tap a folder tile to enter it (its check
 * circle selects the whole folder). Drag/swipe across file tiles
 * selects a range (handlers live in the dialog). Tiles without a
 * thumbnail show a large type label; non-importable tiles are
 * greyed and tapping one explains why.
 */
function DriveGrid(props: {
  nodes: TreeNode[];
  mode: "import" | "export";
  selected: Set<string>;
  existingKeys: Set<string>;
  searching: boolean;
  emptyText: string;
  onEnter: (path: string) => void;
  onToggle: (node: TreeNode) => void;
  onExplain: (node: TreeNode, reason: string) => void;
  onTilePointerDown: (idx: number, node: TreeNode) => void;
  suppressClick: () => boolean;
}) {
  if (props.nodes.length === 0) {
    return (
      <p role="status" className="px-3 py-4 text-sm text-[var(--dim)]">
        {props.emptyText}
      </p>
    );
  }
  return (
    <div role="list" aria-label="Muse Cloud Drive files"
      className="grid grid-cols-3 gap-[3px] p-[3px] sm:grid-cols-4">
      {props.nodes.map((node, idx) => {
        const parent = parentOf(node.path);
        const where = props.searching
          ? (parent ? `in ${parent}` : "in Drive root")
          : "";
        if (node.kind === "folder") {
          const state = selectionState(node, props.selected);
          return (
            <div key={node.path} role="listitem" data-tile-index={idx}
              className="relative aspect-square overflow-hidden bg-[var(--panel)]">
              <button type="button"
                className="absolute inset-0 flex touch-manipulation flex-col items-center justify-center gap-1 px-1 select-none active:bg-[#5a5a5a]"
                aria-label={`Open folder ${node.path}`}
                onClick={() => { if (!props.suppressClick()) props.onEnter(node.path); }}>
                <FolderIcon size={44} />
                <span className="w-full truncate text-center text-xs font-semibold">
                  {node.name}
                </span>
                <span className="w-full truncate text-center text-[10px] text-[var(--dim)]">
                  {node.children.length} item{node.children.length === 1 ? "" : "s"}
                  {node.importableFiles > 0 ? ` · ${node.importableFiles} importable` : ""}
                  {where ? ` · ${where}` : ""}
                </span>
              </button>
              {props.mode === "import" && node.importableFiles > 0 && (
                <button type="button" role="checkbox"
                  aria-checked={state === "all" ? true : state === "some" ? "mixed" : false}
                  aria-label={`Select folder ${node.path} (imports its importable contents, recursively)`}
                  className="absolute top-0 right-0 z-20 h-11 w-11 touch-manipulation select-none"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!props.suppressClick()) props.onToggle(node);
                  }}>
                  <CheckBadge state={state} />
                </button>
              )}
              {state !== "none" && (
                <span aria-hidden
                  className="pointer-events-none absolute inset-0 z-[5] shadow-[inset_0_0_0_3px_#0a84ff]" />
              )}
            </div>
          );
        }
        const t = fileTypeLabel(node.name);
        const ext = (node.name.split(".").pop() ?? "").toUpperCase();
        const already = t.importable &&
          props.existingKeys.has(`${node.name.toLowerCase()}|${node.size}`);
        const state = selectionState(node, props.selected);
        const picked = state === "all";
        const selectable = props.mode === "import" && t.importable;
        return (
          <button key={node.path} type="button" role="listitem"
            data-tile-index={idx}
            aria-pressed={selectable ? picked : undefined}
            aria-label={props.mode === "export"
              ? `File ${node.path}`
              : t.importable
                ? `${picked ? "Deselect" : "Select"} file ${node.path} for import`
                : `File ${node.path} cannot be imported (${t.reason})`}
            className={`relative aspect-square touch-manipulation overflow-hidden bg-[#222] text-left select-none ${
              t.importable ? "" : "opacity-50 grayscale"
            }`}
            onPointerDown={() => { if (selectable) props.onTilePointerDown(idx, node); }}
            onClick={() => {
              if (props.suppressClick()) return;
              if (props.mode === "export") return;
              if (t.importable) props.onToggle(node);
              else props.onExplain(node, t.reason);
            }}>
            {node.thumb ? (
              <img src={node.thumb} alt="" draggable={false}
                className={`absolute inset-0 h-full w-full object-cover ${picked ? "brightness-[.65]" : ""}`} />
            ) : (
              <span className={`absolute inset-0 flex flex-col items-center justify-center gap-0.5 px-1 ${picked ? "brightness-[.75]" : ""}`}>
                <span className={`text-xl font-bold tracking-wide ${t.importable ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}>
                  {ext || "FILE"}
                </span>
                <span className="text-[10px] text-[var(--dim)]">{t.label}</span>
              </span>
            )}
            {already && (
              <span className="absolute top-1 left-1 z-10 rounded bg-black/65 px-1 py-px text-[10px] font-semibold text-[#ffd479]">
                In editor
              </span>
            )}
            {props.mode === "import" && t.importable && <CheckBadge state={state} />}
            {picked && (
              <span aria-hidden
                className="pointer-events-none absolute inset-0 z-[5] shadow-[inset_0_0_0_3px_#0a84ff]" />
            )}
            <span className="absolute inset-x-0 bottom-0 z-[6] bg-black/60 px-1 py-0.5">
              <span className="block truncate text-[11px] leading-tight text-white">
                {node.name}
              </span>
              <span className="block truncate text-[10px] leading-tight text-[#cfcfcf]">
                {[t.label, fmtSize(node.size), where].filter(Boolean).join(" · ")}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The fourth source, set aside: browse the user's Muse Cloud Drive
 * like a file manager — Import tab to pick files/folders, Export tab
 * to choose the destination folder. Status and errors are shown
 * inside the dialog (the app-level banner sits behind the modal, so
 * a failed start used to look like nothing happened).
 */
export function CloudDriveDialog(props: {
  cfg: CloudDriveCfg;
  jobs: BridgeJob[];
  listing: BridgeListing;
  exports: Array<{ id: string; name: string; size: number }>;
  /** Photos already in the editor, for duplicate badges. */
  existingFiles: Array<{ name: string; size: number }>;
  onClose: () => void;
  onHelp: () => void;
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
  /** Stages all exports and asks Muse to carry them into the Drive. */
  onSaveAllExports: (
    driveName: string,
    folder: string,
    onProgress: (s: string) => void,
  ) => Promise<string>;
}) {
  const [tab, setTab] = useState<"import" | "export">("import");
  const [driveName, setDriveName] = useState(props.cfg.driveName);
  const [importFolder, setImportFolder] = useState(props.cfg.importFolder);
  const [exportFolder, setExportFolder] = useState(props.cfg.exportFolder);
  const [importStatus, setImportStatus] = useState("");
  const [importError, setImportError] = useState("");
  const [exportStatus, setExportStatus] = useState("");
  const [exportError, setExportError] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  // Set synchronously in the tap handler, before any await, so the
  // button and status line react in the same frame as the tap —
  // a tap must never look like a silent no-op.
  const [starting, setStarting] = useState(false);
  const [startedJobId, setStartedJobId] = useState("");

  const start = useMutation({
    mutationFn: (args: { driveName: string; folder: string }) =>
      api.startBridgeImport(args),
  });
  const browse = useMutation({
    mutationFn: (args: { driveName: string }) => api.startBridgeBrowse(args),
  });
  const importSelected = useMutation({
    mutationFn: (args: { driveName: string; paths: string[] }) =>
      api.startBridgeImportSelected(args),
  });

  // File-manager state. The listing snapshot lives in server state
  // (props.listing, polled); navigation/selection are local.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [importPath, setImportPath] = useState("");
  const [exportPath, setExportPath] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortMode>("name");
  // iOS-picker presentation: grid by default, list retained; search
  // expands from the bottom pill instead of taking a permanent row.
  const [view, setView] = useState<"grid" | "list">("grid");
  const [searchOpen, setSearchOpen] = useState(false);
  // Drag-range selection (pointer events): base selection captured at
  // drag start so dragging back shrinks the range; the click that
  // follows a moved drag is suppressed so it can't toggle one tile.
  const dragRef = useRef<{
    startIdx: number; want: boolean; base: Set<string>; moved: boolean;
  } | null>(null);
  const suppressClickUntil = useRef(0);
  const [browseStatus, setBrowseStatus] = useState("");
  const [browseError, setBrowseError] = useState("");
  const [browseStarting, setBrowseStarting] = useState(false);
  const [browseJobId, setBrowseJobId] = useState("");
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolder, setNewFolder] = useState("");
  const listingJobSeen = useRef("");
  const autoBrowseTried = useRef(false);
  const exportTouched = useRef(false);

  const browseJob = activeJob(props.jobs, "browse");
  const browseStale = browseJob !== undefined &&
    Date.now() - browseJob.createdAt > STALE_JOB_MS;
  const browseRunning = browseJob !== undefined && !browseStale;
  const startedBrowseJob = browseJobId
    ? props.jobs.find((j) => j.id === browseJobId)
    : undefined;
  const listing = props.listing;
  const listingForDrive = listing !== null &&
    listing.driveName === driveName.trim();

  const entries = useMemo<ListingEntry[]>(() => {
    const base = listing?.entries ?? [];
    const have = new Set(base.map((e) => e.path));
    const extra = extraFolders
      .filter((p) => !have.has(p))
      .map((p) => ({
        path: p,
        name: p.split("/").pop() ?? p,
        kind: "folder" as const,
        size: 0,
        mime: "",
        modifiedAt: 0,
      }));
    return [...base, ...extra];
  }, [listing, extraFolders]);
  const roots = useMemo(() => buildTree(entries), [entries]);
  const byPath = useMemo(() => indexTree(roots), [roots]);
  const covered = coveredFiles(roots, selected);
  const existingKeys = useMemo(
    () => new Set(props.existingFiles.map(
      (f) => `${f.name.toLowerCase()}|${f.size}`)),
    [props.existingFiles],
  );
  const currentPath = tab === "import" ? importPath : exportPath;
  const searching = query.trim() !== "";
  const visibleNodes = searching
    ? searchNodes(byPath, query, sort)
    : childrenOf(roots, byPath, currentPath, sort);
  const hereAllSelected = allHereSelected(roots, byPath, selected, importPath);
  const hereImportable = importPath === ""
    ? roots.reduce((s, n) => s + n.importableFiles, 0)
    : (byPath.get(importPath)?.importableFiles ?? 0);

  // A fresh listing: prune picks/places that no longer exist, keep
  // the rest (selection and navigation survive a Refresh). First
  // listing also opens the Export tab at the saved destination when
  // that folder exists in the Drive.
  useEffect(() => {
    if (!listing || listing.jobId === listingJobSeen.current) return;
    const first = listingJobSeen.current === "";
    listingJobSeen.current = listing.jobId;
    const paths = new Set(listing.entries.map((e) => e.path));
    setSelected((prev) => new Set([...prev].filter((p) => paths.has(p))));
    setImportPath((prev) => (prev === "" || paths.has(prev) ? prev : ""));
    if (first && !exportTouched.current) {
      const saved = props.cfg.exportFolder.replace(/^\/+|\/+$/g, "");
      if (saved && paths.has(saved)) setExportPath(saved);
    } else {
      setExportPath((prev) =>
        prev === "" || paths.has(prev) || extraFolders.includes(prev)
          ? prev : "");
    }
    if (listing.jobId === browseJobId) {
      setBrowseError("");
      setBrowseStatus("");
    }
    // extraFolders/props.cfg read once per new listing on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing, browseJobId]);

  async function handleBrowse() {
    if (browseStarting) return;
    const drive = driveName.trim();
    if (!drive) {
      setBrowseStatus("");
      setBrowseError("Enter the Drive name in Advanced.");
      return;
    }
    if (browseRunning && browseJob) {
      setBrowseError("");
      setBrowseStatus(`Already listing “${browseJob.driveName}”…`);
      return;
    }
    setBrowseStarting(true);
    setBrowseError("");
    setBrowseStatus(`Asking Muse to list “${drive}”…`);
    try {
      const r = await browse.mutateAsync({ driveName: drive });
      setBrowseJobId(r.jobId);
      if (r.ok) {
        setBrowseStatus(r.detail);
      } else {
        setBrowseStatus("");
        setBrowseError(r.detail);
        props.onError(new Error(r.detail));
      }
    } catch (e) {
      setBrowseStatus("");
      setBrowseError(e instanceof Error ? e.message : String(e));
      props.onError(e);
    } finally {
      setBrowseStarting(false);
      void props.invalidate();
    }
  }

  // Opening the dialog is hitting import: if there is no fresh
  // listing for this Drive, fetch one right away so the file list
  // is what the owner sees, not a blind folder-name field.
  useEffect(() => {
    if (autoBrowseTried.current) return;
    autoBrowseTried.current = true;
    const fresh = listing !== null && listingForDrive &&
      Date.now() - listing.fetchedAt < 15 * 60 * 1000;
    if (!fresh && !browseRunning) void handleBrowse();
    // Once per dialog mount; handleBrowse reads current fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function enterFolder(path: string) {
    setQuery("");
    if (tab === "import") {
      setImportPath(path);
    } else {
      exportTouched.current = true;
      setExportPath(path);
      setExportFolder(path === "" ? "/" : path);
    }
  }

  function goBack() {
    enterFolder(parentOf(currentPath));
  }

  function handleSelectAll() {
    if (searching) {
      const files = visibleNodes.filter(
        (n) => n.kind === "file" && n.importableFiles > 0);
      const folders = visibleNodes.filter(
        (n) => n.kind === "folder" && n.importableFiles > 0);
      const targets = [...folders, ...files];
      const all = targets.length > 0 && targets.every(
        (t) => selectionState(t, selected) === "all");
      let next = selected;
      for (const t of targets) {
        const state = selectionState(t, next);
        if (all ? state === "all" : state !== "all") {
          next = toggleSelection(roots, byPath, next, t);
        }
      }
      setSelected(next);
      return;
    }
    setSelected(toggleSelectAllHere(roots, byPath, selected, importPath));
  }

  const importJob = activeJob(props.jobs, "import");
  const importStale = importJob !== undefined &&
    Date.now() - importJob.createdAt > STALE_JOB_MS;
  const importRunning = importJob !== undefined && !importStale;
  const startedJob = startedJobId
    ? props.jobs.find((j) => j.id === startedJobId)
    : undefined;

  // After a successful import the checks clear, so an accidental
  // second tap cannot re-import the same selection (the server also
  // skips duplicates by name + size and reports them).
  const clearedForJobRef = useRef("");
  useEffect(() => {
    if (startedJob?.status === "done" && clearedForJobRef.current !== startedJob.id) {
      clearedForJobRef.current = startedJob.id;
      setSelected(new Set());
    }
  }, [startedJob]);

  async function handleImportSelected() {
    if (starting) return;
    const drive = driveName.trim();
    const paths = [...selected];
    if (!drive) {
      setImportStatus("");
      setImportError("Enter the Drive name in Advanced.");
      return;
    }
    if (paths.length === 0) {
      setImportStatus("");
      setImportError("Nothing selected yet.");
      return;
    }
    if (importRunning && importJob) {
      setStartedJobId("");
      setImportError("");
      setImportStatus(
        "Import already running…",
      );
      return;
    }
    setStarting(true);
    setStartedJobId("");
    setImportError("");
    setImportStatus(`Starting import of ${covered} file(s) from “${drive}”…`);
    try {
      const r = await importSelected.mutateAsync({ driveName: drive, paths });
      setStartedJobId(r.jobId);
      if (r.ok) {
        setImportStatus("Importing…");
        props.onNotice("Importing…");
      } else {
        setImportStatus("");
        setImportError(r.detail);
        props.onError(new Error(r.detail));
      }
    } catch (e) {
      setImportStatus("");
      setImportError(e instanceof Error ? e.message : String(e));
      props.onError(e);
    } finally {
      setStarting(false);
      void props.invalidate();
    }
  }

  async function handleStartImport() {
    if (starting) return;
    const drive = driveName.trim();
    const folder = importFolder.trim();
    if (!drive || !folder) {
      setStartedJobId("");
      setImportStatus("");
      setImportError(
        "Enter Drive name and folder in Advanced.",
      );
      return;
    }
    if (importRunning && importJob) {
      setStartedJobId("");
      setImportError("");
      setImportStatus(
        "Import already running…",
      );
      return;
    }
    setStarting(true);
    setStartedJobId("");
    setImportError("");
    setImportStatus(`Starting import from “${drive}” / ${folder}…`);
    const watchdog = window.setTimeout(() => {
      setImportStatus(
        "Still starting… Muse may be busy. If this does not change, close the dialog and check the File Browser status, then try again.",
      );
    }, 20_000);
    try {
      const r = await start.mutateAsync({ driveName: drive, folder });
      setStartedJobId(r.jobId);
      if (r.ok) {
        setImportError("");
        setImportStatus("Importing…");
        props.onNotice("Importing…");
      } else {
        setImportStatus("");
        setImportError(r.detail);
        props.onError(new Error(r.detail));
      }
    } catch (e) {
      setImportStatus("");
      setImportError(e instanceof Error ? e.message : String(e));
      props.onError(e);
    } finally {
      window.clearTimeout(watchdog);
      setStarting(false);
      void props.invalidate();
    }
  }

  const exportJob = activeJob(props.jobs, "export");
  const exportStale = exportJob !== undefined &&
    Date.now() - exportJob.createdAt > STALE_JOB_MS;
  const exportRunning = exportJob !== undefined && !exportStale;
  const oversized = props.exports.filter((e) => e.size > BRIDGE_EXPORT_MAX_BYTES);
  const destLabel = exportFolder.trim() === "/" || exportFolder.trim() === ""
    ? "Drive root"
    : exportFolder.trim();
  const destIsCurrent = (exportPath === "" && destLabel === "Drive root") ||
    exportFolder.trim() === exportPath;
  const exportDisabledReason = !driveName.trim() || !exportFolder.trim()
    ? "Enter Drive name and folder (Advanced)."
    : props.exports.length === 0
      ? "No exports yet — queue exports in the Queue tab first."
      : oversized.length > 0
        ? `Too large for the Drive bridge (4 MB per file): ${oversized.map((e) => e.name).join(", ")}. Re-export as JPEG, or use ZIP download for TIFF masters.`
        : exportRunning
          ? "Save already running…"
          : "";

  async function saveExports() {
    setExportBusy(true);
    setExportError("");
    setExportStatus(`Staging ${props.exports.length} export(s) for Muse…`);
    try {
      const detail = await props.onSaveAllExports(
        driveName.trim(), exportFolder.trim(), setExportStatus,
      );
      setExportStatus(detail);
      props.onNotice(detail);
    } catch (e) {
      setExportStatus("");
      setExportError(e instanceof Error ? e.message : String(e));
      props.onError(e);
    } finally {
      setExportBusy(false);
      void props.invalidate();
    }
  }

  function createFolder() {
    const name = newFolder.trim().replace(/^\/+|\/+$/g, "");
    if (!name || name.includes("/")) {
      setExportError("Enter a folder name without slashes.");
      return;
    }
    const path = exportPath ? `${exportPath}/${name}` : name;
    setExportError("");
    setExtraFolders((prev) => (prev.includes(path) ? prev : [...prev, path]));
    setNewFolder("");
    setNewFolderOpen(false);
    exportTouched.current = true;
    setExportPath(path);
    setExportFolder(path);
    setExportStatus(`“${path}” will be created in the Drive on save.`);
  }

  function tilePointerDown(idx: number, node: TreeNode) {
    dragRef.current = {
      startIdx: idx,
      want: selectionState(node, selected) !== "all",
      base: new Set(selected),
      moved: false,
    };
  }
  function gridPointerMove(e: ReactPointerEvent) {
    const drag = dragRef.current;
    if (!drag) return;
    const el = document.elementFromPoint(e.clientX, e.clientY)
      ?.closest("[data-tile-index]");
    if (!el) return;
    const idx = Number(el.getAttribute("data-tile-index"));
    if (!Number.isInteger(idx)) return;
    if (idx === drag.startIdx && !drag.moved) return;
    drag.moved = true;
    setSelected(applyRangeSelection(
      roots, byPath, drag.base, visibleNodes, drag.startIdx, idx, drag.want));
  }
  function gridPointerEnd() {
    if (dragRef.current?.moved) {
      suppressClickUntil.current = Date.now() + 350;
    }
    dragRef.current = null;
  }

  const statusLine = (text: string, kind: "info" | "error" | "done") => (
    <p role={kind === "error" ? "alert" : "status"}
      className={kind === "error"
        ? "line-clamp-2 border border-[#8a4d4d] bg-[#5a3535] px-2 py-1 text-xs text-[#f3c1c1]"
        : kind === "done"
          ? "line-clamp-2 border border-[#4d6b35] bg-[#33402a] px-2 py-1 text-xs text-[#cfe3b8]"
          : "line-clamp-2 border border-[var(--border2)] bg-[var(--surface2)] px-2 py-1 text-xs"}>
      {text}
    </p>
  );

  const snapshotLine = browseError
    ? `Browse failed: ${browseError}`
    : startedBrowseJob?.status === "failed"
      ? `Browse failed: ${startedBrowseJob.detail || "Muse could not list the Drive."}`
      : browseRunning || browseStarting
        ? `Muse is listing “${driveName.trim()}”…`
        : browseStatus
          ? browseStatus
          : listing
            ? `${listing.entries.filter((e) => e.kind === "folder").length} folders · ${listing.entries.filter((e) => e.kind === "file").length} files · snapshot ${new Date(listing.fetchedAt).toLocaleTimeString()}${listingForDrive ? "" : ` · for “${listing.driveName}” — tap Refresh`}`
            : "Tap Refresh to list the Drive.";

  const tabStatus = tab === "import"
    ? startedJob && (startedJob.status === "done" || startedJob.status === "failed")
      ? statusLine(
        shortJobSummary(startedJob),
        startedJob.status === "done" ? "done" : "error")
      : importError
        ? statusLine(importError, "error")
        : importStatus
          ? statusLine(importStatus, "info")
          : importRunning && importJob
            ? statusLine(`Import running from “${importJob.driveName}” / ${importJob.folder}…`, "info")
            : importStale && importJob
              ? statusLine(`A previous import looks stuck (since ${new Date(importJob.createdAt).toLocaleString()}) — importing again starts a new job.`, "info")
              : null
    : exportError
      ? statusLine(exportError, "error")
      : exportStatus
        ? statusLine(exportStatus, "done")
        : exportDisabledReason
          ? statusLine(exportDisabledReason, "info")
          : null;

  const crumbs = breadcrumbs(currentPath);

  const confirmDisabled = tab === "import"
    ? starting || importRunning || covered === 0
    : exportBusy || exportDisabledReason !== "";
  const confirmLabel = tab === "import"
    ? `Import ${covered} selected file${covered === 1 ? "" : "s"}`
    : `Save ${props.exports.length} export${props.exports.length === 1 ? "" : "s"} here`;

  return (
    <DialogShell
      title={`Muse Cloud Drive — “${driveName.trim() || "Muse Cloud Drive"}”`}
      label="Muse Cloud Drive import and export"
      tall
      flush
      onClose={props.onClose}
      header={(
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--panel)] px-2">
          <h2 className="sr-only">
            Muse Cloud Drive — “{driveName.trim() || "Muse Cloud Drive"}”
          </h2>
          <button type="button"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full bg-[var(--surface)] text-lg select-none active:bg-[#5a5a5a]"
            aria-label="Close Muse Cloud Drive import and export"
            onClick={props.onClose}>✕</button>
          <div role="tablist" aria-label="Import or export"
            className="mx-auto flex min-w-0 flex-1 max-w-xs rounded-full bg-[var(--surface2)] p-1">
            {(["import", "export"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t}
                className={`h-9 min-w-0 flex-1 touch-manipulation truncate rounded-full px-2 text-sm font-semibold select-none ${
                  tab === t
                    ? "bg-[var(--surface)] text-[var(--text)] shadow"
                    : "text-[var(--dim)] active:bg-[#5a5a5a]"
                }`}
                onClick={() => { setTab(t); setQuery(""); }}>
                {t === "import"
                  ? `Import${covered > 0 ? ` (${covered})` : ""}`
                  : `Export (${props.exports.length})`}
              </button>
            ))}
          </div>
          <button type="button"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full bg-[#0a84ff] text-lg font-bold text-white select-none active:brightness-125 disabled:bg-[var(--surface)] disabled:text-[var(--dim)]"
            disabled={confirmDisabled}
            aria-label={confirmLabel}
            aria-describedby="cloud-drive-status"
            onClick={() => {
              if (tab === "import") void handleImportSelected();
              else void saveExports();
            }}>✓</button>
        </div>
      )}
      footer={(
        <div className="flex w-full items-center gap-2">
          <button type="button"
            className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full border border-[var(--border2)] bg-[var(--panel)] text-base select-none active:bg-[#5a5a5a]"
            aria-label={searchOpen ? "Hide search" : "Search Drive"}
            aria-expanded={searchOpen}
            onClick={() => {
              setSearchOpen((v) => !v);
              if (searchOpen) setQuery("");
            }}>🔍</button>
          {tab === "import" && (
            <button type="button"
              className="h-11 shrink-0 touch-manipulation px-1 text-xs font-semibold text-[var(--accent)] select-none disabled:opacity-40"
              disabled={!searching && hereImportable === 0}
              aria-label={searching
                ? "Select all search results"
                : `Select all importable files in ${importPath || "Drive root"}`}
              onClick={handleSelectAll}>
              {hereAllSelected && !searching ? "Deselect all" : "Select all here"}
            </button>
          )}
          <button type="button"
            className="h-12 min-w-0 flex-1 touch-manipulation truncate rounded-full bg-[var(--panel)] px-4 text-base font-semibold text-[var(--text)] shadow select-none active:bg-[#5a5a5a] disabled:opacity-60"
            disabled={confirmDisabled}
            aria-label={confirmLabel}
            aria-describedby="cloud-drive-status"
            onClick={() => {
              if (tab === "import") void handleImportSelected();
              else void saveExports();
            }}>
            {tab === "import"
              ? starting
                ? "Starting…"
                : importRunning
                  ? "Import running…"
                  : covered > 0
                    ? `${covered} selected · Import`
                    : "Select photos"
              : exportBusy || exportRunning
                ? "Saving…"
                : destIsCurrent
                  ? `Save ${props.exports.length} export${props.exports.length === 1 ? "" : "s"} here`
                  : `Save ${props.exports.length} export${props.exports.length === 1 ? "" : "s"} to “${destLabel}”`}
          </button>
          {tab === "import" && selected.size > 0 && (
            <button type="button"
              className="h-11 shrink-0 touch-manipulation px-1 text-xs font-semibold text-[var(--accent)] select-none"
              onClick={() => setSelected(new Set())}>
              Clear
            </button>
          )}
        </div>
      )}
    >
      {(browseError || browseRunning || browseStarting || !listing || !listingForDrive) && (
      <div className="flex h-9 shrink-0 items-center gap-2 px-3">
        <p role="status" className="min-w-0 flex-1 truncate text-xs text-[var(--dim)]">
          {snapshotLine}
        </p>
        <button type="button" className={`${btn} h-8 shrink-0 px-2 text-xs`}
          disabled={browseStarting}
          onClick={() => void handleBrowse()}>
          {browseStarting || browseRunning ? "Listing…" : "↻ Refresh"}
        </button>
      </div>
      )}

      <nav aria-label="Current folder"
        className="flex h-11 shrink-0 items-center gap-1 border-y border-[var(--border)] bg-[var(--surface2)] px-1">
        <button type="button"
          className="h-11 w-11 shrink-0 touch-manipulation text-base select-none active:bg-[#5a5a5a] disabled:opacity-30"
          disabled={currentPath === "" && !searching}
          aria-label="Back to parent folder"
          onClick={() => { if (searching) setQuery(""); else goBack(); }}>
          ‹
        </button>
        <div className="flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap">
          {searching ? (
            <span className="truncate text-sm">
              Search results for “{query.trim()}”
            </span>
          ) : crumbs.map((crumb, i) => (
            <span key={crumb.path || "(root)"} className="flex shrink-0 items-center">
              {i > 0 && <span aria-hidden className="px-0.5 text-[var(--dim)]">/</span>}
              <button type="button"
                className={`h-11 touch-manipulation px-1 text-sm select-none active:bg-[#5a5a5a] ${
                  i === crumbs.length - 1 ? "font-semibold" : "text-[var(--accent)] underline"
                }`}
                aria-label={`Go to ${crumb.path === "" ? "Drive root" : `folder ${crumb.path}`}`}
                aria-current={i === crumbs.length - 1 ? "page" : undefined}
                onClick={() => enterFolder(crumb.path)}>
                {crumb.name}
              </button>
            </span>
          ))}
        </div>
        {tab === "export" && (
          <button type="button" className={`${btn} h-9 shrink-0 px-2 text-xs`}
            aria-expanded={newFolderOpen}
            onClick={() => setNewFolderOpen((v) => !v)}>
            New folder
          </button>
        )}
        <select className={`${inputCls} h-9 shrink-0 px-1 text-xs`}
          value={sort}
          aria-label="Sort files by"
          onChange={(e) => setSort(e.target.value as SortMode)}>
          <option value="name">Name</option>
          <option value="date">Date</option>
          <option value="size">Size</option>
        </select>
        <button type="button"
          className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center text-base select-none active:bg-[#5a5a5a]"
          aria-label={view === "grid" ? "Switch to list view" : "Switch to grid view"}
          aria-pressed={view === "list"}
          onClick={() => setView(view === "grid" ? "list" : "grid")}>
          {view === "grid" ? "☰" : "▦"}
        </button>
        <button type="button"
          className="flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center text-base select-none active:bg-[#5a5a5a] disabled:opacity-40"
          disabled={browseStarting || browseRunning}
          aria-label="Refresh Drive listing"
          onClick={() => void handleBrowse()}>
          ↻
        </button>
      </nav>

      {tab === "export" && newFolderOpen && (
        <div className="flex shrink-0 items-center gap-1 px-3 pt-2">
          <input className={`${inputCls} h-11 min-w-0 flex-1`}
            value={newFolder}
            aria-label="New folder name in Muse Cloud Drive"
            placeholder={`New folder in ${currentPath || "Drive root"}`}
            onChange={(e) => setNewFolder(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") createFolder(); }} />
          <button type="button" className={`${btnPrimary} h-11 shrink-0`}
            disabled={!newFolder.trim()}
            onClick={createFolder}>
            Create
          </button>
        </div>
      )}

      {searchOpen && (
        <div className="flex shrink-0 items-center gap-1 px-3 pt-2">
          <input type="search" className={`${inputCls} h-11 min-w-0 flex-1`}
            value={query}
            autoFocus
            aria-label="Search files and folders in Muse Cloud Drive"
            placeholder="Search Drive…"
            onChange={(e) => setQuery(e.target.value)} />
          <button type="button" className={`${btn} h-11 shrink-0 px-2 text-xs`}
            onClick={() => { setQuery(""); setSearchOpen(false); }}>
            Cancel
          </button>
        </div>
      )}

      {tab === "export" && (
        <p role="status" className="shrink-0 truncate px-3 pt-1 text-xs text-[var(--dim)]">
          Save to: {destLabel} · {props.exports.length} export{props.exports.length === 1 ? "" : "s"} ready
          {destIsCurrent ? "" : " · tap a folder to change destination"}
        </p>
      )}

      <div className="stable-scroll mx-3 mt-2 min-h-[160px] flex-1 overflow-y-auto border border-[var(--border)] bg-[var(--surface2)]"
        onPointerMove={view === "grid" && tab === "import" ? gridPointerMove : undefined}
        onPointerUp={gridPointerEnd}
        onPointerCancel={gridPointerEnd}>
        {!listing && !browseRunning ? (
          <div className="flex items-center gap-2 px-3 py-4">
            <p role="status" className="min-w-0 flex-1 text-sm">No listing yet.</p>
            <button type="button" className={`${btnPrimary} h-11 shrink-0`}
              disabled={browseStarting}
              onClick={() => void handleBrowse()}>
              Browse Drive
            </button>
          </div>
        ) : !listing ? (
          <p role="status" className="px-3 py-4 text-sm text-[var(--dim)]">
            Muse is listing your Drive…
          </p>
        ) : view === "grid" ? (
          <DriveGrid
            nodes={visibleNodes}
            mode={tab}
            selected={selected}
            existingKeys={existingKeys}
            searching={searching}
            emptyText={searching
              ? `Nothing matches “${query.trim()}”.`
              : currentPath === ""
                ? "The Drive is empty — add files in the Drive, then tap ↻."
                : "This folder is empty."}
            onEnter={enterFolder}
            onToggle={(node) =>
              setSelected(toggleSelection(roots, byPath, selected, node))}
            onExplain={(node, reason) => {
              setImportError("");
              setImportStatus(`${node.name}: ${reason}.`);
            }}
            onTilePointerDown={tilePointerDown}
            suppressClick={() => Date.now() < suppressClickUntil.current}
          />
        ) : (
          <DriveRows
            nodes={visibleNodes}
            mode={tab}
            selected={selected}
            existingKeys={existingKeys}
            searching={searching}
            emptyText={searching
              ? `Nothing matches “${query.trim()}”.`
              : currentPath === ""
                ? "The Drive is empty — add files in the Drive, then tap Refresh."
                : "This folder is empty."}
            onEnter={enterFolder}
            onToggle={(node) =>
              setSelected(toggleSelection(roots, byPath, selected, node))}
          />
        )}
      </div>

      <div id="cloud-drive-status" aria-live="polite" className="shrink-0 px-3 pt-2">
        {tabStatus}
      </div>

      <details className="mx-3 shrink-0 border-t border-[var(--border)]">
        <summary className="flex h-11 cursor-pointer items-center text-sm font-semibold">
          Advanced
        </summary>
        <div className="stable-scroll max-h-[32dvh] overflow-y-auto pb-3">
          <label className="mt-1 flex flex-col gap-1 text-sm">
            Cloud Drive Space name
            <input {...FIELDS.startBridgeImport.driveName}
              className={`${inputCls} h-11 w-full`} value={driveName}
              aria-label="Cloud Drive Space name"
              placeholder="Muse Cloud Drive"
              onChange={(e) => setDriveName(e.target.value)} />
          </label>
          <label className="mt-2 flex flex-col gap-1 text-sm">
            Import folder (typed fallback)
            <span className="flex gap-1">
              <input {...FIELDS.startBridgeImport.folder}
                className={`${inputCls} h-11 min-w-0 flex-1`} value={importFolder}
                aria-label="Muse Cloud Drive folder to import from"
                placeholder="RawTherapee Test"
                onChange={(e) => setImportFolder(e.target.value)} />
              <button type="button" className={`${btn} h-11 shrink-0`}
                disabled={starting || importRunning}
                aria-describedby="cloud-drive-status"
                onClick={() => void handleStartImport()}>
                {starting ? "Starting…" : importRunning ? "Import running…" : "Start import"}
              </button>
            </span>
            <span className={dimCls}>Includes its “Profiles” subfolder. HEIC skipped.</span>
          </label>
          <label className="mt-2 flex flex-col gap-1 text-sm">
            Export folder (typed)
            <input {...FIELDS.createBridgeExportJob.folder}
              className={`${inputCls} h-11 w-full`} value={exportFolder}
              aria-label="Muse Cloud Drive folder for edited copies"
              placeholder="Edited ( / = Drive root)"
              onChange={(e) => setExportFolder(e.target.value)}
              onBlur={() => {
                exportTouched.current = true;
                setExportPath(exportFolder.trim().replace(/^\/+|\/+$/g, ""));
              }} />
            <span className={dimCls}>Each file ≤ 4 MB; JPEG saves reliably.</span>
          </label>
          <button type="button" className="mt-2 flex h-11 items-center gap-1 text-xs text-[var(--accent)] underline"
            aria-label="Connect Muse Cloud Drive (setup guide)" onClick={props.onHelp}>
            ⓘ Setup guide
          </button>
        </div>
      </details>
    </DialogShell>
  );
}


/**
 * "Connect Muse Cloud Drive" help: the Markdown setup instructions
 * (single source: the getCloudDriveSetupGuide action), copyable and
 * downloadable as .md, plus the connection fields to save here.
 */
export function CloudHelpDialog(props: {
  cfg: CloudDriveCfg;
  onClose: () => void;
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
}) {
  const [driveName, setDriveName] = useState(props.cfg.driveName);
  const [importFolder, setImportFolder] = useState(props.cfg.importFolder);
  const [exportFolder, setExportFolder] = useState(props.cfg.exportFolder);
  const [saveError, setSaveError] = useState("");
  const guide = useQuery({
    queryKey: ["cloud-drive-guide"],
    queryFn: () => api.getCloudDriveSetupGuide({}),
  });
  const save = useMutation({
    mutationFn: () => api.setCloudDrive({
      driveName: driveName.trim(),
      importFolder: importFolder.trim(),
      exportFolder: exportFolder.trim(),
    }),
    onSuccess: async () => {
      setSaveError("");
      props.onNotice("Cloud Drive connection saved.");
      await props.invalidate();
      await guide.refetch();
    },
    onError: (e) => {
      setSaveError(e instanceof Error ? e.message : String(e));
      props.onError(e);
    },
  });
  const markdown = guide.data?.markdown ?? "";
  const fileName = guide.data?.fileName ?? "connect-muse-cloud-drive.md";
  return (
    <DialogShell
      title="Connect Muse Cloud Drive"
      label="Connect Muse Cloud Drive setup instructions"
      onClose={props.onClose}
      footer={(
        <>
          <span className={`${dimCls} mr-auto`}>Paste to Muse in chat.</span>
          <button type="button" className={`${btn} h-11`} disabled={!markdown}
            onClick={async () => {
              await navigator.clipboard.writeText(markdown).catch(() => undefined);
              props.onNotice("Setup instructions copied as Markdown.");
            }}>
            Copy Markdown
          </button>
          <button type="button" className={`${btn} h-11`} disabled={!markdown}
            onClick={() => {
              const url = URL.createObjectURL(
                new Blob([markdown], { type: "text/markdown" }),
              );
              const a = document.createElement("a");
              a.href = url;
              a.download = fileName;
              a.click();
              URL.revokeObjectURL(url);
              props.onNotice(`Downloaded ${fileName}.`);
            }}>
            Download .md
          </button>
          <button type="button" className={`${btnPrimary} h-11`} onClick={props.onClose}>
            Done
          </button>
        </>
      )}
    >
      <p className="text-sm">
        Enter your Drive's exact name and folders — or follow the
        instructions below to create one.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm">
          Drive Space name
          <input {...FIELDS.setCloudDrive.driveName}
            className={`${inputCls} h-11 w-full`} value={driveName}
            aria-label="Cloud Drive Space name"
            onChange={(e) => setDriveName(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Import folder
          <input {...FIELDS.setCloudDrive.importFolder}
            className={`${inputCls} h-11 w-full`} value={importFolder}
            aria-label="Cloud Drive import folder"
            onChange={(e) => setImportFolder(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Export folder
          <input {...FIELDS.setCloudDrive.exportFolder}
            className={`${inputCls} h-11 w-full`} value={exportFolder}
            aria-label="Cloud Drive export folder"
            onChange={(e) => setExportFolder(e.target.value)} />
        </label>
      </div>
      <button type="button" className={`${btn} mt-2 h-11 w-44 shrink-0`}
        disabled={!driveName.trim() || !importFolder.trim() || !exportFolder.trim() || save.isPending}
        onClick={() => save.mutate()}>
        {save.isPending ? "Saving…" : "Save connection"}
      </button>
      {saveError && (
        <p role="alert" className="mt-1 border border-[#8a4d4d] bg-[#5a3535] px-2 py-1 text-xs text-[#f3c1c1]">
          Could not save the connection: {saveError}
        </p>
      )}
      <p className="mt-4 text-xs font-semibold">
        Setup instructions (Markdown — {fileName})
      </p>
      {guide.isPending ? (
        <p className={`${dimCls} py-2`}>Loading instructions…</p>
      ) : guide.error ? (
        <p role="alert" className="py-2 text-sm text-[var(--bad)]">
          Couldn't load the instructions: {String(guide.error)}{" "}
          <button type="button" className="underline" onClick={() => void guide.refetch()}>
            Retry
          </button>
        </p>
      ) : (
        <pre className="mono mt-1 whitespace-pre-wrap break-words border border-[var(--border)] bg-[var(--surface2)] p-2 text-xs leading-relaxed">
          {markdown}
        </pre>
      )}
    </DialogShell>
  );
}
