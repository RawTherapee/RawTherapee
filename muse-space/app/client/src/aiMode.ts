// AI mode client helpers: the deterministic "Add text / context"
// caption renderer, plus the persistent AI job status banner logic.
// Other scenarios run as agent jobs (see the startAiEdit action);
// text overlay is rendered on a canvas here so the owner's exact
// wording — Chinese, English, or both — is never garbled by an image
// model.

// ---- AI job status banner -------------------------------------------------
// The latest AI job's outcome must be unmissable: a job can finish (or
// fail) while the owner is looking elsewhere, so the banner shows the
// latest job — working / done / failed with the reason — until it is
// dismissed or a newer job supersedes it. Dismissal is keyed by
// job id + status, so dismissing "working" never hides the eventual
// done/failed outcome, and a new job always shows.

export interface AiJobBannerLike {
  id: string;
  status: string;
  detail: string;
  photoName: string;
  scenarioLabel: string;
  strength?: string;
  resultPhotoId: string;
  resultName: string;
  changeSummary: string;
}

export interface AiJobBanner {
  /** Dismissal key: one banner per job outcome. */
  signature: string;
  tone: "working" | "done" | "failed";
  /** One plain-language line, always short. */
  headline: string;
  /** One short follow-up line — never the raw job detail. */
  body: string;
  /**
   * Raw technical detail (metrics, attempt notes), shown only behind
   * a collapsed "Details" disclosure. "" when there is none.
   */
  detail: string;
}

export function aiJobBanner(job: AiJobBannerLike): AiJobBanner | null {
  const signature = `${job.id}:${job.status}`;
  if (job.status === "pending") {
    return {
      signature, tone: "working",
      headline: `AI ${job.scenarioLabel} is working…`,
      body: `${job.photoName} — the result arrives as a new photo. ` +
        "Your original stays untouched.",
      detail: job.detail,
    };
  }
  if (job.status === "done") {
    return {
      signature, tone: "done",
      headline: `AI ${job.scenarioLabel} done — new photo added`,
      body: job.changeSummary
        ? `${job.resultName}: ${job.changeSummary}`
        : `${job.resultName} added; original untouched. ` +
          "Check it with ⇆ Compare.",
      detail: job.detail,
    };
  }
  if (job.status === "failed") {
    // The common, non-crash outcome: the model returned a near-copy,
    // so nothing was stored. Say that plainly; the measured metrics
    // and attempt notes stay in Details.
    const noChange = /no visible change|no photo was added|unchanged/i
      .test(job.detail);
    return {
      signature, tone: "failed",
      headline: noChange
        ? "AI edit didn't change the photo — nothing added."
        : `AI ${job.scenarioLabel} couldn't finish — nothing added.`,
      body: noChange
        ? job.strength === "strong"
          ? "Try rewording the instruction — name exactly what should " +
            "move or change. Your original is untouched."
          : "Try Strong, or reword the instruction. " +
            "Your original is untouched."
        : "Your original is untouched. Retry, or open AI mode to adjust.",
      detail: job.detail,
    };
  }
  return null;
}

/** True when this exact job outcome was already dismissed. */
export function isAiBannerDismissed(
  banner: AiJobBanner | null,
  dismissedSignature: string,
): boolean {
  return banner !== null && banner.signature === dismissedSignature;
}

/**
 * Wrap caption text to lines that fit maxWidth. `measure` returns the
 * rendered width of a string. Explicit newlines are kept; long
 * unbroken runs (e.g. Chinese without spaces) wrap by character.
 */
export function wrapCaptionLines(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    // Tokenize into words, keeping CJK runs splittable per character.
    const tokens = trimmed.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]|[^\s\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]+|\s+/g) ?? [trimmed];
    let line = "";
    for (const token of tokens) {
      const candidate = line + token;
      if (line.trim() && measure(candidate.trim()) > maxWidth) {
        lines.push(line.trim());
        line = token.trimStart();
      } else {
        line = candidate;
      }
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines.length ? lines : [text.trim()];
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("The photo preview could not be loaded for the caption."));
    img.src = src;
  });
}

/**
 * Draw `text` as an elegant caption band (top or bottom) over the
 * photo and return a JPEG blob. The photo itself is otherwise
 * untouched; output is capped at 2048 px on the long edge.
 */
export async function renderCaptionPhoto(args: {
  src: string;
  text: string;
  placement: "bottom" | "top";
}): Promise<Blob> {
  const img = await loadImage(args.src);
  const scale = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight, 1));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable in this browser.");
  ctx.drawImage(img, 0, 0, w, h);

  const fontSize = Math.max(22, Math.round(w * 0.034));
  const font = `600 ${fontSize}px "Songti TC", "Noto Serif TC", "PingFang TC", Georgia, serif`;
  ctx.font = font;
  const padX = Math.round(w * 0.05);
  const lines = wrapCaptionLines(args.text, w - padX * 2, (s) => ctx.measureText(s).width);
  const lineHeight = Math.round(fontSize * 1.35);
  const padY = Math.round(fontSize * 0.7);
  const bandH = lines.length * lineHeight + padY * 2;
  const bandY = args.placement === "top" ? 0 : h - bandH;

  // Soft dark band with a feathered edge toward the photo.
  const feather = Math.round(fontSize * 0.9);
  const grad = ctx.createLinearGradient(
    0,
    args.placement === "top" ? bandY + bandH + feather : bandY - feather,
    0,
    args.placement === "top" ? bandY : bandY + bandH,
  );
  grad.addColorStop(0, "rgba(0,0,0,0)");
  grad.addColorStop(1, "rgba(0,0,0,0.62)");
  ctx.fillStyle = grad;
  ctx.fillRect(
    0,
    args.placement === "top" ? 0 : bandY - feather,
    w,
    bandH + feather,
  );

  ctx.font = font;
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.shadowColor = "rgba(0,0,0,0.55)";
  ctx.shadowBlur = Math.round(fontSize * 0.18);
  ctx.shadowOffsetY = 1;
  lines.forEach((line, i) => {
    ctx.fillText(line, w / 2, bandY + padY + i * lineHeight);
  });

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Caption render failed."))),
      "image/jpeg",
      0.92,
    );
  });
}
