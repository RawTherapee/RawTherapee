// Pure file-manager logic for the Muse Cloud Drive browse listing:
// tree building, current-folder navigation, search/sort, and the
// import selection model. Kept free of React so it can be exercised
// directly against a synthetic listing.

export type ListingEntry = {
  path: string;
  name: string;
  kind: "folder" | "file";
  size: number;
  mime: string;
  modifiedAt?: number;
  /** Small thumbnail data URI for image files, when the listing
   * agent could make one cheaply ("" / absent = type tile). */
  thumb?: string;
};

const RAW_EXTS = new Set([
  "arw", "dng", "nef", "nrw", "cr2", "cr3", "crw", "raf", "orf", "rw2",
  "pef", "srw", "x3f", "iiq", "3fr", "erf", "kdc", "dcr", "mos", "mrw",
  "raw", "rwl", "fff", "gpr",
]);

export function fileTypeLabel(name: string): { label: string; importable: boolean; reason: string } {
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  if (RAW_EXTS.has(ext)) return { label: `RAW · ${ext.toUpperCase()}`, importable: true, reason: "" };
  if (ext === "jpg" || ext === "jpeg") return { label: "JPEG", importable: true, reason: "" };
  if (ext === "tif" || ext === "tiff") return { label: "TIFF / HaldCLUT", importable: true, reason: "" };
  if (ext === "png") return { label: "PNG", importable: true, reason: "" };
  if (ext === "pp3") return { label: "PP3 profile", importable: true, reason: "" };
  if (ext === "dcp") return { label: "DCP", importable: true, reason: "" };
  if (ext === "icc" || ext === "icm") return { label: "ICC", importable: true, reason: "" };
  if (ext === "heic" || ext === "heif") {
    return { label: "HEIC", importable: false, reason: "HEIC skipped — RawTherapee can't develop it" };
  }
  return {
    label: ext ? ext.toUpperCase() : "file",
    importable: false,
    reason: "Not importable",
  };
}

export function fmtSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type TreeNode = {
  path: string;
  name: string;
  kind: "folder" | "file";
  size: number;
  mime: string;
  modifiedAt: number;
  thumb: string;
  children: TreeNode[];
  importableFiles: number; // importable descendants (self if file)
  totalFiles: number; // file descendants (self if file)
  totalFolders: number; // folder descendants (excluding self)
};

export function parentOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

export function isUnder(path: string, ancestor: string): boolean {
  return ancestor !== "" && (path === ancestor || path.startsWith(`${ancestor}/`));
}

export function buildTree(entries: ListingEntry[]): TreeNode[] {
  const byPath = new Map<string, TreeNode>();
  const roots: TreeNode[] = [];
  const ensureFolder = (path: string): TreeNode => {
    const existing = byPath.get(path);
    if (existing) return existing;
    const node: TreeNode = {
      path,
      name: path.split("/").pop() ?? path,
      kind: "folder",
      size: 0,
      mime: "",
      modifiedAt: 0,
      thumb: "",
      children: [],
      importableFiles: 0,
      totalFiles: 0,
      totalFolders: 0,
    };
    byPath.set(path, node);
    const parent = parentOf(path);
    if (parent) ensureFolder(parent).children.push(node);
    else roots.push(node);
    return node;
  };
  for (const e of entries) {
    const path = e.path.replace(/^\/+|\/+$/g, "");
    if (!path) continue;
    if (e.kind === "folder") {
      const node = ensureFolder(path);
      node.modifiedAt = Math.max(node.modifiedAt, e.modifiedAt ?? 0);
    } else {
      if (byPath.has(path)) continue;
      const node: TreeNode = {
        path,
        name: e.name,
        kind: "file",
        size: e.size,
        mime: e.mime,
        modifiedAt: e.modifiedAt ?? 0,
        thumb: e.thumb ?? "",
        children: [],
        importableFiles: fileTypeLabel(e.name).importable ? 1 : 0,
        totalFiles: 1,
        totalFolders: 0,
      };
      byPath.set(path, node);
      const parent = parentOf(path);
      if (parent) ensureFolder(parent).children.push(node);
      else roots.push(node);
    }
  }
  const finish = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.kind !== "folder") continue;
      finish(n.children);
      n.importableFiles = n.children.reduce((s, c) => s + c.importableFiles, 0);
      n.totalFiles = n.children.reduce((s, c) => s + c.totalFiles, 0);
      n.totalFolders = n.children.reduce(
        (s, c) => s + c.totalFolders + (c.kind === "folder" ? 1 : 0), 0);
      if (!n.modifiedAt) {
        n.modifiedAt = n.children.reduce((m, c) => Math.max(m, c.modifiedAt), 0);
      }
    }
  };
  finish(roots);
  return roots;
}

