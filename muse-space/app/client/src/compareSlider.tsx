// Before/After compare wipe for the Editor canvas.
//
// Pairing rules:
// - AI edit selected: Before = its source original photo (matched by
//   AI job metadata first, then the "_ai-<scenario>" naming), After =
//   the AI photo. Both sides use the neutral preview so the current
//   recipe does not contaminate the comparison ("Add text" is the
//   exception: the caption was rendered over the recipe preview, so
//   that is its Before).
// - Any other photo: Before = neutral preview, After = current
//   recipe preview.
// Both images render into the same box with object-fit: contain,
// center-aligned; if their aspect ratios differ a small chip says so.
//
// Failure handling (owner hit a white screen tapping Compare): this
// module must never blank the app. Missing preview URLs fall back to
// the original file when the browser can display it (JPEG/PNG/WebP/
// GIF — never RAW), image load failures and render crashes show a
// dark fallback panel with Exit compare, and malformed/stale state
// (non-string fields from an older cached bundle) is coerced instead
// of throwing.

import {
  Component, useEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

export interface ComparePhotoLike {
  id: string;
  name: string;
  source: string;
  beforeUrl: string | null;
  afterUrl: string | null;
  /** Stored original file URL; used only as a displayable fallback. */
  originalUrl?: string | null;
  mime?: string;
  createdAt: number;
}

export interface CompareAiJobLike {
  photoId: string;
  resultPhotoId: string;
  resultName: string;
  scenario?: string;
}

export interface ComparePair {
  kind: "ai" | "recipe" | "ai-missing-source";
  beforePhoto: ComparePhotoLike;
  afterPhoto: ComparePhotoLike;
  beforeUrl: string | null;
  afterUrl: string | null;
  /** Short chip shown on the canvas, "" when nothing to note. */
  note: string;
}

/** Clamp a compare position to 0–100 (% of width showing Before). */
export function clampComparePercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(100, Math.max(0, value));
}

/** Compare position for a pointer x within the stage box. */
export function comparePercentFromClientX(
  clientX: number,
  rect: { left: number; width: number },
): number {
  if (!Number.isFinite(clientX) || !Number.isFinite(rect.width) || rect.width <= 0) {
    return 50;
  }
  return clampComparePercent(((clientX - rect.left) / rect.width) * 100);
}

/** Clip for the Before overlay: visible on the left of the handle. */
export function compareClipPath(percent: number, peekBefore = false): string {
  const effective = peekBefore ? 100 : clampComparePercent(percent);
  return `inset(0 ${100 - effective}% 0 0)`;
}

const AI_NAME_RE = /^(.+)_ai-([a-z0-9]+(?:-[a-z0-9]+)*)\.[^.]+$/i;
const DISPLAYABLE_MIME = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif",
]);
const DISPLAYABLE_EXT = /\.(jpe?g|png|webp|gif)$/i;

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A usable image URL, or null for missing/blank/non-string values. */
function cleanUrl(value: unknown): string | null {
  const url = asString(value).trim();
  return url === "" ? null : url;
}

