// "Muse: Optimal edit" — transparent, in-app photo analysis that turns
// the neutral (before) preview's histogram statistics into a complete
// recipe: a Brighten-family base profile (camera-matched where the
// filename allows) plus computed tool values, in the owner's style
// (warm, saturated accents, deep blacks, personal documentary).
// Every choice is explained in the rationale list with the measured
// numbers behind it; nothing is a black box. Also builds the merged,
// Windows-ready PP3 export (full profile, bare-filename references).
//
// Pure logic only (no DOM), so it can be verified directly.

/** Mirror of the server sliders schema (server/src/actions.ts). */
export interface OptimalSliders {
  exposure: number; brightness: number; contrast: number; saturation: number;
  highlightCompr: number; shadowCompr: number;
  vibrancePastels: number; vibranceSaturated: number;
  wbEnabled: boolean; temperature: number; green: number;
  sharpenAmount: number;
  clipOOG: boolean; autoLevels: boolean; clipPercent: number;
  hrEnabled: boolean;
  hrMethod: "Blend" | "InpaintOpposed" | "ColorPropagation" | "Inpaint";
  hrBlur: number; hrGain: number;
  black: number; hlComprThreshold: number;
  curveMode: "Standard" | "FilmLike" | "SatAndValueBlending" | "WeightedStd" | "Luminance" | "Perceptual";
  curveMode2: "Standard" | "FilmLike" | "SatAndValueBlending" | "WeightedStd" | "Luminance" | "Perceptual";
  shEnabled: boolean; shHighlights: number; shHighlightWidth: number;
  shShadows: number; shShadowWidth: number; shLab: boolean;
  sharpenEnabled: boolean;
  localContrastEnabled: boolean; localContrastAmount: number; localContrastRadius: number;
  microEnabled: boolean; microStrength: number; microContrast: number; microUniformity: number;
  impulseEnabled: boolean; impulseThreshold: number;
  nrEnabled: boolean; nrLuma: number; nrChroma: number;
  defringeEnabled: boolean; defringeRadius: number; defringeThreshold: number;
  dehazeEnabled: boolean; dehazeStrength: number;
}

export interface PhotoStats {
  /** Mean luma 0..1 of the neutral preview. */
  meanLuma: number;
  p5: number; p50: number; p95: number;
  /** Fraction of pixels at/near white (luma > 0.98 or a channel >= 254). */
  highlightClip: number;
  /** Fraction of pixels at/near black (luma < 0.02). */
  shadowClip: number;
  meanR: number; meanG: number; meanB: number;
  /** Mean HSV saturation 0..1. */
  meanSaturation: number;
  samples: number;
}

/** Histogram statistics from raw RGBA pixels (canvas ImageData). */
export function statsFromPixels(px: Uint8ClampedArray): PhotoStats {
  const lumas: number[] = [];
  let sumL = 0, sumR = 0, sumG = 0, sumB = 0, sumSat = 0;
  let hi = 0, lo = 0, n = 0;
  for (let i = 0; i + 2 < px.length; i += 4) {
    const r = (px[i] ?? 0) / 255, g = (px[i + 1] ?? 0) / 255, b = (px[i + 2] ?? 0) / 255;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumas.push(luma);
    sumL += luma; sumR += r; sumG += g; sumB += b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    sumSat += mx > 0 ? (mx - mn) / mx : 0;
    if (luma > 0.98 || mx >= 254 / 255) hi++;
    if (luma < 0.02) lo++;
    n++;
  }
  const sorted = [...lumas].sort((a, b) => a - b);
  const pct = (q: number) =>
    sorted.length ? (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) : 0;
  const d = Math.max(1, n);
  return {
    meanLuma: sumL / d, p5: pct(0.05), p50: pct(0.5), p95: pct(0.95),
    highlightClip: hi / d, shadowClip: lo / d,
    meanR: sumR / d, meanG: sumG / d, meanB: sumB / d,
    meanSaturation: sumSat / d, samples: n,
  };
}