export function indexTree(roots: TreeNode[]): Map<string, TreeNode> {
  const byPath = new Map<string, TreeNode>();
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      byPath.set(n.path, n);
      walk(n.children);
    }
  };
  walk(roots);
  return byPath;
}

export type SortMode = "name" | "date" | "size";

/** Folders first, then files; the sort applies within each group. */
export function sortNodes(nodes: TreeNode[], mode: SortMode): TreeNode[] {
  const cmp = (a: TreeNode, b: TreeNode): number => {
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    if (mode === "date" && a.modifiedAt !== b.modifiedAt) {
      return b.modifiedAt - a.modifiedAt;
    }
    if (mode === "size") {
      const sa = a.kind === "folder" ? a.totalFiles : a.size;
      const sb = b.kind === "folder" ? b.totalFiles : b.size;
      if (sa !== sb) return sb - sa;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  };
  return [...nodes].sort(cmp);
}

/** Direct contents of a folder path ("" = Drive root), sorted. */
export function childrenOf(
  roots: TreeNode[],
  byPath: Map<string, TreeNode>,
  path: string,
  mode: SortMode,
): TreeNode[] {
  const nodes = path === "" ? roots : (byPath.get(path)?.children ?? []);
  return sortNodes(nodes, mode);
}

/** Flat search across the whole listing (name match), sorted. */
export function searchNodes(
  byPath: Map<string, TreeNode>,
  query: string,
  mode: SortMode,
): TreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return sortNodes(
    [...byPath.values()].filter((n) => n.name.toLowerCase().includes(q)),
    mode,
  );
}

/** Breadcrumb crumbs for a path: root ("") plus each cumulative segment. */
export function breadcrumbs(path: string): Array<{ path: string; name: string }> {
  const crumbs = [{ path: "", name: "Drive" }];
  if (!path) return crumbs;
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    crumbs.push({ path: parts.slice(0, i + 1).join("/"), name: parts[i] ?? "" });
  }
  return crumbs;
}

/** Importable files covered by a selection of paths. */
export function coveredFiles(roots: TreeNode[], selected: Set<string>): number {
  let n = 0;
  const walk = (nodes: TreeNode[], covered: boolean) => {
    for (const node of nodes) {
      const cov = covered || selected.has(node.path);
      if (node.kind === "file") {
        if (cov && node.importableFiles) n++;
      } else walk(node.children, cov);
    }
  };
  walk(roots, false);
  return n;
}

export type SelectionState = "none" | "some" | "all";

/** Whether a node is unchecked, partially covered, or fully selected. */
export function selectionState(
  node: TreeNode,
  selected: Set<string>,
): SelectionState {
  if (selected.has(node.path)) return "all";
  let p = parentOf(node.path);
  while (p) {
    if (selected.has(p)) return "all";
    p = parentOf(p);
  }
  if (node.kind === "folder") {
    for (const s of selected) if (isUnder(s, node.path)) return "some";
  }
  return "none";
}

/**
 * Toggle one node in the selection. Unchecking inside a checked
 * folder expands that folder into everything except this item, so
 * the selection always means exactly what is checked. Selection is
 * path-based, so it persists across folder navigation.
 */
