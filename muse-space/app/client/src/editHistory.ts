// Undo/redo stack for recipe edits, desktop RawTherapee style: a list of
// labelled edit steps with a pointer at the current step. Committing a new
// edit after stepping back truncates the redo tail. Pure logic, kept apart
// from the UI so the stack behaviour can be verified directly.

export interface EditStep<S> {
  label: string;
  state: S;
}

export interface EditHistory<S> {
  entries: Array<EditStep<S>>;
  /** Index of the step currently applied; -1 before the first step. */
  index: number;
}

export const MAX_HISTORY_STEPS = 50;

export function emptyHistory<S>(): EditHistory<S> {
  return { entries: [], index: -1 };
}

export function currentStep<S>(h: EditHistory<S>): EditStep<S> | undefined {
  return h.entries[h.index];
}

export function canUndo<S>(h: EditHistory<S>): boolean {
  return h.index > 0;
}

export function canRedo<S>(h: EditHistory<S>): boolean {
  return h.index >= 0 && h.index < h.entries.length - 1;
}

/**
 * Record a new edit step. No-op (same history returned) when the state is
 * identical to the current step, so re-applying the same profile or a
 * slider settling back to its start value adds no step. Any redo tail is
 * discarded, and the oldest steps fall off past MAX_HISTORY_STEPS.
 */
export function commitStep<S>(
  h: EditHistory<S>,
  label: string,
  state: S,
  equals: (a: S, b: S) => boolean,
): EditHistory<S> {
  const current = currentStep(h);
  if (current && equals(current.state, state)) return h;
  const entries = [...h.entries.slice(0, h.index + 1), { label, state }];
  const overflow = entries.length - MAX_HISTORY_STEPS;
  const trimmed = overflow > 0 ? entries.slice(overflow) : entries;
  return { entries: trimmed, index: trimmed.length - 1 };
}

/** Move the pointer to another step (undo, redo, or a History-panel jump). */
export function moveToStep<S>(h: EditHistory<S>, index: number): EditHistory<S> {
  if (index < 0 || index >= h.entries.length || index === h.index) return h;
  return { entries: h.entries, index };
}

/** Canonical JSON (sorted keys) for deep-equality of recipe snapshots. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}