export interface OptimalProfileChoice {
  id: string; name: string; pp3: string; sliders: OptimalSliders;
}

export interface OptimalEditResult {
  baseProfileId: string;
  baseName: string;
  sliders: OptimalSliders;
  rationale: string[];
  warnings: string[];
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const round2 = (v: number) => Math.round(v * 100) / 100;
const pctText = (f: number) => `${(f * 100).toFixed(f < 0.01 ? 1 : 0)}%`;

/** Camera hint from the filename: Sony DSCxxxxx, Leica/Panasonic Lxxxxxxx. */
export function cameraHint(photoName: string): "sony" | "leica" | "unknown" {
  if (/^DSC\d/i.test(photoName)) return "sony";
  if (/^L\d{6,}/i.test(photoName)) return "leica";
  return "unknown";
}

function pp3RefBasename(pp3: string, key: string): string | null {
  for (const line of pp3.split("\n")) {
    const m = new RegExp(`^${key}\\s*=\\s*(.+)$`).exec(line.trim());
    if (!m) continue;
    let value = (m[1] ?? "").trim();
    if (!value || value === "(embedded)" || value === "(camera)" || value === "None") return null;
    if (value.startsWith("file:")) value = value.slice(5);
    return value.split(/[\\/]/).pop() ?? value;
  }
  return null;
}

/**
 * Choose the base profile: the Brighten variant matching the photo's
 * darkness and camera (a Leica DCP layer on a Sony file — or the
 * reverse — shifts color, so camera match outranks darkness tier).
 * Falls back to the current base when no Brighten profile exists.
 */
function chooseBase(
  stats: PhotoStats,
  photoName: string,
  profiles: OptimalProfileChoice[],
  currentBaseId: string,
): { profile: OptimalProfileChoice | null; notes: string[]; warnings: string[] } {
  const notes: string[] = [];
  const warnings: string[] = [];
  const camera = cameraHint(photoName);
  const brighten = profiles.filter((p) => /^brighten/i.test(p.name));
  if (!brighten.length) {
    const current = profiles.find((p) => p.id === currentBaseId) ?? null;
    notes.push(current
      ? `No Brighten profile in the library — keeping base ${current.name}.`
      : "No Brighten profile in the library — building on Neutral.");
    return { profile: current, notes, warnings };
  }
  const tier = stats.meanLuma < 0.16 ? "very dark" : stats.meanLuma < 0.3 ? "dark" : "normal";
  let best: OptimalProfileChoice | null = null;
  let bestScore = -Infinity;
  for (const p of brighten) {
    const name = p.name.toLowerCase();
    const isLeica = name.includes("leica");
    const isMorePlus = name.includes("more_plus") || name.includes("plus_shadow");
    const isMore = name.includes("more") && !isMorePlus;
    let score = 0;
    if (tier === "very dark") score += isMorePlus ? 4 : isMore ? 2 : 0;
    else if (tier === "dark") score += isMore ? 4 : isMorePlus ? 2 : 1;
    else score += !isMore && !isMorePlus ? 4 : isMore ? 1 : 0;
    if (name.includes("haldclut") || name.includes("hald_clut")) score += 1;
    if (camera === "sony") score += isLeica ? -6 : 3;
    else if (camera === "leica") score += isLeica ? 3 : -2;
    else if (p.id === currentBaseId) score += 1;
    if (score > bestScore) { bestScore = score; best = p; }
  }
  const chosen = best as OptimalProfileChoice;
  notes.push(
    `Base ${chosen.name}: mean luma ${stats.meanLuma.toFixed(2)} (${tier})` +
    (camera !== "unknown" ? `, ${camera === "sony" ? "Sony" : "Leica"} filename` : "") + ".",
  );
  const dcp = pp3RefBasename(chosen.pp3, "InputProfile");
  if (camera === "sony" && /leica/i.test(chosen.name)) {
    warnings.push(
      `⚠ ${chosen.name} carries a Leica camera profile${dcp ? ` (${dcp})` : ""} but ${photoName} ` +
      "looks like a Sony file — colors may shift. Load a Sony-matched Brighten variant to fix.",
    );
  } else if (camera === "leica" && dcp && /sony|zv-e10|ilce/i.test(dcp)) {
    warnings.push(
      `⚠ ${chosen.name} references ${dcp} but ${photoName} looks like a Leica file — ` +
      "check the camera profile before exporting.",
    );
  } else if (dcp) {
    notes.push(`Camera profile ${dcp} from the base profile.`);
  }
  const clut = pp3RefBasename(chosen.pp3, "ClutFilename");
  if (clut) notes.push(`HaldCLUT ${clut} from the base profile (your warm Lab look).`);
  return { profile: chosen, notes, warnings };
}

/**
 * The optimal-edit recipe for one photo, from its neutral-preview
 * statistics. Style target: warm documentary — mean luma lifted toward
 * ~0.44, deep but open blacks, saturated accents protected by vibrance
 * rather than flat saturation, highlights compressed before they clip.
 */
export function computeOptimalEdit(args: {
  stats: PhotoStats;
  photoName: string;
  profiles: OptimalProfileChoice[];
  currentBaseId: string;
  neutralSliders: OptimalSliders;
}): OptimalEditResult {
  const { stats, photoName } = args;
  const { profile, notes, warnings } = chooseBase(
    stats, photoName, args.profiles, args.currentBaseId,
  );
  const base: OptimalSliders = profile ? { ...profile.sliders } : { ...args.neutralSliders };
  const rationale: string[] = [...notes];
  const s: OptimalSliders = { ...base };
  const isRaw = /\.(arw|dng|cr2|cr3|nef|raf|orf|rw2|pef|srw)$/i.test(photoName);

  // Exposure: lift mean luma toward 0.44, tempered because the Brighten
  // curve already brightens, and capped when highlights are clipping.
  const target = 0.44;
  const rawEv = Math.log2(target / Math.max(0.02, stats.meanLuma));
  const temper = profile && /^brighten/i.test(profile.name) ? 0.8 : 0.9;
  const hlCap = stats.highlightClip > 0.05 ? 0.5
    : stats.highlightClip > 0.02 ? 0.9
    : stats.highlightClip > 0.005 ? 1.4 : 2.2;
  const ev = round2(clamp(rawEv * temper, -1.2, hlCap));
  s.autoLevels = false;
  s.exposure = round2(clamp(base.exposure + ev, -5, 12));
  rationale.push(
    `Mean luma ${stats.meanLuma.toFixed(2)} → exposure ${ev >= 0 ? "+" : ""}${ev.toFixed(2)} EV` +
    (rawEv * temper > hlCap
      ? ` (capped: ${pctText(stats.highlightClip)} of highlights already clipped)`
      : ` toward a ${target} documentary mean`) + ".",
  );

  // Highlights: compression scaled to clipping; reconstruction when real
  // clipping exists so blown areas regain color instead of going grey.
  const hlCompr = stats.highlightClip > 0.05 ? 75
    : stats.highlightClip > 0.02 ? 60
    : stats.highlightClip > 0.005 ? 40
    : ev > 0.8 ? 25 : 15;
  s.highlightCompr = Math.max(base.highlightCompr, hlCompr);
  if (s.hlComprThreshold === 0) s.hlComprThreshold = 50;
  rationale.push(
    `Highlights ${pctText(stats.highlightClip)} clipped, p95 ${stats.p95.toFixed(2)} → ` +
    `highlight compression ${s.highlightCompr}, threshold ${s.hlComprThreshold}.`,
  );
  if (stats.highlightClip > 0.01) {
    s.hrEnabled = true;
    if (!base.hrEnabled) s.hrMethod = "Blend";
    rationale.push(`Highlight reconstruction on (${s.hrMethod}) for the clipped areas.`);
  }
  if (stats.highlightClip > 0.08) {
    warnings.push(
      `⚠ ${pctText(stats.highlightClip)} of the frame is clipped white in the neutral preview; ` +
      "no edit recovers detail that was never recorded — consider a darker exposure next time.",
    );
  }

  // Shadows / black point: keep the Brighten black point (deep but open);
  // lift only when shadows are genuinely crushed.
  const shadowCompr = stats.shadowClip > 0.08 ? 45 : stats.shadowClip > 0.03 ? 30 : 15;
  s.shadowCompr = Math.max(base.shadowCompr, shadowCompr);
  if (!profile || base.black === 0) {
    s.black = stats.shadowClip > 0.06 ? -3500 : -2000;
  } else if (stats.shadowClip > 0.12 && s.black > -6000) {
    s.black -= 2000;
  }
  rationale.push(
    `Shadows ${pctText(stats.shadowClip)} crushed, p5 ${stats.p5.toFixed(2)} → ` +
    `shadow compression ${s.shadowCompr}, black ${s.black} (deep blacks, detail kept).`,
  );

  // Lightness / contrast from the tonal spread.
  const spread = stats.p95 - stats.p5;
  const lightnessDelta = stats.meanLuma < 0.2 ? 10
    : stats.meanLuma < 0.32 ? 6
    : stats.meanLuma > 0.58 ? -8
    : stats.meanLuma > 0.5 ? -3 : 3;
  s.brightness = clamp(Math.round(base.brightness + lightnessDelta), -100, 100);
  const contrastDelta = spread < 0.55 ? 18 : spread < 0.75 ? 10 : 4;
  s.contrast = clamp(Math.round(base.contrast + contrastDelta), -100, 100);
  rationale.push(
    `Tonal spread p5–p95 = ${spread.toFixed(2)} → lightness ${s.brightness >= 0 ? "+" : ""}${s.brightness}, ` +
    `contrast +${contrastDelta} for documentary depth.`,
  );

  // Color: saturation + vibrance for saturated accents without clipping
  // already-strong colors.
  const satDelta = stats.meanSaturation < 0.18 ? 14
    : stats.meanSaturation < 0.3 ? 8
    : stats.meanSaturation > 0.5 ? -4 : 5;
  s.saturation = clamp(Math.round(base.saturation + satDelta), -100, 100);
  s.vibrancePastels = Math.max(base.vibrancePastels, stats.meanSaturation < 0.25 ? 22 : 16);
  s.vibranceSaturated = Math.max(base.vibranceSaturated, 8);
  rationale.push(
    `Mean saturation ${stats.meanSaturation.toFixed(2)} → saturation ${satDelta >= 0 ? "+" : ""}${satDelta}, ` +
    `vibrance pastels +${s.vibrancePastels} / saturated +${s.vibranceSaturated} (warm accents, strong colors protected).`,
  );

  // White balance: only correct an extreme cast; a mild warm cast is the
  // house style, and camera WB usually knows the scene better.
  const rbRatio = stats.meanB > 0.01 ? stats.meanR / stats.meanB : 1;
  const greenExcess = stats.meanG / Math.max(0.01, (stats.meanR + stats.meanB) / 2);
  if (rbRatio > 1.5) {
    // Partial correction only: the remaining warmth is the house style,
    // and channel means include scene content (wood, tungsten), not
    // just illuminant cast.
    s.wbEnabled = true;
    s.temperature = rbRatio > 2.2 ? 5000 : 5200;
    s.green = greenExcess > 1.12 ? 0.92 : 1;
    rationale.push(
      `Strong warm cast (R/B ${rbRatio.toFixed(2)}) → WB ${s.temperature}K, tint ${s.green.toFixed(2)} ` +
      "(partial correction — warmth kept).",
    );
  } else if (rbRatio < 0.75) {
    s.wbEnabled = true;
    s.temperature = 6200;
    s.green = greenExcess > 1.12 ? 0.92 : 1;
    rationale.push(
      `Cool/blue cast (R/B ${rbRatio.toFixed(2)}) → WB 6200K, tint ${s.green.toFixed(2)} for your warm look.`,
    );
  } else {
    rationale.push(
      `Cast R/B ${rbRatio.toFixed(2)} is within your warm documentary range — camera/profile WB kept.`,
    );
  }

  // Shadows/Highlights tool when both ends are under pressure.
  if (stats.highlightClip > 0.01 && stats.shadowClip > 0.02) {
    s.shEnabled = true;
    s.shHighlights = -30;
    s.shShadows = 25;
    s.shHighlightWidth = 70;
    s.shShadowWidth = 30;
    rationale.push("Both ends clipped → Shadows/Highlights −30 / +25 to hold the range.");
  }

  // Detail: deconvolution sharpening, local contrast pop, gentle NR on
  // dark (likely high-ISO) frames, dehaze on flat bright ones.
  s.sharpenEnabled = true;
  s.sharpenAmount = clamp(Math.max(base.sharpenAmount, isRaw ? 60 : 45), 0, 80);
  s.localContrastEnabled = true;
  s.localContrastAmount = Math.max(base.localContrastAmount, 12);
  if (s.localContrastRadius === 0) s.localContrastRadius = 50;
  rationale.push(
    `Sharpening (RL deconvolution) ${s.sharpenAmount}, local contrast +${s.localContrastAmount}` +
    (isRaw ? " for RAW detail." : " — gentle, this is a JPEG."),
  );
  if (stats.meanLuma < 0.18) {
    s.nrEnabled = true;
    s.nrLuma = Math.max(base.nrLuma, 12);
    s.nrChroma = Math.max(base.nrChroma, 18);
    rationale.push("Dark frame (likely high ISO) → noise reduction luma 12 / chroma 18.");
  }
  if (spread < 0.45 && stats.meanLuma > 0.35) {
    s.dehazeEnabled = true;
    s.dehazeStrength = Math.max(base.dehazeStrength, 25);
    rationale.push("Flat, bright histogram → haze removal 25 for clarity.");
  }
  s.clipOOG = true;

  return {
    baseProfileId: profile?.id ?? "",
    baseName: profile?.name ?? "Neutral",
    sliders: s,
    rationale,
    warnings,
  };
}

/** Per-photo sidecar layer (last), mirroring the server's sidecarPp3. */
export function sidecarLayer(
  sliders: OptimalSliders,
  tweakExposure: number,
  tweakTemp: number | null,
): string {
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
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

/**
 * Explicit core sections for a Neutral-base export, so the file is a
 * complete profile on its own rather than a partial layer relying on
 * desktop defaults for the main tools.
 */
export function coreSlidersPp3(s: OptimalSliders): string {
  const parts = [
    `[Exposure]\nAuto=${s.autoLevels}\nCompensation=${Number(s.exposure.toFixed(4))}\n` +
    `Brightness=${Math.round(s.brightness)}\nContrast=${Math.round(s.contrast)}\n` +
    `Saturation=${Math.round(s.saturation)}\nBlack=${Math.round(s.black)}\n` +
    `HighlightCompr=${Math.round(s.highlightCompr)}\n` +
    `HighlightComprThreshold=${Math.round(s.hlComprThreshold)}\n` +
    `ShadowCompr=${Math.round(s.shadowCompr)}\nClampOOG=${s.clipOOG}\n` +
    `CurveMode=${s.curveMode}\nCurveMode2=${s.curveMode2}`,
    `[Vibrance]\nEnabled=true\nPastels=${Math.round(s.vibrancePastels)}\nSaturated=${Math.round(s.vibranceSaturated)}`,
    s.wbEnabled
      ? `[White Balance]\nEnabled=true\nSetting=Custom\nTemperature=${Math.round(s.temperature)}\nGreen=${s.green}`
      : "[White Balance]\nEnabled=false",
    s.sharpenEnabled
      ? `[Sharpening]\nEnabled=true\nMethod=deconv\nDeconvRadius=0.75\nDeconvAmount=${Math.round(s.sharpenAmount)}\nDeconvDamping=20\nDeconvIterations=30`
      : "[Sharpening]\nEnabled=false",
  ];
  return `${parts.join("\n\n")}\n`;
}

const PATH_VALUE = /^(file:)?([A-Za-z]:[\\/]|\\\\|\/|~\/)/;
const FILE_VALUE = /\.(dcp|icc|icm|tif|tiff|png|jpe?g)$/i;

/**
 * Rewrite a PP3 value that points at a file by path to the bare
 * filename, so desktop RawTherapee on Windows resolves it from the
 * owner's Camera_Profiles / profile folders instead of a Linux temp
 * path that does not exist there. Non-path values pass through.
 */
export function sanitizePp3Value(value: string): string {
  const v = value.trim();
  if (!v || v === "(embedded)" || v === "(camera)" || v === "None") return v;
  const bare = v.startsWith("file:") ? v.slice(5) : v;
  if (PATH_VALUE.test(v) || (bare.includes("/") || bare.includes("\\")) && FILE_VALUE.test(bare)) {
    return bare.split(/[\\/]/).pop() ?? bare;
  }
  return v;
}

/**
 * Merge PP3 layers (base profile → adjustment → per-photo sidecar)
 * into one complete profile for desktop RawTherapee 5.12 on Windows:
 * later layers replace earlier keys, section/key order is preserved,
 * [Version] is guaranteed sane, and every file reference is rewritten
 * to its bare filename. No /tmp, /home, or drive paths survive.
 */
export function mergePp3ForWindows(layers: string[]): string {
  const sectionOrder: string[] = [];
  const sections = new Map<string, { order: string[]; values: Map<string, string> }>();
  const section = (name: string) => {
    let sec = sections.get(name);
    if (!sec) {
      sec = { order: [], values: new Map() };
      sections.set(name, sec);
      sectionOrder.push(name);
    }
    return sec;
  };
  for (const layer of layers) {
    if (!layer.trim()) continue;
    let current: { order: string[]; values: Map<string, string> } | null = null;
    for (const rawLine of layer.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(";") || line.startsWith("#")) continue;
      const header = /^\[(.+)\]$/.exec(line);
      if (header) {
        current = section((header[1] ?? "").trim());
        continue;
      }
      const eqAt = line.indexOf("=");
      if (!current || eqAt <= 0) continue;
      const key = line.slice(0, eqAt).trim();
      const value = sanitizePp3Value(line.slice(eqAt + 1));
      // Drop anything still carrying a machine-specific path.
      if (/(^|[=:\s])(\/tmp\/|\/home\/|[A-Za-z]:\\)/.test(value)) continue;
      if (!current.values.has(key)) current.order.push(key);
      current.values.set(key, value);
    }
  }
  // [Version] first, sane for desktop 5.12; keep the profile's own pair
  // when it has one (his files load as-is), fill only what is missing.
  const version = section("Version");
  if (!version.values.has("AppVersion")) {
    version.order.unshift("AppVersion");
    version.values.set("AppVersion", "5.12");
  }
  if (!version.values.has("Version")) {
    version.order.push("Version");
    version.values.set("Version", "349");
  }
  const ordered = ["Version", ...sectionOrder.filter((n) => n !== "Version")];
  const out: string[] = [];
  for (const name of ordered) {
    const sec = sections.get(name);
    if (!sec || sec.order.length === 0) continue;
    out.push(`[${name}]`);
    for (const key of sec.order) out.push(`${key}=${sec.values.get(key) ?? ""}`);
    out.push("");
  }
  // Windows line endings, matching files desktop RawTherapee writes there.
  return `${out.join("\r\n").trimEnd()}\r\n`;
}

/** Export filename: <photo>_muse-optimal.pp3 */
export function windowsPp3Filename(photoName: string): string {
  const base = photoName.replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "-") || "photo";
  return `${base}_muse-optimal.pp3`;
}