function stemOf(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

/**
 * The stored original as a compare side, when the browser can show it
 * directly. RAW originals (ARW/DNG/…) return null — they still need
 * an engine preview.
 */
export function displayableOriginalUrl(photo: ComparePhotoLike): string | null {
  const url = cleanUrl(photo?.originalUrl);
  if (!url) return null;
  const mime = asString(photo?.mime).toLowerCase();
  if (DISPLAYABLE_MIME.has(mime)) return url;
  if (mime === "" && DISPLAYABLE_EXT.test(asString(photo?.name))) return url;
  return null;
}

/** Source base name + scenario parsed from "<base>_ai-<scenario>.jpg". */
export function parseAiResultName(
  name: string,
): { base: string; scenario: string } | null {
  const m = AI_NAME_RE.exec(asString(name));
  if (!m) return null;
  return { base: m[1] ?? "", scenario: (m[2] ?? "").toLowerCase() };
}

export function resolveComparePair(
  selected: ComparePhotoLike,
  photos: ComparePhotoLike[],
  aiJobs: CompareAiJobLike[],
): ComparePair {
  const safePhotos = (Array.isArray(photos) ? photos : []).filter(
    (p): p is ComparePhotoLike => !!p && typeof p === "object",
  );
  const safeJobs = (Array.isArray(aiJobs) ? aiJobs : []).filter(
    (j): j is CompareAiJobLike => !!j && typeof j === "object",
  );
  const parsed = parseAiResultName(selected.name);
  const isAi = selected.source === "ai-edit" || parsed !== null;
  if (isAi) {
    const job =
      safeJobs.find(
        (j) => asString(j.resultPhotoId) !== "" &&
          j.resultPhotoId === selected.id,
      ) ??
      safeJobs.find(
        (j) => asString(j.resultName) !== "" &&
          asString(j.resultName).toLowerCase() ===
            asString(selected.name).toLowerCase(),
      );
    let source = job
      ? safePhotos.find((p) => p.id === job.photoId && p.id !== selected.id)
      : undefined;
    if (!source && parsed) {
      const candidates = safePhotos.filter(
        (p) => p.id !== selected.id &&
          stemOf(asString(p.name)).toLowerCase() === parsed.base.toLowerCase(),
      );
      candidates.sort((a, b) =>
        Number(a.source === "ai-edit") - Number(b.source === "ai-edit") ||
        (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      source = candidates[0];
    }
    const scenario = asString(job?.scenario) || parsed?.scenario || "";
    if (source) {
      // "Add text" captions the recipe preview; every other AI edit
      // starts from the neutral original. The AI result itself is
      // shown neutral so a recipe applied afterwards stays out.
      // Either side falls back to the displayable original file when
      // its preview has not rendered yet (the usual case for a fresh
      // AI result), instead of blocking compare entirely.
      const beforePreview = scenario === "add-text"
        ? cleanUrl(source.afterUrl) ?? cleanUrl(source.beforeUrl)
        : cleanUrl(source.beforeUrl) ?? cleanUrl(source.afterUrl);
      const afterPreview =
        cleanUrl(selected.beforeUrl) ?? cleanUrl(selected.afterUrl);
      const beforeUrl = beforePreview ?? displayableOriginalUrl(source);
      const afterUrl = afterPreview ?? displayableOriginalUrl(selected);
      const recipeOnOneSide =
        (scenario === "add-text"
          ? !cleanUrl(source.afterUrl) && !!cleanUrl(source.beforeUrl)
          : !cleanUrl(source.beforeUrl) && !!cleanUrl(source.afterUrl)) ||
        (!cleanUrl(selected.beforeUrl) && !!cleanUrl(selected.afterUrl));
      const note = !beforePreview && beforeUrl
        ? "Before: original file (preview not rendered yet)"
        : !afterPreview && afterUrl
          ? "After: original file (preview not rendered yet)"
          : recipeOnOneSide
            ? "Recipe preview on one side"
            : "";
      return {
        kind: "ai",
        beforePhoto: source,
        afterPhoto: selected,
        beforeUrl,
        afterUrl,
        note,
      };
    }
    const only =
      cleanUrl(selected.beforeUrl) ?? cleanUrl(selected.afterUrl) ??
      displayableOriginalUrl(selected);
    return {
      kind: "ai-missing-source",
      beforePhoto: selected,
      afterPhoto: selected,
      beforeUrl: only,
      afterUrl: only,
      note: "Original not in editor",
    };
  }
  const beforePreview = cleanUrl(selected.beforeUrl);
  const afterPreview = cleanUrl(selected.afterUrl);
  const original = displayableOriginalUrl(selected);
  const beforeUrl = beforePreview ?? original;
  const afterUrl = afterPreview ?? beforePreview ?? original;
  const note = !beforePreview && beforeUrl
    ? "Before: original file (preview not rendered yet)"
    : !afterPreview && afterUrl
      ? "After preview not rendered yet"
      : "";
  return {
    kind: "recipe",
    beforePhoto: selected,
    afterPhoto: selected,
    beforeUrl,
    afterUrl,
    note,
  };
}

/** resolveComparePair that returns null instead of ever throwing. */
export function resolveComparePairSafe(
  selected: ComparePhotoLike,
  photos: ComparePhotoLike[],
  aiJobs: CompareAiJobLike[],
): ComparePair | null {
  try {
    return resolveComparePair(selected, photos, aiJobs);
  } catch {
    return null;
  }
}

const chipCls =
  "pointer-events-none absolute z-10 rounded bg-black/55 px-1.5 py-0.5 " +
  "text-[11px] font-semibold leading-4 text-white";

const fallbackBtnCls =
  "h-10 shrink-0 rounded border border-[var(--border2)] bg-[var(--panel)] " +
  "px-3 text-sm font-semibold text-[var(--text)] active:bg-[#5a5a5a]";

/** Dark panel shown instead of a blank/white canvas on any failure. */
export function CompareFallback(props: {
  message: string;
  onExit: () => void;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex h-[62dvh] w-full max-w-5xl flex-col items-center justify-center gap-3 border border-[var(--border)] bg-black px-4 text-center lg:h-full"
    >
      <p className="max-w-md text-sm text-[var(--dim)]">{props.message}</p>
      {props.children}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {props.onRetry && (
          <button type="button" className={fallbackBtnCls} onClick={props.onRetry}>
            Try again
          </button>
        )}
        <button type="button" className={fallbackBtnCls} onClick={props.onExit}>
          Exit compare
        </button>
      </div>
    </div>
  );
}

/**
 * Error boundary for the compare canvas: a render crash inside the
 * slider shows CompareFallback (with Exit compare) instead of
 * unmounting the whole app to a white screen. Resets when the pair
 * identity (resetKey) changes.
 */
export class CompareErrorBoundary extends Component<
  { onExit: () => void; resetKey: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    // Fallback UI below is the recovery path; nothing else to do.
  }

  componentDidUpdate(prev: { resetKey: string }): void {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <CompareFallback
          message="Compare hit a display problem with this photo. Your photos and edits are untouched."
          onExit={this.props.onExit}
          onRetry={() => this.setState({ failed: false })}
        />
      );
    }
    return this.props.children;
  }
}