export function toggleSelection(
  roots: TreeNode[],
  byPath: Map<string, TreeNode>,
  selected: Set<string>,
  node: TreeNode,
): Set<string> {
  const next = new Set(selected);
  const siblingsOf = (path: string): TreeNode[] => {
    const parent = parentOf(path);
    return parent ? (byPath.get(parent)?.children ?? []) : roots;
  };
  let ancestor: string | null = null;
  let p = parentOf(node.path);
  while (p) {
    if (next.has(p)) { ancestor = p; break; }
    p = parentOf(p);
  }
  if (next.has(node.path)) {
    next.delete(node.path);
  } else if (ancestor) {
    next.delete(ancestor);
    let current = node.path;
    while (current !== ancestor) {
      for (const sib of siblingsOf(current)) {
        if (sib.path === current) continue;
        if (sib.importableFiles > 0) next.add(sib.path);
      }
      current = parentOf(current);
    }
  } else if (selectionState(node, next) === "some") {
    for (const s of [...next]) if (isUnder(s, node.path)) next.delete(s);
    next.add(node.path);
  } else {
    for (const s of [...next]) if (isUnder(s, node.path)) next.delete(s);
    next.add(node.path);
  }
  return next;
}

/**
 * Select (or clear) everything importable in the current folder:
 * the folder path itself when inside one, else every top-level
 * item that contains importable files. Returns the new selection.
 */
export function toggleSelectAllHere(
  roots: TreeNode[],
  byPath: Map<string, TreeNode>,
  selected: Set<string>,
  currentPath: string,
): Set<string> {
  const here = currentPath === "" ? null : byPath.get(currentPath);
  const targets = here
    ? [here]
    : roots.filter((n) => n.importableFiles > 0);
  if (targets.length === 0) return selected;
  const allSelected = targets.every(
    (t) => selectionState(t, selected) === "all");
  let next = new Set(selected);
  if (allSelected) {
    for (const t of targets) {
      if (next.has(t.path)) {
        next = toggleSelection(roots, byPath, next, t);
      } else {
        // Covered by an ancestor selection: toggling expands it.
        next = toggleSelection(roots, byPath, next, t);
      }
    }
    return next;
  }
  for (const t of targets) {
    if (selectionState(t, next) !== "all") {
      next = toggleSelection(roots, byPath, next, t);
    }
  }
  return next;
}

export function allHereSelected(
  roots: TreeNode[],
  byPath: Map<string, TreeNode>,
  selected: Set<string>,
  currentPath: string,
): boolean {
  const here = currentPath === "" ? null : byPath.get(currentPath);
  const targets = here
    ? (here.importableFiles > 0 ? [here] : [])
    : roots.filter((n) => n.importableFiles > 0);
  return targets.length > 0 &&
    targets.every((t) => selectionState(t, selected) === "all");
}

/** Force one node selected or unselected (idempotent toggle). */
export function setNodeSelected(
  roots: TreeNode[],
  byPath: Map<string, TreeNode>,
  selected: Set<string>,
  node: TreeNode,
  want: boolean,
): Set<string> {
  const state = selectionState(node, selected);
  if (want) {
    return state === "all" ? selected : toggleSelection(roots, byPath, selected, node);
  }
  if (state === "all") return toggleSelection(roots, byPath, selected, node);
  if (state === "some") {
    const next = new Set(selected);
    for (const s of [...next]) if (isUnder(s, node.path)) next.delete(s);
    return next;
  }
  return selected;
}

/**
 * iOS-style drag selection: apply `want` to every importable file in
 * the visible order between two indexes (inclusive, either
 * direction). Computed from the selection as it was when the drag
 * started, so dragging back shrinks the range again.
 */
export function applyRangeSelection(
  roots: TreeNode[],
  byPath: Map<string, TreeNode>,
  base: Set<string>,
  visible: TreeNode[],
  fromIdx: number,
  toIdx: number,
  want: boolean,
): Set<string> {
  const lo = Math.max(0, Math.min(fromIdx, toIdx));
  const hi = Math.min(visible.length - 1, Math.max(fromIdx, toIdx));
  let next = new Set(base);
  for (let i = lo; i <= hi; i++) {
    const node = visible[i];
    if (!node || node.kind === "folder" || node.importableFiles === 0) continue;
    next = setNodeSelected(roots, byPath, next, node, want);
  }
  return next;
}