export function CompareSlider(props: {
  beforeUrl: string;
  afterUrl: string;
  beforeName: string;
  afterName: string;
  percent: number;
  onPercentChange: (percent: number) => void;
  onExit: () => void;
  note?: string;
  dimAfter?: boolean;
}) {
  const [peekBefore, setPeekBefore] = useState(false);
  const [natural, setNatural] = useState<{
    before?: { w: number; h: number };
    after?: { w: number; h: number };
  }>({});
  const [failedSide, setFailedSide] = useState<"before" | "after" | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const dragRef = useRef<{
    pointerId: number; startX: number; startY: number;
    active: boolean; peeked: boolean;
  } | null>(null);
  const holdTimerRef = useRef<number | null>(null);

  // New pair: drop stale dimensions / peek / failure so nothing
  // carries over from the previous photo.
  useEffect(() => {
    setNatural({});
    setPeekBefore(false);
    setFailedSide(null);
    dragRef.current = null;
  }, [props.beforeUrl, props.afterUrl]);
  useEffect(() => () => {
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current);
  }, []);

  const percent = clampComparePercent(props.percent);
  const effective = peekBefore ? 100 : percent;
  const aspectDiffers = (() => {
    const b = natural.before;
    const a = natural.after;
    if (!b || !a) return false;
    if (!(b.w > 0) || !(b.h > 0) || !(a.w > 0) || !(a.h > 0)) return false;
    const rb = b.w / b.h;
    const ra = a.w / a.h;
    if (!Number.isFinite(rb) || !Number.isFinite(ra) || rb <= 0 || ra <= 0) {
      return false;
    }
    return Math.abs(rb - ra) / Math.max(rb, ra) > 0.015;
  })();

  const clearHold = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };
  const updateFromClientX = (e: ReactPointerEvent<HTMLDivElement>) => {
    props.onPercentChange(
      comparePercentFromClientX(e.clientX, e.currentTarget.getBoundingClientRect()),
    );
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already released (fast tap on iOS): drag still works
      // through the move/up handlers without capture.
    }
    dragRef.current = {
      pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
      active: false, peeked: false,
    };
    clearHold();
    // Hold still to peek at the full Before; release restores the wipe.
    holdTimerRef.current = window.setTimeout(() => {
      const drag = dragRef.current;
      if (drag && drag.pointerId === e.pointerId && !drag.active) {
        drag.peeked = true;
        setPeekBefore(true);
      }
    }, 450);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || drag.peeked) return;
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 6) return;
      drag.active = true;
      clearHold();
    }
    updateFromClientX(e);
  };
  const endPointer = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    clearHold();
    dragRef.current = null;
    if (peekBefore) setPeekBefore(false);
    // A plain tap (no drag, no hold) jumps the handle to the tap.
    if (!cancelled && drag && drag.pointerId === e.pointerId &&
        !drag.active && !drag.peeked) {
      updateFromClientX(e);
    }
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 2;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = percent - step;
    else if (e.key === "ArrowRight") next = percent + step;
    else if (e.key === "PageDown") next = percent - 10;
    else if (e.key === "PageUp") next = percent + 10;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = 100;
    if (next === null) return;
    e.preventDefault();
    props.onPercentChange(clampComparePercent(next));
  };

  const recordNatural = (
    side: "before" | "after",
    img: HTMLImageElement,
  ) => {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
    setNatural((n) => ({ ...n, [side]: { w, h } }));
  };

  if (failedSide) {
    return (
      <CompareFallback
        message={
          `The ${failedSide === "before" ? "Before" : "After"} image ` +
          `(${failedSide === "before" ? props.beforeName : props.afterName}) ` +
          "could not be loaded for compare. Your photos and edits are untouched."
        }
        onExit={props.onExit}
        onRetry={() => {
          setFailedSide(null);
          setReloadKey((k) => k + 1);
        }}
      />
    );
  }

  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="Compare slider — drag to wipe between Before and After, hold to peek at Before"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(effective)}
      aria-valuetext={`${Math.round(effective)}% Before`}
      title="Drag to compare · hold for Before · double-tap to center"
      className="relative h-[62dvh] w-full max-w-5xl touch-none select-none overflow-hidden bg-black outline-none [-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-[var(--accent)] lg:h-full"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endPointer(e, false)}
      onPointerCancel={(e) => endPointer(e, true)}
      onKeyDown={onKeyDown}
      onDoubleClick={() => props.onPercentChange(50)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <img
        key={`after-${reloadKey}`}
        src={props.afterUrl}
        alt={`After preview of ${props.afterName}`}
        draggable={false}
        decoding="async"
        className={`absolute inset-0 h-full w-full object-contain${props.dimAfter ? " opacity-70" : ""}`}
        onLoad={(e) => recordNatural("after", e.currentTarget)}
        onError={() => setFailedSide("after")}
      />
      <img
        key={`before-${reloadKey}`}
        src={props.beforeUrl}
        alt={`Before preview of ${props.beforeName}`}
        draggable={false}
        decoding="async"
        className="absolute inset-0 h-full w-full object-contain"
        style={{ clipPath: compareClipPath(percent, peekBefore) }}
        onLoad={(e) => recordNatural("before", e.currentTarget)}
        onError={() => setFailedSide("before")}
      />
      <span className={`${chipCls} left-2 top-2`} title={props.beforeName}>Before</span>
      <span
        className={`${chipCls} right-2 top-2 transition-opacity ${peekBefore ? "opacity-0" : ""}`}
        title={props.afterName}
      >
        After
      </span>
      {props.note && (
        <span className={`${chipCls} bottom-2 left-1/2 max-w-[55%] -translate-x-1/2 truncate font-normal`}>
          {props.note}
        </span>
      )}
      {aspectDiffers && (
        <span className={`${chipCls} bottom-2 right-2 font-normal`}>
          Aspect differs · centered
        </span>
      )}
      {/* Handle: line + circular grip, hidden while peeking. */}
      <div
        aria-hidden
        className={`pointer-events-none absolute inset-y-0 z-10 transition-opacity ${peekBefore ? "opacity-0" : ""}`}
        style={{ left: `${effective}%` }}
      >
        <div className="absolute inset-y-0 -left-px w-0.5 bg-white shadow-[0_0_6px_rgba(0,0,0,0.8)]" />
        <div className="absolute top-1/2 flex h-10 w-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-black/40 bg-white/90 text-sm font-bold text-neutral-700 shadow-[0_1px_6px_rgba(0,0,0,0.55)]">
          ‹ ›
        </div>
      </div>
    </div>
  );
}
