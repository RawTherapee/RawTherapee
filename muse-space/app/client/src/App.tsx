// RawTherapee Batch Editor — private, owner-only.
// Layout mirrors desktop RawTherapee 5.12 (owner's Windows UI): dark grey,
// left vertical tab strip (File Browser / Queue / Editor), Places/Folders +
// thumbnail grid + Batch Edit panel, canvas + filmstrip + Processing
// Profiles (histogram header, Exposure tools, History/Snapshots), Queue with Output
// Location / File Format. Controls map to real PP3 parameters rendered by
// the fork-compiled rawtherapee-cli bundle inside this Space; tools not yet
// wired are visibly disabled. Originals are never modified.

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, bytesToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import {
  BRIDGE_EXPORT_MAX_BYTES, BridgeJobLines, CloudDriveDialog,
  CloudDrivePanel, CloudHelpDialog,
} from "./cloudDrive";
import {
  canRedo, canUndo, canonicalJson, commitStep, currentStep, emptyHistory,
  moveToStep, type EditHistory,
} from "./editHistory";
import {
  computeOptimalEdit, coreSlidersPp3, mergePp3ForWindows, sidecarLayer,
  statsFromPixels, windowsPp3Filename, type PhotoStats,
} from "./optimalEdit";
import {
  aiJobBanner, isAiBannerDismissed, renderCaptionPhoto,
} from "./aiMode";
import {
  CompareErrorBoundary, CompareFallback, CompareSlider,
  resolveComparePairSafe,
} from "./compareSlider";
import {
  AI_SCENARIOS, aiResultName, aiScenario, type AiStrength,
} from "../../server/src/aiScenarios";

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
type Photo = State["photos"][number];
type Profile = State["profiles"][number];
type Sliders = State["sliders"];
type QueueSettings = State["queueSettings"];
type CloudDrive = State["cloudDrive"];
type Tab = "browser" | "queue" | "editor";

/** One undoable recipe state: base profile + every tool value + tweaks. */
interface RecipeSnapshot {
  baseProfileId: string;
  sliders: Sliders;
  tweaks: Record<string, { exposure: number; temp: number | null }>;
}

const TOOL_LABELS: Partial<Record<keyof Sliders, string>> = {
  exposure: "Exposure compensation", brightness: "Lightness", contrast: "Contrast",
  saturation: "Saturation", highlightCompr: "Highlight compression",
  shadowCompr: "Shadow compression", vibrancePastels: "Vibrance pastels",
  vibranceSaturated: "Vibrance saturated", wbEnabled: "White Balance",
  temperature: "WB temperature", green: "WB tint", sharpenAmount: "Sharpening amount",
  clipOOG: "Clip out-of-gamut", autoLevels: "Auto Levels", clipPercent: "Auto Levels clip",
  hrEnabled: "Highlight reconstruction", hrMethod: "Highlight reconstruction method",
  hrBlur: "Highlight reconstruction blur", hrGain: "Highlight reconstruction gain",
  black: "Black", hlComprThreshold: "Highlight compression threshold",
  curveMode: "Tone curve 1", curveMode2: "Tone curve 2",
  shEnabled: "Shadows/Highlights", shHighlights: "Highlights",
  shHighlightWidth: "Highlights tonal width", shShadows: "Shadows",
  shShadowWidth: "Shadows tonal width", shLab: "Shadows/Highlights color space",
  sharpenEnabled: "Sharpening", localContrastEnabled: "Local Contrast",
  localContrastAmount: "Local Contrast amount", localContrastRadius: "Local Contrast radius",
  microEnabled: "Microcontrast", microStrength: "Microcontrast strength",
  microContrast: "Microcontrast contrast", microUniformity: "Microcontrast uniformity",
  impulseEnabled: "Impulse Noise Reduction", impulseThreshold: "Impulse threshold",
  nrEnabled: "Noise Reduction", nrLuma: "NR luminance", nrChroma: "NR chrominance",
  defringeEnabled: "Defringe", defringeRadius: "Defringe radius",
  defringeThreshold: "Defringe threshold", dehazeEnabled: "Haze Removal",
  dehazeStrength: "Haze Removal strength",
};

/** History-step label for a tool patch, e.g. "Exposure compensation +0.50". */
function patchLabel(patch: Partial<Sliders>): string {
  const keys = Object.keys(patch) as Array<keyof Sliders>;
  if (keys.length === 1) {
    const key = keys[0] as keyof Sliders;
    const name = TOOL_LABELS[key] ?? key;
    const value = patch[key];
    if (typeof value === "number") {
      const shown = Number.isInteger(value) ? String(value) : value.toFixed(2);
      return `${name} ${value > 0 ? "+" : ""}${shown}`;
    }
    if (typeof value === "boolean") return `${name} ${value ? "on" : "off"}`;
    return `${name}: ${String(value)}`;
  }
  if (keys.length <= 3) return keys.map((k) => TOOL_LABELS[k] ?? k).join(" + ");
  return "Tool reset";
}

const CHUNK = 1024 * 1024;
const PHOTO_ACCEPT =
  ".arw,.dng,.cr2,.cr3,.nef,.raf,.orf,.rw2,.pef,.srw,.jpg,.jpeg,.tif,.tiff,.png";
const COLOR_LABELS = ["", "red", "yellow", "green", "blue", "purple"] as const;
const LABEL_HEX: Record<string, string> = {
  red: "#d9534f", yellow: "#e8c33d", green: "#5cb85c", blue: "#4a90d9", purple: "#9b59b6",
};

async function blobChunks(blob: Blob): Promise<string[]> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const out: string[] = [];
  for (let off = 0; off < buf.length; off += CHUNK) {
    out.push(bytesToBase64(buf.subarray(off, off + CHUNK)));
  }
  return out.length ? out : [""];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) crc = (CRC_TABLE[(crc ^ b) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function makeZip(files: Array<{ name: string; blob: Blob }>): Promise<Blob> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer());
    const nameBytes = encoder.encode(f.name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob(
    [...chunks, ...central, new Uint8Array(end.buffer)] as BlobPart[],
    { type: "application/zip" },
  );
}

/** Neutral tool values (mirror of the server schema defaults). */
const NEUTRAL_SLIDERS: Sliders = {
  exposure: 0, brightness: 0, contrast: 0, saturation: 0,
  highlightCompr: 0, shadowCompr: 0, vibrancePastels: 0, vibranceSaturated: 0,
  wbEnabled: false, temperature: 5500, green: 1, sharpenAmount: 0,
  clipOOG: false, autoLevels: false, clipPercent: 0.02,
  hrEnabled: false, hrMethod: "InpaintOpposed", hrBlur: 0, hrGain: 1,
  black: 0, hlComprThreshold: 0, curveMode: "Standard", curveMode2: "Standard",
  shEnabled: false, shHighlights: 0, shHighlightWidth: 70,
  shShadows: 0, shShadowWidth: 30, shLab: false,
  sharpenEnabled: true,
  localContrastEnabled: false, localContrastAmount: 0, localContrastRadius: 50,
  microEnabled: false, microStrength: 20, microContrast: 10, microUniformity: 50,
  impulseEnabled: false, impulseThreshold: 50,
  nrEnabled: false, nrLuma: 0, nrChroma: 0,
  defringeEnabled: false, defringeRadius: 2, defringeThreshold: 13,
  dehazeEnabled: false, dehazeStrength: 50,
};

/**
 * Mirror of the server's adjustment layer: only tool values that differ
 * from the baseline (the base profile's own values, or neutral) are
 * written over the base profile. Used for the live PP3 display; the
 * server recomputes the same layer at render time.
 */
function slidersAdjustmentPp3(s: Sliders, baseline: Sliders = NEUTRAL_SLIDERS): string {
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

/** Parse the tool-covered keys out of a pasted PP3 over current values. */
function pp3ToSliders(pp3: string, base: Sliders): Sliders {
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

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const btn =
  "rounded border border-[var(--border)] bg-[var(--panel)] px-2.5 py-1 text-sm text-[var(--text)] hover:bg-[#5a5a5a] disabled:opacity-50";
const btnPrimary =
  "rounded border border-[#2f6db3] bg-[var(--accent)] px-2.5 py-1 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50";
const inputCls =
  "rounded border border-[var(--border)] bg-[var(--surface2)] px-2 py-1 text-sm text-[var(--text)]";
const dimCls = "text-xs text-[var(--dim)]";
const panelCls = "border border-[var(--border)] bg-[var(--surface)]";
const panelHeadCls =
  "border-b border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs font-semibold text-[var(--text)]";

/** RawTherapee slider row: label, slider with blue fill, numeric entry, +/- steppers. */
function RtSlider(props: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  decimals?: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const decimals = props.decimals ?? (props.step < 1 ? 2 : 0);
  const clamp = (v: number) => Math.min(props.max, Math.max(props.min, v));
  const fill = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <div className="py-0.5">
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--text)]">{props.label}</span>
        <input
          className="mono w-16 rounded border border-[var(--border)] bg-[var(--surface2)] px-1 py-0 text-right text-xs text-[var(--text)]"
          aria-label={`${props.label} value`}
          inputMode="decimal"
          disabled={props.disabled}
          value={props.value.toFixed(decimals)}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) props.onChange(clamp(v));
          }}
        />
        <button type="button" className="px-1 text-xs text-[var(--dim)]" aria-label={`Decrease ${props.label}`}
          disabled={props.disabled}
          onClick={() => props.onChange(clamp(props.value - props.step))}>−</button>
        <button type="button" className="px-1 text-xs text-[var(--dim)]" aria-label={`Increase ${props.label}`}
          disabled={props.disabled}
          onClick={() => props.onChange(clamp(props.value + props.step))}>+</button>
      </div>
      <input
        type="range" className="rt-slider"
        style={{ "--fill": `${fill}%` } as CSSProperties}
        aria-label={props.label}
        min={props.min} max={props.max} step={props.step} value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
    </div>
  );
}

/** Collapsible RawTherapee tool section with enable checkbox + reset. */
function Tool(props: {
  title: string;
  enabled?: boolean;
  onEnabled?: (v: boolean) => void;
  onReset?: () => void;
  disabledNote?: string;
  defaultOpen?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const disabled = props.disabledNote !== undefined;
  return (
    <div className="border-b border-[var(--border)]">
      <div className="flex items-center gap-1 bg-[var(--panel)] px-2 py-1">
        {props.onEnabled ? (
          <input type="checkbox" checked={props.enabled ?? false}
            aria-label={`Enable ${props.title}`}
            onChange={(e) => props.onEnabled?.(e.target.checked)} />
        ) : (
          <span className="w-3.5" aria-hidden />
        )}
        <button type="button"
          className={`flex-1 text-left text-xs font-semibold ${disabled ? "text-[var(--dim)]" : "text-[var(--text)]"}`}
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} ${props.title}`}
          onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"} {props.title}
          {disabled && <span className="ml-2 font-normal text-[var(--dim)]">not wired yet</span>}
        </button>
        {props.onReset && !disabled && (
          <button type="button" className="px-1 text-xs text-[var(--dim)]"
            aria-label={`Reset ${props.title}`} onClick={props.onReset}>⟲</button>
        )}
      </div>
      {open && (
        <div className="px-2 py-1">
          {disabled ? <p className={dimCls}>{props.disabledNote}</p> : props.children}
        </div>
      )}
    </div>
  );
}

function Histogram({ src }: { src: string | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    if (!src) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#262626";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }
    const img = new Image();
    img.onload = () => {
      try {
        const off = document.createElement("canvas");
        off.width = 128; off.height = 128;
        const octx = off.getContext("2d");
        const ctx = canvas.getContext("2d");
        if (!octx || !ctx) return;
        octx.drawImage(img, 0, 0, 128, 128);
        const px = octx.getImageData(0, 0, 128, 128).data;
        const bins = [new Array(64).fill(0), new Array(64).fill(0), new Array(64).fill(0)] as number[][];
        for (let i = 0; i < px.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            const bin = Math.min(63, Math.floor((px[i + c] ?? 0) / 4));
            const row = bins[c];
            if (row) row[bin] = (row[bin] ?? 0) + 1;
          }
        }
        const max = Math.max(1, ...bins.flat());
        ctx.fillStyle = "#262626";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const colors = ["rgba(230,80,80,0.75)", "rgba(90,200,90,0.75)", "rgba(90,140,230,0.75)"];
        bins.forEach((row, c) => {
          ctx.fillStyle = colors[c] ?? "#888";
          row.forEach((v, i) => {
            const h = Math.sqrt(v / max) * canvas.height;
            ctx.fillRect((i / 64) * canvas.width, canvas.height - h, canvas.width / 64, h);
          });
        });
      } catch { /* preview unavailable */ }
    };
    img.src = src;
  }, [src]);
  return (
    <canvas ref={ref} width={220} height={72}
      className="h-14 w-full border border-[var(--border)] bg-[var(--canvas)]"
      aria-label="RGB histogram of the selected preview" role="img" />
  );
}

/** Histogram statistics of a preview image, sampled on a 256px canvas. */
function loadPreviewStats(src: string): Promise<PhotoStats> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight, 1));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas is unavailable in this browser.");
        ctx.drawImage(img, 0, 0, w, h);
        resolve(statsFromPixels(ctx.getImageData(0, 0, w, h).data));
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    };
    img.onerror = () => reject(new Error("The preview image could not be loaded for analysis."));
    img.src = src;
  });
}

export function App() {
  const queryClient = useQueryClient();
  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d) return false;
      const active =
        d.renders.some((r) => r.status === "queued" || r.status === "running") ||
        d.bridgeJobs.some((j) => j.status === "pending" || j.status === "staging") ||
        d.aiJobs.some((j) => j.status === "pending");
      return active ? 3000 : false;
    },
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["state"] });
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const data = state.data;

  // Announce Cloud Drive bridge completion once per job; the polling
  // refetch that delivered the finished status also refreshes the
  // photo grid / exports list, so imported photos just appear.
  const bridgeStatusRef = useRef(new Map<string, string>());
  useEffect(() => {
    if (!data) return;
    for (const j of data.bridgeJobs) {
      const prev = bridgeStatusRef.current.get(j.id);
      bridgeStatusRef.current.set(j.id, j.status);
      if (prev && prev !== j.status && (j.status === "done" || j.status === "failed")) {
        if (j.status === "done") {
          setNotice(j.detail || (j.kind === "import"
            ? `Import from "${j.driveName}" finished.`
            : j.kind === "browse"
              ? `Listed "${j.driveName}" — open Muse Cloud Drive to pick files.`
              : `Exports saved to "${j.driveName}".`));
        } else {
          setError(j.detail || `Cloud Drive ${j.kind} failed.`);
        }
      }
    }
  }, [data]);

  const [tab, setTab] = useState<Tab>("browser");
  const [selectedId, setSelectedId] = useState<string>("");
  const [sort, setSort] = useState<"name" | "date" | "rank">("date");
  const [filter, setFilter] = useState<"all" | "approved" | "rejected">("all");
  const [rankFilter, setRankFilter] = useState(0);
  const [labelFilter, setLabelFilter] = useState("");
  const [showBefore, setShowBefore] = useState(false);
  const [zoom100, setZoom100] = useState(false);
  // Compare wipe on the Editor canvas. Stays on across photo changes;
  // the handle recenters to 50% for each newly selected photo.
  const [compareOn, setCompareOn] = useState(false);
  const [comparePercent, setComparePercent] = useState(50);
  useEffect(() => { setComparePercent(50); }, [selectedId]);
  const [showProfiles, setShowProfiles] = useState(false);
  const [showCloudDrive, setShowCloudDrive] = useState(false);
  const [showCloudHelp, setShowCloudHelp] = useState(false);
  // Photo delete / multi-select (File Browser cards + Editor toolbar).
  const [selectMode, setSelectMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<Photo[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [expandedLabelId, setExpandedLabelId] = useState("");

  // While the Cloud Drive dialog is open, poll state every 3 s so a
  // bridge job's pending -> done/failed transition (and imported
  // photos) appear in the dialog and File Browser without a manual
  // reload — even if the job was started elsewhere or the post-start
  // refetch raced the job row. The refetchInterval above covers the
  // dialog-closed case while a job is pending.
  useEffect(() => {
    if (!showCloudDrive) return;
    const t = window.setInterval(() => { void invalidate(); }, 3000);
    return () => window.clearInterval(t);
    // invalidate is stable enough (queryClient-bound); dialog open is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCloudDrive]);
  const [queueOverride, setQueueOverride] = useState(false);

  const [sliders, setSliders] = useState<Sliders | null>(null);
  const [seriesName, setSeriesName] = useState<string | null>(null);
  const [baseProfileId, setBaseProfileId] = useState<string | null>(null);
  const [queueSettings, setQueueSettings] = useState<QueueSettings | null>(null);
  const dirtyRef = useRef(false);
  const queueDirtyRef = useRef(false);

  // --- Undo/redo history -------------------------------------------------
  // Desktop RawTherapee style: every discrete edit is one History step
  // (profile load, tool change, per-photo sidecar, snapshot). A slider
  // drag is coalesced into a single step when it settles (the same
  // debounce that saves + re-renders), never one step per tick. Undo/redo
  // restores the step's recipe, saves it, and re-renders the fast preview.
  const [history, setHistory] = useState<EditHistory<RecipeSnapshot>>(emptyHistory);
  const historyRef = useRef(history);
  const pendingBurstRef = useRef<{
    sig: string; label: string; snapshot: RecipeSnapshot;
  } | null>(null);
  const pendingExternalLabelRef = useRef<{ label: string; at: number } | null>(null);
  const historyScrolledToRef = useRef(-1);
  const dataRef = useRef(data);
  dataRef.current = data;

  const tweaksFromPhotos = (photos: Photo[] | undefined) =>
    Object.fromEntries((photos ?? []).map((p) => [
      p.id, { exposure: p.tweakExposure, temp: p.tweakTemp },
    ]));
  const makeSnapshot = (
    nextBaseProfileId: string,
    nextSliders: Sliders,
    tweakOverride?: RecipeSnapshot["tweaks"],
  ): RecipeSnapshot => ({
    baseProfileId: nextBaseProfileId,
    sliders: nextSliders,
    tweaks: { ...tweaksFromPhotos(dataRef.current?.photos), ...tweakOverride },
  });
  const recordStep = (label: string, snapshot: RecipeSnapshot) => {
    const next = commitStep(historyRef.current, label, snapshot,
      (a, b) => canonicalJson(a) === canonicalJson(b));
    if (next !== historyRef.current) {
      historyRef.current = next;
      setHistory(next);
    }
  };
  /** Settle a coalesced slider drag / tool burst into one History step. */
  const flushBurst = () => {
    const pending = pendingBurstRef.current;
    if (!pending) return;
    pendingBurstRef.current = null;
    recordStep(pending.label, pending.snapshot);
  };

  useEffect(() => {
    if (data && !dirtyRef.current) {
      setSliders(data.sliders);
      setSeriesName(data.seriesName);
      setBaseProfileId(data.baseProfileId);
    }
    if (data && !data.denied) {
      const incoming: RecipeSnapshot = {
        baseProfileId: data.baseProfileId,
        sliders: data.sliders,
        tweaks: tweaksFromPhotos(data.photos),
      };
      if (historyRef.current.index < 0) {
        const prof = data.profiles.find((p) => p.id === data.baseProfileId);
        recordStep(prof ? prof.name : "Neutral recipe", incoming);
      } else if (!dirtyRef.current) {
        // A recipe change that arrived from outside the tools (snapshot
        // applied, or Muse tuning via actions) becomes its own step so it
        // can be undone too. Compare leniently: photos added/removed since
        // the current step must not look like a recipe change.
        const cur = currentStep(historyRef.current);
        const sameRecipe = cur !== undefined &&
          cur.state.baseProfileId === incoming.baseProfileId &&
          canonicalJson(cur.state.sliders) === canonicalJson(incoming.sliders) &&
          Object.entries(cur.state.tweaks).every(([id, t]) => {
            const now = incoming.tweaks[id];
            return !now || (now.exposure === t.exposure && now.temp === t.temp);
          });
        if (cur && !sameRecipe) {
          const pending = pendingExternalLabelRef.current;
          const label = pending && Date.now() - pending.at < 30_000
            ? pending.label : "Recipe updated";
          pendingExternalLabelRef.current = null;
          recordStep(label, incoming);
        }
      }
    }
    if (data && !queueDirtyRef.current) setQueueSettings(data.queueSettings);
    if (data && data.photos.length && !data.photos.some((p) => p.id === selectedId)) {
      setSelectedId(data.photos[0]?.id ?? "");
    }
  }, [data, selectedId]);

  // --- Immediate recipe application -------------------------------------
  // Desktop RawTherapee applies a processing profile (and every tool
  // change) to the current image at once. Selecting a profile or moving
  // a slider therefore saves the recipe and queues an after-preview of
  // the selected photo; the queue driver below renders previews even
  // when the export queue's Auto-start is off. Saves are serialized so
  // rapid profile switching cannot persist out of order, and a queued
  // preview is superseded server-side by the newest recipe.
  const [applying, setApplying] = useState(false);
  const applyChainRef = useRef<Promise<void>>(Promise.resolve());
  const debounceRef = useRef<number | null>(null);
  const recipeRef = useRef({ sliders, seriesName, baseProfileId, selectedId });
  recipeRef.current = { sliders, seriesName, baseProfileId, selectedId };

  const saveAndRenderPreview = (next: {
    baseProfileId: string;
    sliders: Sliders;
    seriesName: string;
    photoId: string;
    label: string;
    /** Per-photo sidecar values to restore (undo/redo), applied in-chain
     *  before the preview is queued so it renders the restored state. */
    tweaks?: Array<{ photoId: string; tweakExposure: number; tweakTemp: number | null }>;
  }): Promise<void> => {
    setApplying(true);
    applyChainRef.current = applyChainRef.current.then(async () => {
      try {
        await api.setSeries({
          seriesName: next.seriesName,
          baseProfileId: next.baseProfileId,
          sliders: next.sliders,
        });
        for (const t of next.tweaks ?? []) {
          await api.updatePhoto({
            photoId: t.photoId, tweakExposure: t.tweakExposure, tweakTemp: t.tweakTemp,
          });
        }
        // Only clear the dirty flag if nothing newer is unsaved.
        if (
          recipeRef.current.sliders === next.sliders &&
          recipeRef.current.baseProfileId === next.baseProfileId
        ) {
          dirtyRef.current = false;
        }
        if (next.photoId) {
          await api.queueRenders({
            photoIds: [next.photoId], kind: "preview-after",
            format: "jpeg", quality: 92,
          });
          setNotice(`${next.label} — rendering preview…`);
        } else {
          setNotice(`${next.label} saved.`);
        }
        await invalidate();
      } catch (e) {
        fail(e);
      } finally {
        setApplying(false);
      }
    });
    return applyChainRef.current;
  };

  const scheduleRecipeApply = () => {
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      flushBurst();
      const r = recipeRef.current;
      if (!r.sliders) return;
      void saveAndRenderPreview({
        baseProfileId: r.baseProfileId ?? "",
        sliders: r.sliders,
        seriesName: r.seriesName ?? "",
        photoId: r.selectedId || (data?.photos[0]?.id ?? ""),
        label: "Recipe updated",
      });
    }, 700);
  };

  /** Load a processing profile (or Neutral) and render it immediately. */
  const applyProfile = (id: string) => {
    const prof = data?.profiles.find((x) => x.id === id);
    const nextSliders = prof ? prof.sliders : NEUTRAL_SLIDERS;
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    flushBurst();
    recordStep(prof ? prof.name : "Neutral", makeSnapshot(id, nextSliders));
    dirtyRef.current = true;
    setBaseProfileId(id);
    setSliders(nextSliders);
    setShowBefore(false);
    setTab("editor");
    setNotice(prof
      ? `Applying ${prof.name} — rendering preview…`
      : "Applying Neutral — rendering preview…");
    void saveAndRenderPreview({
      baseProfileId: id,
      sliders: nextSliders,
      seriesName: seriesName ?? data?.seriesName ?? "",
      photoId: selectedId || (data?.photos[0]?.id ?? ""),
      label: prof ? prof.name : "Neutral",
    });
  };

  // --- Muse: Optimal edit + Windows PP3 export ---------------------------
  // Fourth edit option beside profile load / manual sliders / snapshots:
  // analyze the selected photo's neutral preview, pick the Brighten base
  // + computed tool values (see optimalEdit.ts), apply as ONE History
  // step, and export the merged recipe as a .pp3 desktop RawTherapee
  // 5.12 on Windows can load. Status and errors render inline in the
  // Processing Profiles panel, never silently.
  const [optimalBusy, setOptimalBusy] = useState(false);
  const [optimalInfo, setOptimalInfo] = useState<{
    photoName: string; rationale: string[]; warnings: string[];
  } | null>(null);
  const [optimalError, setOptimalError] = useState("");
  const [pp3Note, setPp3Note] = useState("");

  const applyOptimalEdit = async () => {
    setOptimalError("");
    setPp3Note("");
    const photo = dataRef.current?.photos.find((p) => p.id === selectedId)
      ?? dataRef.current?.photos[0];
    if (!photo || !sliders) {
      setOptimalError("Add and select a photo first, then Muse can determine its optimal edit.");
      return;
    }
    const src = photo.beforeUrl ?? photo.afterUrl;
    if (!src) {
      setOptimalError(
        `No preview of ${photo.name} to analyze yet — rendering the neutral preview now; ` +
        "tap Muse: Optimal edit again when it appears.",
      );
      queue.mutate({ photoIds: [photo.id], kind: "preview-before" });
      return;
    }
    setOptimalBusy(true);
    try {
      const stats = await loadPreviewStats(src);
      const result = computeOptimalEdit({
        stats,
        photoName: photo.name,
        profiles: (dataRef.current?.profiles ?? []).map((p) => ({
          id: p.id, name: p.name, pp3: p.pp3, sliders: p.sliders,
        })),
        currentBaseId: baseProfileId ?? "",
        neutralSliders: NEUTRAL_SLIDERS,
      });
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      flushBurst();
      const snapshot = makeSnapshot(result.baseProfileId, result.sliders);
      const cur = currentStep(historyRef.current);
      const alreadyOptimal = cur !== undefined &&
        canonicalJson(cur.state) === canonicalJson(snapshot);
      recordStep("Muse: Optimal edit", snapshot);
      dirtyRef.current = true;
      setBaseProfileId(result.baseProfileId);
      setSliders(result.sliders);
      setShowBefore(false);
      setSelectedId(photo.id);
      setOptimalInfo({
        photoName: photo.name,
        rationale: result.rationale,
        warnings: result.warnings,
      });
      setNotice(alreadyOptimal
        ? "Muse: Optimal edit — the current recipe already matches; re-rendering preview…"
        : "Muse: Optimal edit applied — rendering preview… Undo compares it with your previous edit.");
      void saveAndRenderPreview({
        baseProfileId: result.baseProfileId,
        sliders: result.sliders,
        seriesName: seriesName ?? dataRef.current?.seriesName ?? "",
        photoId: photo.id,
        label: "Muse: Optimal edit",
      });
    } catch (e) {
      setOptimalError(
        `Muse could not analyze ${photo.name}: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setOptimalBusy(false);
    }
  };

  /** Merged full PP3 for the selected photo's current recipe, Windows-ready. */
  const buildWindowsPp3 = (): { text: string; filename: string } | null => {
    const photo = dataRef.current?.photos.find((p) => p.id === selectedId)
      ?? dataRef.current?.photos[0];
    if (!photo || !sliders) {
      setOptimalError("Add and select a photo first — the PP3 export is per photo.");
      return null;
    }
    const base = dataRef.current?.profiles.find((p) => p.id === (baseProfileId ?? ""));
    const adjustment = slidersAdjustmentPp3(sliders, base?.sliders ?? NEUTRAL_SLIDERS);
    const text = mergePp3ForWindows([
      base?.pp3 ?? "",
      adjustment,
      // Neutral base: explicit core sections make the file complete alone.
      base ? "" : coreSlidersPp3(sliders),
      sidecarLayer(sliders, photo.tweakExposure, photo.tweakTemp),
    ]);
    return { text, filename: windowsPp3Filename(photo.name) };
  };

  const exportPp3ForWindows = () => {
    setOptimalError("");
    const built = buildWindowsPp3();
    if (!built) return;
    const url = URL.createObjectURL(
      new Blob([built.text], { type: "text/plain;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = built.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setPp3Note(
      `Downloaded ${built.filename} — merged full profile for desktop RawTherapee 5.12. ` +
      "Camera/HaldCLUT references are bare filenames; Windows RawTherapee resolves them " +
      "from your Camera_Profiles / profile folders (keep the DCP matching the camera).",
    );
    setNotice(`${built.filename} downloaded for Windows RawTherapee.`);
  };

  const copyPp3ForWindows = async () => {
    setOptimalError("");
    const built = buildWindowsPp3();
    if (!built) return;
    try {
      await navigator.clipboard.writeText(built.text);
      setPp3Note(`Copied ${built.filename} PP3 text — paste it into a .pp3 file on Windows.`);
    } catch {
      setOptimalError(
        "Copy was blocked by the browser — use Export PP3 for Windows to download the file instead.",
      );
    }
  };

  // --- AI mode (under Muse: Optimal edit) --------------------------------
  // Scenario pull-down + strength + optional text. "Add text" renders
  // in-app on a canvas (exact bilingual wording); every other
  // scenario starts a Muse agent job whose result returns as a new
  // AI-labelled photo, original untouched. The latest job's outcome
  // shows as a persistent banner (top of the app + in this panel)
  // until dismissed or superseded — a job that finishes or fails
  // while the owner looks elsewhere must never pass silently.
  const [aiScenarioId, setAiScenarioId] = useState("beauty-portrait");
  const [aiStrength, setAiStrength] = useState<AiStrength>("standard");
  const [aiText, setAiText] = useState("");
  const [aiPlacement, setAiPlacement] = useState<"bottom" | "top">("bottom");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState("");
  const aiScenarioDef = aiScenario(aiScenarioId) ?? AI_SCENARIOS[0];
  const latestAiJob = data?.aiJobs[0];
  const aiBanner = latestAiJob ? aiJobBanner(latestAiJob) : null;
  // Dismissal survives reloads (localStorage) but is keyed by job
  // id + status, so the done/failed outcome and any newer job always
  // reappear even if "working" was dismissed.
  const [dismissedAiBanner, setDismissedAiBanner] = useState<string>(() => {
    try { return localStorage.getItem("rt-ai-banner-dismissed") ?? ""; }
    catch { return ""; }
  });
  const showAiBanner = aiBanner !== null &&
    !isAiBannerDismissed(aiBanner, dismissedAiBanner);
  const dismissAiBanner = () => {
    if (!aiBanner) return;
    setDismissedAiBanner(aiBanner.signature);
    try { localStorage.setItem("rt-ai-banner-dismissed", aiBanner.signature); }
    catch { /* session-only dismissal */ }
  };
  const clearAiBannerDismissal = () => {
    setDismissedAiBanner("");
    try { localStorage.removeItem("rt-ai-banner-dismissed"); }
    catch { /* ignore */ }
  };
  const viewAiResult = () => {
    if (!latestAiJob?.resultPhotoId) return;
    setSelectedId(latestAiJob.resultPhotoId);
    setTab("editor");
  };
  // "Open AI mode" prefills the panel with the failed job's own
  // scenario/strength/text so rewording starts from what was tried.
  const openAiModeForJob = () => {
    if (latestAiJob) {
      setSelectedId(latestAiJob.photoId);
      setAiScenarioId(latestAiJob.scenario);
      setAiStrength(
        (["subtle", "standard", "strong"].includes(latestAiJob.strength)
          ? latestAiJob.strength
          : "standard") as AiStrength,
      );
      setAiText(latestAiJob.text);
      setAiPlacement(latestAiJob.placement === "top" ? "top" : "bottom");
      setAiError("");
    }
    setTab("editor");
  };
  const [aiRetryBusy, setAiRetryBusy] = useState(false);
  const retryAiJob = async () => {
    if (!latestAiJob || aiRetryBusy) return;
    setAiRetryBusy(true);
    try {
      const r = await api.startAiEdit({
        photoId: latestAiJob.photoId,
        scenario: latestAiJob.scenario,
        strength: (["subtle", "standard", "strong"]
          .includes(latestAiJob.strength)
          ? latestAiJob.strength
          : "standard") as AiStrength,
        text: latestAiJob.text,
        placement: latestAiJob.placement === "top" ? "top" : "bottom",
      });
      clearAiBannerDismissal();
      if (r.ok) setNotice(r.detail);
      else setNotice(`Retry couldn't start: ${r.detail}`);
      await invalidate();
    } catch (e) {
      setNotice(
        `Retry couldn't start: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setAiRetryBusy(false);
    }
  };
  // Technical detail (metrics, attempt notes) stays collapsed behind
  // Details, keyed per banner home + job outcome so a new job starts
  // collapsed again.
  const [aiDetailsOpen, setAiDetailsOpen] = useState<Record<string, boolean>>({});
  // One banner, two homes: under the engine bar (visible on every
  // tab, Editor included) and inside the AI panel. Polling refreshes
  // latestAiJob, so working -> done/failed updates in place.
  // Compact card, block layout: headline and body each get the full
  // width (a flex row let the headline starve the body into a narrow
  // column, so a long detail filled the screen like a crash).
  const renderAiBanner = (where: "top" | "panel") => {
    if (!showAiBanner || !aiBanner || !latestAiJob) return null;
    const accentCls = aiBanner.tone === "done"
      ? "border-l-[#8bc34a]"
      : aiBanner.tone === "failed"
        ? "border-l-[#e57373]"
        : "border-l-[#d9a441]";
    const detailsKey = `${where}:${aiBanner.signature}`;
    const detailsOpen = aiDetailsOpen[detailsKey] === true;
    const bannerBtn = `${btn} h-8 shrink-0 px-2.5 text-xs`;
    return (
      <div role={aiBanner.tone === "failed" ? "alert" : "status"}
        aria-label={where === "top" ? "AI mode result" : "AI mode status"}
        className={`min-w-0 max-w-full shrink-0 rounded border border-[var(--border)] border-l-4 bg-[var(--surface)] px-3 py-2 text-[var(--text)] ${accentCls} ${
          where === "top" ? "mx-2 mt-2" : "mt-1"}`}>
        <p className="min-w-0 text-sm font-semibold leading-snug [overflow-wrap:anywhere]">
          {aiBanner.headline}
        </p>
        <p title={aiBanner.body}
          className="mt-0.5 line-clamp-2 min-w-0 text-xs leading-snug text-[var(--dim)] [overflow-wrap:anywhere]">
          {aiBanner.body}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {aiBanner.tone === "failed" && (
            <button type="button"
              className={`${btnPrimary} h-8 shrink-0 px-2.5 text-xs`}
              disabled={aiRetryBusy}
              aria-label={where === "top"
                ? `Retry AI ${latestAiJob.scenarioLabel} on ${latestAiJob.photoName}`
                : `Retry AI ${latestAiJob.scenarioLabel} from AI panel`}
              onClick={() => void retryAiJob()}>
              {aiRetryBusy ? "Retrying…" : "Retry"}
            </button>
          )}
          {aiBanner.tone === "done" && latestAiJob.resultPhotoId && (
            <button type="button"
              className={`${btnPrimary} h-8 shrink-0 px-2.5 text-xs`}
              aria-label={where === "top"
                ? `View AI result ${latestAiJob.resultName}`
                : `View AI result ${latestAiJob.resultName} in Editor`}
              onClick={viewAiResult}>
              View result
            </button>
          )}
          {aiBanner.tone === "failed" && (
            <button type="button" className={bannerBtn}
              aria-label={where === "top"
                ? "Open AI mode in Editor to try again"
                : "Open AI mode with this job's settings to reword"}
              onClick={openAiModeForJob}>
              Open AI mode
            </button>
          )}
          {aiBanner.detail && (
            <button type="button" className={bannerBtn}
              aria-expanded={detailsOpen}
              aria-label={where === "top"
                ? `${detailsOpen ? "Hide" : "Show"} AI job details`
                : `${detailsOpen ? "Hide" : "Show"} AI job details in AI panel`}
              onClick={() => setAiDetailsOpen((prev) => ({
                ...prev, [detailsKey]: !detailsOpen,
              }))}>
              {detailsOpen ? "Hide details" : "Details"}
            </button>
          )}
          <button type="button" className={bannerBtn}
            aria-label={where === "top"
              ? "Dismiss AI status banner"
              : "Dismiss AI status in AI panel"}
            onClick={dismissAiBanner}>
            Dismiss
          </button>
        </div>
        {detailsOpen && aiBanner.detail && (
          <p className="stable-scroll mt-2 max-h-32 min-w-0 overflow-y-auto whitespace-pre-wrap border-t border-[var(--border)] pt-2 text-xs leading-snug text-[var(--dim)] [overflow-wrap:anywhere]">
            {aiBanner.detail}
          </p>
        )}
      </div>
    );
  };

  // Select the AI result for before/after once it lands. The banner
  // above is the message for both outcomes — no separate error line.
  const aiStatusRef = useRef(new Map<string, string>());
  useEffect(() => {
    if (!data) return;
    for (const j of data.aiJobs) {
      const prev = aiStatusRef.current.get(j.id);
      aiStatusRef.current.set(j.id, j.status);
      if (prev && prev !== j.status && j.status === "done") {
        setNotice(j.detail || `AI ${j.scenarioLabel} done — ${j.resultName} added.`);
        if (j.resultPhotoId) setSelectedId(j.resultPhotoId);
      }
    }
  }, [data]);

  const applyAiMode = async () => {
    setAiError("");
    const photo = dataRef.current?.photos.find((p) => p.id === selectedId)
      ?? dataRef.current?.photos[0];
    if (!photo || !aiScenarioDef) {
      setAiError("Add and select a photo first, then Apply AI mode.");
      return;
    }
    if (aiScenarioDef.needsText && !aiText.trim()) {
      setAiError(aiScenarioDef.id === "custom"
        ? "Describe the custom edit first."
        : "Type the caption text first.");
      return;
    }
    setAiBusy(true);
    try {
      if (aiScenarioDef.inApp) {
        // Add text: deterministic canvas caption over the preview.
        const src = photo.afterUrl ?? photo.beforeUrl;
        if (!src) {
          setAiError(
            `No preview of ${photo.name} yet — rendering it now; tap Apply AI mode again when it appears.`,
          );
          queue.mutate({ photoIds: [photo.id], kind: "preview-before" });
          return;
        }
        const blob = await renderCaptionPhoto({
          src, text: aiText.trim(), placement: aiPlacement,
        });
        const name = aiResultName(photo.name, aiScenarioDef.id);
        const begun = await api.beginPhotoUpload({ name, size: blob.size });
        if (begun.duplicate) {
          setAiError(`${name} already exists with this caption — change the text or delete it first.`);
          return;
        }
        const chunks = await blobChunks(blob);
        for (let i = 0; i < chunks.length; i++) {
          await api.uploadChunk({
            ownerKind: "photo", ownerId: begun.photoId, fileName: name,
            mime: "image/jpeg", idx: i, total: chunks.length, data: chunks[i] ?? "",
          });
        }
        const done = await api.finishPhotoUpload({
          photoId: begun.photoId, name, mime: "image/jpeg",
          series: `AI · ${aiScenarioDef.label}`, total: chunks.length,
          source: "ai-edit",
        });
        if (done.duplicate) {
          setAiError(`${name} already exists — change the caption or delete it first.`);
          return;
        }
        setSelectedId(begun.photoId);
        setNotice(`AI ${aiScenarioDef.label} done — ${name} added; original untouched.`);
        await invalidate();
      } else {
        const r = await api.startAiEdit({
          photoId: photo.id, scenario: aiScenarioDef.id,
          strength: aiStrength, text: aiText.trim(), placement: aiPlacement,
        });
        // A fresh job's banner always shows, even if an earlier
        // outcome (or this job's "working" state) was dismissed.
        clearAiBannerDismissal();
        if (r.ok) setNotice(r.detail);
        else setAiError(r.detail);
        await invalidate();
      }
    } catch (e) {
      setAiError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  };

  const set = (patch: Partial<Sliders>) => {
    if (!sliders) return;
    dirtyRef.current = true;
    const nextSliders = { ...sliders, ...patch };
    setSliders(nextSliders);
    // History: repeated changes to the same tool(s) — a slider drag,
    // typing in its numeric box, rapid +/- steppers — coalesce into one
    // step, settled by the save debounce (or flushed by the next distinct
    // change / undo). A different tool starts a new step.
    const sig = Object.keys(patch).sort().join(",");
    if (pendingBurstRef.current && pendingBurstRef.current.sig !== sig) flushBurst();
    pendingBurstRef.current = {
      sig,
      label: patchLabel(patch),
      snapshot: makeSnapshot(baseProfileId ?? "", nextSliders),
    };
    scheduleRecipeApply();
  };

  /** Jump to a History step (undo, redo, or clicking a step to compare). */
  const goToStep = (nextIndex: number, verb: "Undo" | "Redo" | "History") => {
    flushBurst();
    const moved = moveToStep(historyRef.current, nextIndex);
    if (moved === historyRef.current) return;
    const entry = moved.entries[moved.index];
    if (!entry) return;
    historyRef.current = moved;
    setHistory(moved);
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    dirtyRef.current = true;
    setBaseProfileId(entry.state.baseProfileId);
    setSliders(entry.state.sliders);
    setShowBefore(false);
    const tweakUpdates = (dataRef.current?.photos ?? [])
      .filter((p) => {
        const t = entry.state.tweaks[p.id];
        return t && (t.exposure !== p.tweakExposure || t.temp !== p.tweakTemp);
      })
      .map((p) => {
        const t = entry.state.tweaks[p.id] as { exposure: number; temp: number | null };
        return { photoId: p.id, tweakExposure: t.exposure, tweakTemp: t.temp };
      });
    setNotice(`${verb}: ${entry.label} — rendering preview…`);
    void saveAndRenderPreview({
      baseProfileId: entry.state.baseProfileId,
      sliders: entry.state.sliders,
      seriesName: recipeRef.current.seriesName ?? dataRef.current?.seriesName ?? "",
      photoId: recipeRef.current.selectedId || (dataRef.current?.photos[0]?.id ?? ""),
      label: `${verb}: ${entry.label}`,
      tweaks: tweakUpdates,
    });
  };
  // Flush first: undoing mid-drag (before the settle debounce) must step
  // back over that drag, landing on the recipe from before it started.
  const undoEdit = () => { flushBurst(); goToStep(historyRef.current.index - 1, "Undo"); };
  const redoEdit = () => { flushBurst(); goToStep(historyRef.current.index + 1, "Redo"); };
  const goToStepRef = useRef(goToStep);
  goToStepRef.current = goToStep;
  const flushBurstRef = useRef(flushBurst);
  flushBurstRef.current = flushBurst;

  // Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y (Cmd on macOS), desktop style. Text
  // fields keep their native text undo; sliders/checkboxes/buttons and
  // the canvas area undo the edit.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const isUndo = key === "z" && !e.shiftKey;
      const isRedo = (key === "z" && e.shiftKey) || key === "y";
      if (!isUndo && !isRedo) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      if (tag === "INPUT") {
        const type = (target as HTMLInputElement).type;
        if (!["range", "checkbox", "radio", "button"].includes(type)) return;
      }
      e.preventDefault();
      flushBurstRef.current();
      const index = historyRef.current.index;
      goToStepRef.current(isUndo ? index - 1 : index + 1, isUndo ? "Undo" : "Redo");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const health = useMutation({
    mutationFn: () => api.engineHealthCheck({}),
    onSuccess: (r) => {
      setNotice(r.engine?.ok
        ? `Engine OK: ${r.engine.version} — ${r.engine.detail}`
        : `Engine check failed: ${r.engine?.detail ?? "unknown"}`);
      invalidate();
    },
    onError: fail,
  });
  const healthCheckedRef = useRef(false);
  useEffect(() => {
    if (data && !data.denied && !healthCheckedRef.current) {
      healthCheckedRef.current = true;
      if (!data.engine || Date.now() - data.engine.checkedAt > 5 * 60_000) health.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const queuedCount = data?.renders.filter((r) => r.status === "queued").length ?? 0;
  const queuedPreviewCount = data?.renders.filter(
    (r) => r.status === "queued" && r.kind !== "export",
  ).length ?? 0;
  const runningCount = data?.renders.filter((r) => r.status === "running").length ?? 0;
  const autoStart = queueSettings?.autoStart ?? true;
  const drivingRef = useRef(false);
  const [driveTick, setDriveTick] = useState(0);
  useEffect(() => {
    if (!data || data.denied || drivingRef.current) return;
    if (queuedCount === 0) return;
    // Editor previews always render (profile/slider feedback); queued
    // exports still wait for Auto-start or the Start queue button.
    const previewOnly = queuedPreviewCount > 0
      ? true
      : autoStart || queueOverride ? false : null;
    if (previewOnly === null) return;
    drivingRef.current = true;
    (async () => {
      let processedAny = false;
      try {
        for (;;) {
          const r = await api.processNextRender({ previewOnly });
          await invalidate();
          if (r.detail) setNotice(r.detail);
          if (r.processed) processedAny = true;
          if (!r.processed || r.remaining === 0) break;
        }
      } catch (e) {
        fail(e);
      } finally {
        drivingRef.current = false;
        if (!previewOnly) setQueueOverride(false);
        invalidate();
        // Re-check once after a pass: work queued while driving (e.g.
        // exports behind previews) is picked up without a count change.
        if (processedAny) setDriveTick((t) => t + 1);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedCount, queuedPreviewCount, runningCount, data?.denied, autoStart, queueOverride, driveTick]);

  const saveSeries = useMutation({
    mutationFn: async () => {
      if (!sliders) throw new Error("Recipe not loaded yet.");
      return api.setSeries({ seriesName: seriesName ?? "", baseProfileId: baseProfileId ?? "", sliders });
    },
    onSuccess: () => {
      dirtyRef.current = false;
      setNotice("Recipe saved.");
      invalidate();
    },
    onError: fail,
  });

  const saveQueue = useMutation({
    mutationFn: async () => {
      if (!queueSettings) throw new Error("Queue settings not loaded yet.");
      return api.setQueueSettings(queueSettings);
    },
    onSuccess: () => { queueDirtyRef.current = false; setNotice("Queue settings saved."); invalidate(); },
    onError: fail,
  });

  const queue = useMutation({
    mutationFn: (args: {
      photoIds: string[];
      kind: "preview-before" | "preview-after" | "export";
      format?: "jpeg" | "tiff";
      quality?: number;
    }) => api.queueRenders({ quality: 92, format: "jpeg", ...args }),
    onSuccess: (r) => {
      setNotice(
        `Queued ${r.queued} render${r.queued === 1 ? "" : "s"}` +
          (r.skipped ? `, skipped ${r.skipped}${r.detail ? ` (${r.detail})` : ""}` : "") + ".",
      );
      invalidate();
    },
    onError: fail,
  });

  // Heal photos whose previews are missing (e.g. renders that failed
  // before the chunked-transport fix): queue the missing before/after
  // previews once per photo per session; the queue driver above runs
  // them when auto-start is on. A render that fails again is not
  // retried until the next session or a manual Render previews click.
  const previewHealTriedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!data || data.denied) return;
    const busy = new Set(
      data.renders
        .filter((r) => r.status === "queued" || r.status === "running")
        .map((r) => `${r.photoId}:${r.kind}`),
    );
    for (const kind of ["preview-before", "preview-after"] as const) {
      const missing = data.photos.filter((p) =>
        p.inputReady &&
        (kind === "preview-before" ? !p.beforeUrl : !p.afterUrl) &&
        !busy.has(`${p.id}:${kind}`) &&
        !previewHealTriedRef.current.has(`${p.id}:${kind}`));
      if (!missing.length) continue;
      for (const p of missing) previewHealTriedRef.current.add(`${p.id}:${kind}`);
      queue.mutate({ photoIds: missing.map((p) => p.id), kind });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const updatePhoto = useMutation({
    mutationFn: (args: Parameters<typeof api.updatePhoto>[0]) => api.updatePhoto(args),
    onSuccess: () => invalidate(),
    onError: fail,
  });

  const [uploading, setUploading] = useState("");
  async function uploadPhotos(files: FileList | null) {
    if (!files?.length) return;
    setError("");
    // Duplicate guard: same name + size already in the editor (or
    // earlier in this same pick) is skipped and reported, never
    // imported twice. The server enforces the same rule at
    // begin/finish, so a race cannot create a second copy either.
    const known = new Set(
      (dataRef.current?.photos ?? []).map(
        (ph) => `${ph.name.toLowerCase()}|${ph.size}`),
    );
    let imported = 0;
    const skippedDuplicates: string[] = [];
    try {
      for (const file of Array.from(files)) {
        const key = `${file.name.toLowerCase()}|${file.size}`;
        if (known.has(key)) {
          skippedDuplicates.push(file.name);
          continue;
        }
        setUploading(`Uploading ${file.name} (${fmtBytes(file.size)})…`);
        const begun = await api.beginPhotoUpload({ name: file.name, size: file.size });
        if (begun.duplicate) {
          skippedDuplicates.push(file.name);
          known.add(key);
          continue;
        }
        const photoId = begun.photoId;
        const chunks = await blobChunks(file);
        for (let i = 0; i < chunks.length; i++) {
          await api.uploadChunk({
            ownerKind: "photo", ownerId: photoId, fileName: file.name,
            mime: file.type, idx: i, total: chunks.length, data: chunks[i] ?? "",
          });
          setUploading(`Uploading ${file.name}: chunk ${i + 1}/${chunks.length}`);
        }
        const done = await api.finishPhotoUpload({
          photoId, name: file.name, mime: file.type, series: seriesName ?? "", total: chunks.length,
        });
        known.add(key);
        if (done.duplicate) {
          skippedDuplicates.push(file.name);
        } else {
          imported++;
          setSelectedId(photoId);
          if (done.detail) setNotice(`${file.name}: ${done.detail}`);
        }
        await invalidate();
      }
      const parts: string[] = [];
      if (imported) parts.push(`Imported ${imported} photo${imported === 1 ? "" : "s"}.`);
      if (skippedDuplicates.length) {
        parts.push(
          `Skipped ${skippedDuplicates.length} already in editor (duplicate): ${skippedDuplicates.join(", ")}.`,
        );
      }
      if (parts.length) setNotice(parts.join(" "));
    } catch (e) {
      fail(e);
    } finally {
      setUploading("");
    }
  }

  async function uploadProfiles(files: FileList | null) {
    if (!files?.length) return;
    setError("");
    try {
      let loaded = 0;
      let duplicates = 0;
      for (const file of Array.from(files)) {
        const pp3 = await file.text();
        const r = await api.addProfile({ name: file.name.replace(/\.pp3$/i, ""), pp3, source: "upload" });
        if (r.duplicate) duplicates++;
        else loaded++;
      }
      setNotice(
        (loaded ? `${loaded} PP3 profile(s) loaded as immutable originals.` : "") +
        (duplicates ? ` Skipped ${duplicates} already in editor (duplicate).` : ""),
      );
      invalidate();
    } catch (e) {
      fail(e);
    }
  }

  async function uploadReferences(files: FileList | null) {
    if (!files?.length) return;
    setError("");
    try {
      for (const file of Array.from(files)) {
        setUploading(`Uploading reference ${file.name} (${fmtBytes(file.size)})…`);
        const { referenceId } = await api.beginReferenceUpload({ name: file.name });
        const chunks = await blobChunks(file);
        for (let i = 0; i < chunks.length; i++) {
          await api.uploadChunk({
            ownerKind: "reference", ownerId: referenceId, fileName: file.name,
            mime: file.type, idx: i, total: chunks.length, data: chunks[i] ?? "",
          });
        }
        const done = await api.finishReferenceUpload({ referenceId, name: file.name, total: chunks.length });
        setNotice(`${file.name} stored as a reference file.${done.detail ? ` ${done.detail}` : ""} Renders now path-remap to it (originals untouched).`);
        await invalidate();
      }
    } catch (e) {
      fail(e);
    } finally {
      setUploading("");
    }
  }

  // References uploaded before the engine-copy fix are stored as blobs but
  // have no durable engine copy, so renders cannot path-remap to them yet.
  // Restore each one once from its stored blob (re-upload under the same
  // name replaces it in place) — this heals the Leica/Sony DCPs and the
  // HaldCLUT without the owner re-uploading anything.
  const referenceRestoreTriedRef = useRef<Set<string>>(new Set());
  async function restoreReference(ref: State["references"][number]) {
    const res = await fetch(ref.url);
    if (!res.ok) throw new Error(`Could not fetch stored ${ref.name} (${res.status}).`);
    const file = await res.blob();
    const { referenceId } = await api.beginReferenceUpload({ name: ref.name });
    const chunks = await blobChunks(file);
    for (let i = 0; i < chunks.length; i++) {
      await api.uploadChunk({
        ownerKind: "reference", ownerId: referenceId, fileName: ref.name,
        mime: file.type, idx: i, total: chunks.length, data: chunks[i] ?? "",
      });
    }
    const done = await api.finishReferenceUpload({
      referenceId, name: ref.name, total: chunks.length,
    });
    setNotice(`Engine copy of ${ref.name} restored (${fmtBytes(done.size)}). Renders now path-remap to it.`);
    await invalidate();
  }
  useEffect(() => {
    if (!data || data.denied) return;
    const pending = data.references.filter(
      (r) => !r.engineReady && !referenceRestoreTriedRef.current.has(r.id),
    );
    if (!pending.length) return;
    for (const r of pending) referenceRestoreTriedRef.current.add(r.id);
    (async () => {
      for (const ref of pending) {
        try {
          await restoreReference(ref);
        } catch (e) {
          fail(e);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const photos = useMemo(() => {
    const list = [...(data?.photos ?? [])];
    if (sort === "name") list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === "rank") list.sort((a, b) => b.rank - a.rank || a.createdAt - b.createdAt);
    else list.sort((a, b) => a.createdAt - b.createdAt);
    return list.filter((p) =>
      (filter === "all" || (filter === "approved") === p.approved) &&
      p.rank >= rankFilter &&
      (labelFilter === "" || p.colorLabel === labelFilter));
  }, [data, sort, filter, rankFilter, labelFilter]);

  const allPhotos = data?.photos ?? [];
  const selected = allPhotos.find((p) => p.id === selectedId) ?? allPhotos[0];
  // Compare pairing: AI edit vs its source original, else neutral
  // before vs current recipe (see compareSlider.tsx).
  // Safe variant: pairing must never throw during render (a throw
  // here once blanked the app when Compare was tapped).
  const comparePair = selected
    ? resolveComparePairSafe(selected, allPhotos, data?.aiJobs ?? [])
    : null;
  const lumas = allPhotos.map((p) => p.meanLuma).filter((v): v is number => v !== null);
  const brightestId = lumas.length > 1 ? allPhotos.find((p) => p.meanLuma === Math.max(...lumas))?.id : undefined;
  const darkestId = lumas.length > 1 ? allPhotos.find((p) => p.meanLuma === Math.min(...lumas))?.id : undefined;
  // Legacy duplicates (imported before the guard) are labelled on
  // their cards so the extra copy is easy to spot and delete.
  const duplicateKeys = (() => {
    const counts = new Map<string, number>();
    for (const ph of allPhotos) {
      const key = `${ph.name.toLowerCase()}|${ph.size}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
  })();
  const isDuplicateCopy = (ph: Photo) =>
    duplicateKeys.has(`${ph.name.toLowerCase()}|${ph.size}`);

  const toggleChecked = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const exitSelectMode = () => {
    setSelectMode(false);
    setCheckedIds(new Set());
  };
  const askDelete = (list: Photo[]) => {
    if (!list.length) return;
    setDeleteError("");
    setPendingDelete(list);
  };
  async function confirmDelete() {
    if (!pendingDelete?.length || deleting) return;
    const list = pendingDelete;
    setDeleting(true);
    setDeleteError("");
    try {
      const r = await api.deletePhotos({ photoIds: list.map((ph) => ph.id) });
      setPendingDelete(null);
      exitSelectMode();
      if (list.some((ph) => ph.id === selectedId)) setSelectedId("");
      setNotice(
        r.deleted === 1
          ? `${list[0]?.name ?? "Photo"} removed from this editor. Cloud Drive original untouched.`
          : `${r.deleted} photos removed from this editor. Cloud Drive originals untouched.`,
      );
      await invalidate();
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(false);
    }
  }

  if (state.isPending) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-10 text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className={dimCls}>Loading RawTherapee…</p>
      </div>
    );
  }
  if (state.error || !data) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-10 text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p role="alert" className="text-sm text-[var(--bad)]">
          Couldn't load the editor: {state.error ? String(state.error) : "no data"}
        </p>
        <button type="button" className={`${btn} mt-3`} onClick={() => state.refetch()}>Retry</button>
      </div>
    );
  }
  if (data.denied) {
    return (
      <div className="min-h-screen bg-[var(--bg)] px-4 py-10 text-[var(--text)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <h1 className="text-xl font-semibold">Private editor</h1>
        <p className={`${dimCls} mt-2`}>This RawTherapee batch editor is private to its owner.</p>
      </div>
    );
  }

  const engine = data.engine;
  const baseProfile = data.profiles.find((p) => p.id === (baseProfileId ?? ""));
  const seriesPp3 = sliders
    ? slidersAdjustmentPp3(sliders, baseProfile?.sliders ?? NEUTRAL_SLIDERS)
    : "";
  const previewRendering = applying || (selected
    ? data.renders.some((r) =>
        r.photoId === selected.id && r.kind === "preview-after" &&
        (r.status === "queued" || r.status === "running"))
    : false);
  const thumb = (p: Photo) => p.afterUrl ?? p.beforeUrl;
  const exportFormat = queueSettings?.format === "jpeg" ? "jpeg" as const : "tiff" as const;

  const renderAllPreviews = async () => {
    await applyChainRef.current.catch(() => undefined);
    await saveSeries.mutateAsync().catch(() => undefined);
    queue.mutate({ photoIds: allPhotos.map((p) => p.id), kind: "preview-before" });
    queue.mutate({ photoIds: allPhotos.map((p) => p.id), kind: "preview-after" });
  };
  const queueExports = async () => {
    await applyChainRef.current.catch(() => undefined);
    await saveSeries.mutateAsync().catch(() => undefined);
    await saveQueue.mutateAsync().catch(() => undefined);
    queue.mutate({
      photoIds: allPhotos.filter((p) => p.approved).map((p) => p.id),
      kind: "export", format: exportFormat, quality: queueSettings?.jpegQuality ?? 92,
    });
    setTab("queue");
  };

  const exposurePanel = sliders && (
    <Tool title="Exposure" defaultOpen
      onReset={() => set({
        clipOOG: false, autoLevels: false, clipPercent: 0.02, hrEnabled: false,
        exposure: 0, highlightCompr: 0, hlComprThreshold: 0, black: 0,
        shadowCompr: 0, brightness: 0, contrast: 0, saturation: 0,
        curveMode: "Standard", curveMode2: "Standard",
      })}>
      <label className="flex items-center gap-2 py-0.5 text-xs">
        <input type="checkbox" checked={sliders.clipOOG}
          aria-label="Clip out-of-gamut colors"
          onChange={(e) => set({ clipOOG: e.target.checked })} />
        Clip out-of-gamut colors
      </label>
      <div className="flex flex-wrap items-center gap-2 py-0.5">
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={sliders.autoLevels}
            aria-label="Auto Levels"
            onChange={(e) => set({ autoLevels: e.target.checked })} />
          Auto Levels
        </label>
        <span className={dimCls}>Clip %</span>
        <input className="mono w-16 rounded border border-[var(--border)] bg-[var(--surface2)] px-1 py-0 text-right text-xs"
          aria-label="Auto Levels clip percent" inputMode="decimal"
          value={sliders.clipPercent}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) set({ clipPercent: Math.min(0.1, Math.max(0, v)) });
          }} />
        <button type="button" className={btn}
          onClick={() => set({ autoLevels: false, exposure: 0 })}>Reset</button>
      </div>
      <div className="mt-1 border border-[var(--border)] px-2 py-1">
        <label className="flex items-center gap-2 text-xs font-semibold">
          <input type="checkbox" checked={sliders.hrEnabled}
            aria-label="Highlight reconstruction"
            onChange={(e) => set({ hrEnabled: e.target.checked })} />
          Highlight reconstruction
        </label>
        <label className="mt-1 flex items-center gap-2 text-xs">
          <span className="w-16">Method:</span>
          <select className={`${inputCls} flex-1`} value={sliders.hrMethod}
            aria-label="Highlight reconstruction method" disabled={!sliders.hrEnabled}
            onChange={(e) => set({ hrMethod: e.target.value as Sliders["hrMethod"] })}>
            <option value="Blend">Blend</option>
            <option value="InpaintOpposed">Inpaint Opposed</option>
            <option value="ColorPropagation">Color Propagation</option>
            <option value="Inpaint">Inpaint</option>
          </select>
        </label>
        <RtSlider label="Blur" min={0} max={100} step={1} value={sliders.hrBlur}
          disabled={!sliders.hrEnabled} onChange={(v) => set({ hrBlur: v })} />
        <RtSlider label="Gain threshold" min={0} max={5} step={0.01} decimals={2}
          value={sliders.hrGain} disabled={!sliders.hrEnabled}
          onChange={(v) => set({ hrGain: v })} />
      </div>
      <RtSlider label="Exposure compensation" min={-5} max={12} step={0.01} decimals={2}
        value={sliders.exposure} disabled={sliders.autoLevels}
        onChange={(v) => set({ exposure: v })} />
      <RtSlider label="Highlight compression" min={0} max={100} step={1}
        value={sliders.highlightCompr} onChange={(v) => set({ highlightCompr: v })} />
      <RtSlider label="Highlight compression threshold" min={0} max={100} step={1}
        value={sliders.hlComprThreshold} onChange={(v) => set({ hlComprThreshold: v })} />
      <RtSlider label="Black" min={-16384} max={32768} step={1}
        value={sliders.black} onChange={(v) => set({ black: v })} />
      <RtSlider label="Shadow compression" min={0} max={100} step={1}
        value={sliders.shadowCompr} onChange={(v) => set({ shadowCompr: v })} />
      <RtSlider label="Lightness" min={-100} max={100} step={1}
        value={sliders.brightness} onChange={(v) => set({ brightness: v })} />
      <RtSlider label="Contrast" min={-100} max={100} step={1}
        value={sliders.contrast} onChange={(v) => set({ contrast: v })} />
      <RtSlider label="Saturation" min={-100} max={100} step={1}
        value={sliders.saturation} onChange={(v) => set({ saturation: v })} />
      <button type="button" className={`${btn} my-1 w-full`}
        onClick={() => set({ autoLevels: true })}>
        Auto-Matched Tone Curve
      </button>
      {(["curveMode", "curveMode2"] as const).map((key, i) => (
        <label key={key} className="flex items-center gap-2 py-0.5 text-xs">
          <span className="w-20">Tone curve {i + 1}:</span>
          <select className={`${inputCls} flex-1`} value={sliders[key]}
            aria-label={`Tone curve ${i + 1} mode`}
            onChange={(e) => set({ [key]: e.target.value } as Partial<Sliders>)}>
            {["Standard", "FilmLike", "SatAndValueBlending", "WeightedStd", "Luminance", "Perceptual"].map((m) => (
              <option key={m} value={m}>{m === "SatAndValueBlending" ? "Saturation and Value blending" : m}</option>
            ))}
          </select>
        </label>
      ))}
      <p className={dimCls}>Mode only — full curves via PP3.</p>
    </Tool>
  );

  const shadowsPanel = sliders && (
    <Tool title="Shadows/Highlights" enabled={sliders.shEnabled}
      onEnabled={(v) => set({ shEnabled: v })}
      onReset={() => set({ shHighlights: 0, shHighlightWidth: 70, shShadows: 0, shShadowWidth: 30, shLab: false })}>
      <label className="flex items-center gap-2 py-0.5 text-xs">
        <span className="w-24">Color space:</span>
        <select className={`${inputCls} flex-1`} value={sliders.shLab ? "lab" : "rgb"}
          aria-label="Shadows Highlights color space"
          onChange={(e) => set({ shLab: e.target.value === "lab" })}>
          <option value="rgb">RGB Standard</option>
          <option value="lab">Lab</option>
        </select>
      </label>
      <RtSlider label="Highlights" min={-100} max={100} step={1} value={sliders.shHighlights}
        disabled={!sliders.shEnabled} onChange={(v) => set({ shHighlights: v })} />
      <RtSlider label="Highlights tonal width" min={0} max={100} step={1} value={sliders.shHighlightWidth}
        disabled={!sliders.shEnabled} onChange={(v) => set({ shHighlightWidth: v })} />
      <RtSlider label="Shadows" min={-100} max={100} step={1} value={sliders.shShadows}
        disabled={!sliders.shEnabled} onChange={(v) => set({ shShadows: v })} />
      <RtSlider label="Shadows tonal width" min={0} max={100} step={1} value={sliders.shShadowWidth}
        disabled={!sliders.shEnabled} onChange={(v) => set({ shShadowWidth: v })} />
    </Tool>
  );

  const detailTools = sliders && (
    <>
      <Tool title="Spot Removal" disabledNote="Not wired yet — use desktop RawTherapee (its PP3 loads here)." />
      <Tool title="Sharpening" enabled={sliders.sharpenEnabled}
        onEnabled={(v) => set({ sharpenEnabled: v })}
        onReset={() => set({ sharpenAmount: 0 })}>
        <p className={dimCls}>Method: RL Deconvolution</p>
        <RtSlider label="Amount" min={0} max={100} step={1} value={sliders.sharpenAmount}
          disabled={!sliders.sharpenEnabled} onChange={(v) => set({ sharpenAmount: v })} />
      </Tool>
      <Tool title="Local Contrast" enabled={sliders.localContrastEnabled}
        onEnabled={(v) => set({ localContrastEnabled: v })}
        onReset={() => set({ localContrastAmount: 0, localContrastRadius: 50 })}>
        <RtSlider label="Radius" min={0} max={100} step={1} value={sliders.localContrastRadius}
          disabled={!sliders.localContrastEnabled} onChange={(v) => set({ localContrastRadius: v })} />
        <RtSlider label="Amount" min={-100} max={100} step={1} value={sliders.localContrastAmount}
          disabled={!sliders.localContrastEnabled} onChange={(v) => set({ localContrastAmount: v })} />
      </Tool>
      <Tool title="Edges" disabledNote="Not wired yet — via PP3 profile." />
      <Tool title="Microcontrast" enabled={sliders.microEnabled}
        onEnabled={(v) => set({ microEnabled: v })}
        onReset={() => set({ microStrength: 20, microContrast: 10, microUniformity: 50 })}>
        <RtSlider label="Strength" min={0} max={100} step={1} value={sliders.microStrength}
          disabled={!sliders.microEnabled} onChange={(v) => set({ microStrength: v })} />
        <RtSlider label="Contrast" min={0} max={100} step={1} value={sliders.microContrast}
          disabled={!sliders.microEnabled} onChange={(v) => set({ microContrast: v })} />
        <RtSlider label="Uniformity" min={0} max={100} step={1} value={sliders.microUniformity}
          disabled={!sliders.microEnabled} onChange={(v) => set({ microUniformity: v })} />
      </Tool>
      <Tool title="Impulse Noise Reduction" enabled={sliders.impulseEnabled}
        onEnabled={(v) => set({ impulseEnabled: v })}
        onReset={() => set({ impulseThreshold: 50 })}>
        <RtSlider label="Threshold" min={0} max={100} step={1} value={sliders.impulseThreshold}
          disabled={!sliders.impulseEnabled} onChange={(v) => set({ impulseThreshold: v })} />
      </Tool>
      <Tool title="Noise Reduction" enabled={sliders.nrEnabled}
        onEnabled={(v) => set({ nrEnabled: v })}
        onReset={() => set({ nrLuma: 0, nrChroma: 0 })}>
        <RtSlider label="Luminance" min={0} max={100} step={1} value={sliders.nrLuma}
          disabled={!sliders.nrEnabled} onChange={(v) => set({ nrLuma: v })} />
        <RtSlider label="Chrominance" min={0} max={100} step={1} value={sliders.nrChroma}
          disabled={!sliders.nrEnabled} onChange={(v) => set({ nrChroma: v })} />
      </Tool>
      <Tool title="Defringe" enabled={sliders.defringeEnabled}
        onEnabled={(v) => set({ defringeEnabled: v })}
        onReset={() => set({ defringeRadius: 2, defringeThreshold: 13 })}>
        <RtSlider label="Radius" min={0.5} max={5} step={0.1} decimals={1} value={sliders.defringeRadius}
          disabled={!sliders.defringeEnabled} onChange={(v) => set({ defringeRadius: v })} />
        <RtSlider label="Threshold" min={0} max={100} step={1} value={sliders.defringeThreshold}
          disabled={!sliders.defringeEnabled} onChange={(v) => set({ defringeThreshold: v })} />
      </Tool>
      <Tool title="Contrast by Detail Levels" disabledNote="Not wired yet — via PP3 profile." />
      <Tool title="Haze Removal" enabled={sliders.dehazeEnabled}
        onEnabled={(v) => set({ dehazeEnabled: v })}
        onReset={() => set({ dehazeStrength: 50 })}>
        <RtSlider label="Strength" min={0} max={100} step={1} value={sliders.dehazeStrength}
          disabled={!sliders.dehazeEnabled} onChange={(v) => set({ dehazeStrength: v })} />
      </Tool>
    </>
  );

  // Fixed-size undo/redo buttons: always present at the same size so the
  // toolbar never shifts as the stack grows or empties.
  const undoAvailable = canUndo(history) || pendingBurstRef.current !== null;
  const redoAvailable = canRedo(history);
  const undoRedoButtons = (
    <>
      <button type="button" className={`${btn} h-7 w-[4.75rem] shrink-0 px-0`}
        disabled={!undoAvailable} aria-label="Undo last edit"
        title={undoAvailable
          ? `Undo (Ctrl+Z)${history.entries[history.index] ? `: ${history.entries[history.index]?.label}` : ""}`
          : "Nothing to undo"}
        onClick={undoEdit}>
        ↩ Undo
      </button>
      <button type="button" className={`${btn} h-7 w-[4.75rem] shrink-0 px-0`}
        disabled={!redoAvailable} aria-label="Redo edit"
        title={redoAvailable
          ? `Redo (Ctrl+Shift+Z): ${history.entries[history.index + 1]?.label ?? ""}`
          : "Nothing to redo"}
        onClick={redoEdit}>
        ↪ Redo
      </button>
    </>
  );

  const historyPanel = (
    <div className={panelCls}>
      <p className={panelHeadCls}>History</p>
      {history.entries.length === 0 ? (
        <p className={`${dimCls} px-2 py-1`}>No edits yet.</p>
      ) : (
        <ul
          ref={(el) => {
            if (el && historyScrolledToRef.current !== history.index) {
              historyScrolledToRef.current = history.index;
              el.scrollTop = Math.max(0, history.index * 28 - 56);
            }
          }}
          className="stable-scroll h-36 overflow-y-auto px-1 py-1"
          aria-label="Edit history steps">
          {history.entries.map((entry, i) => (
            <li key={`${i}-${entry.label}`} className="h-7">
              <button type="button"
                className={`flex h-7 w-full items-center gap-2 px-1 text-left text-xs ${
                  i === history.index
                    ? "bg-[var(--accent)] font-semibold text-white"
                    : i > history.index
                      ? "text-[var(--dim)]"
                      : "text-[var(--text)]"
                }`}
                aria-current={i === history.index ? "step" : undefined}
                aria-label={`Go to edit step: ${entry.label}`}
                title={i === history.index ? "Current edit" : `Jump to: ${entry.label}`}
                onClick={() => goToStep(i, "History")}>
                <span aria-hidden className="shrink-0">
                  {i === history.index ? "●" : i < history.index ? "○" : "↪"}
                </span>
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className={`${dimCls} px-2 pb-1`}>Ctrl+Z undo · Ctrl+Shift+Z redo</p>
      <p className={panelHeadCls}>Renders</p>
      {data.renders.length === 0 ? (
        <p className={`${dimCls} px-2 py-1`}>No renders yet.</p>
      ) : (
        <ul className="stable-scroll h-32 overflow-y-auto px-2 py-1">
          {data.renders.slice(0, 20).map((r) => (
            <li key={r.id} className="flex h-7 items-center gap-2 text-xs">
              <span aria-hidden>{r.status === "done" ? "●" : r.status === "failed" ? "✕" : "○"}</span>
              <span className="min-w-0 flex-1 truncate">{r.photoName} · {r.kind}</span>
              <span className={dimCls}>
                {r.status}{r.ms !== null ? ` ${(r.ms / 1000).toFixed(1)}s` : ""}
              </span>
              {(r.status === "queued" || r.status === "running") && (
                <CancelButton renderId={r.id} invalidate={invalidate} onError={fail} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  const tabs: Array<{ id: Tab; label: string; badge?: number }> = [
    { id: "browser", label: "File Browser" },
    { id: "queue", label: "Queue", badge: queuedCount + runningCount },
    { id: "editor", label: "Editor" },
  ];

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg)] text-[var(--text)] lg:h-screen lg:overflow-hidden">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {/* Engine status bar. Fixed height, never wraps: status text
          changes on every slider adjustment and must not push the
          panels below it up or down. Long text truncates instead. */}
      <div className="flex h-10 flex-nowrap items-center gap-x-3 overflow-hidden border-b border-[var(--border)] bg-[var(--panel)] px-2 text-xs">
        <span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ background: engine?.ok ? "var(--good)" : "var(--bad)" }} />
        <span className="min-w-0 shrink truncate font-semibold">
          {engine
            ? engine.ok
              ? engine.version || "RawTherapee engine ready"
              : "Engine not responding"
            : "Checking engine…"}
        </span>
        {engine && (
          <span className="hidden min-w-0 shrink truncate text-[var(--dim)] sm:inline" title={engine.detail}>
            {engine.detail}
          </span>
        )}
        <span className="mono hidden min-w-0 shrink truncate text-[var(--dim)] lg:inline">
          {engine?.binaryPath ?? ""} · fork dev @ {engine?.forkCommit.slice(0, 7) ?? "ed85e66"}
        </span>
        <span role="status" title={notice}
          className="min-w-0 flex-1 truncate text-right text-[var(--good)]">
          {notice}
        </span>
        {uploading && <span role="status" className={`${dimCls} shrink-0`}>{uploading}</span>}
        <button type="button" className={`${btn} w-[7.5rem] shrink-0`} disabled={health.isPending}
          onClick={() => health.mutate()}>
          {health.isPending ? "Checking…" : "Check engine"}
        </button>
      </div>
      {error && (
        <div role="alert"
          className="mx-2 mt-2 min-w-0 max-w-full shrink-0 rounded border border-[var(--border)] border-l-4 border-l-[#e57373] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)]">
          <p className="min-w-0 leading-snug [overflow-wrap:anywhere]">{error}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <button type="button" className={`${btn} h-8 shrink-0 px-2.5 text-xs`}
              aria-label="Dismiss error message"
              onClick={() => setError("")}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {/* Latest AI job outcome — persistent until dismissed or a new
          job starts, on every tab so it cannot be missed. */}
      {renderAiBanner("top")}

      <div className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
        {/* Left vertical tab strip */}
        <nav aria-label="RawTherapee tabs"
          className="flex shrink-0 flex-row border-b border-[var(--border)] bg-[var(--surface2)] lg:w-11 lg:flex-col lg:border-b-0 lg:border-r">
          {tabs.map((t) => (
            <button key={t.id} type="button"
              aria-pressed={tab === t.id}
              aria-label={`${t.label}${t.badge ? ` (${t.badge} active)` : ""}`}
              className={`flex-1 px-2 py-2 text-center text-xs lg:flex lg:h-36 lg:flex-none lg:items-center lg:justify-center lg:py-4 ${
                tab === t.id
                  ? "bg-[var(--surface)] font-semibold text-[var(--text)] lg:border-l-2 lg:border-[var(--accent)]"
                  : "text-[var(--dim)]"
              }`}
              style={{ writingMode: undefined }}
              onClick={() => setTab(t.id)}>
              <span className="lg:[writing-mode:vertical-rl] lg:rotate-180">
                {t.label}{t.badge ? ` (${t.badge})` : ""}
              </span>
            </button>
          ))}
          <span className="hidden flex-1 lg:block" />
          <span className="hidden px-1 pb-2 text-center text-xs text-[var(--dim)] lg:block">
            {queuedCount + runningCount > 0 ? `${runningCount}▶ ${queuedCount}⏸` : "0%"}
          </span>
        </nav>

        {tab === "browser" && (
          <div className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
            {/* Add/import first (the common action), then Places /
                Folders. On a phone the Places/Folders lists collapse
                behind one disclosure so the photo grid is reachable
                without scrolling past them; desktop keeps the
                RawTherapee sidebar layout. */}
            <aside className="shrink-0 overflow-y-auto border-b border-[var(--border)] bg-[var(--surface)] lg:w-60 lg:border-b-0 lg:border-r" aria-label="Places and folders">
              <div className="flex flex-col gap-1 px-2 py-2">
                {/* Add Photos is a plain native file input: one tap
                    opens the iOS sheet (Photo Library / Take Photo /
                    Choose Files) directly, no in-app menu in between.
                    image/* triggers that sheet; the RAW extensions
                    keep ARW/DNG selectable under Choose Files. The
                    fourth source, Muse Cloud Drive, is set aside as
                    its own plain button beside it. */}
                <div className="grid grid-cols-2 gap-1">
                  <label className={`${btnPrimary} flex h-12 cursor-pointer items-center justify-center text-center leading-tight active:brightness-125`}
                    title="Originals stored untouched; duplicates (same name + size) skipped. HEIC/HEIF cannot be developed.">
                    Add photos
                    <input type="file" multiple accept={`image/*,${PHOTO_ACCEPT}`}
                      className="sr-only" aria-label="Add photos"
                      onChange={(e: ChangeEvent<HTMLInputElement>) => {
                        void uploadPhotos(e.target.files);
                        e.target.value = "";
                      }} />
                  </label>
                  <button type="button"
                    className={`${btn} flex h-12 items-center justify-center text-center leading-tight active:bg-[#6a6a6a]`}
                    aria-label="Muse Cloud Drive import and export"
                    aria-haspopup="dialog" aria-expanded={showCloudDrive}
                    onClick={() => setShowCloudDrive(true)}>
                    Muse Cloud Drive
                  </button>
                </div>
                <label className={`${btn} flex h-11 cursor-pointer items-center justify-center text-center`}>
                  Load Processing Profiles (.pp3)
                  <input type="file" multiple accept=".pp3" className="sr-only"
                    aria-label="Load Processing Profiles"
                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                      void uploadProfiles(e.target.files);
                      e.target.value = "";
                    }} />
                </label>
                <CloudDrivePanel
                  cfg={data.cloudDrive}
                  jobs={data.bridgeJobs}
                  onOpen={() => setShowCloudDrive(true)}
                  onHelp={() => setShowCloudHelp(true)}
                />
              </div>
              <details className="border-t border-[var(--border)] lg:hidden">
                <summary className="flex h-11 cursor-pointer items-center px-2 text-sm font-semibold">
                  Places &amp; folders · {allPhotos.length} photos · {data.profiles.length} profiles
                </summary>
                <div className="px-2 pb-2">
                  <input {...FIELDS.setSeries.seriesName}
                    className={`${inputCls} h-11 w-full`} value={seriesName ?? ""}
                    aria-label="Series name" placeholder="Series name, e.g. Dim sushi counter"
                    onChange={(e) => { dirtyRef.current = true; setSeriesName(e.target.value); }} />
                  <button type="button" className={`${btn} mt-1 h-11 w-full`}
                    onClick={() => setShowProfiles(true)}>
                    Profiles ({data.profiles.length} .pp3)
                  </button>
                </div>
              </details>
              <div className="hidden lg:block">
                <p className={panelHeadCls}>Places</p>
                <ul className="px-2 py-1 text-sm">
                  <li className="py-0.5">
                    <button type="button" className="text-left"
                      aria-label={`Import or export with ${data.cloudDrive.driveName}`}
                      aria-haspopup="dialog" aria-expanded={showCloudDrive}
                      onClick={() => setShowCloudDrive(true)}>
                      ▸ {data.cloudDrive.driveName}
                    </button>
                  </li>
                  <li className="py-0.5">▸ This editor <span className={dimCls}>({allPhotos.length} photos)</span></li>
                  <li className="py-0.5">▸ Edited exports <span className={dimCls}>({data.exports.length})</span></li>
                </ul>
                <p className={panelHeadCls}>Recent Folders</p>
                <div className="px-2 py-1">
                  <input {...FIELDS.setSeries.seriesName}
                    className={`${inputCls} w-full`} value={seriesName ?? ""}
                    aria-label="Series name" placeholder="Series name, e.g. Dim sushi counter"
                    onChange={(e) => { dirtyRef.current = true; setSeriesName(e.target.value); }} />
                </div>
                <p className={panelHeadCls}>Folders</p>
                <ul className="px-2 py-1 text-sm">
                  <li className="py-0.5">▾ {seriesName || "Series"}</li>
                  <li className="py-0.5 pl-4">▸ Originals <span className={dimCls}>({allPhotos.length})</span></li>
                  <li className="py-0.5 pl-4">
                    <button type="button" className="text-left" onClick={() => setShowProfiles(true)}>
                      ▸ Profiles <span className={dimCls}>({data.profiles.length} .pp3)</span>
                    </button>
                  </li>
                  <li className="py-0.5 pl-4">▸ converted <span className={dimCls}>({data.exports.length})</span></li>
                </ul>
              </div>
            </aside>

            {/* Thumbnail grid */}
            <section className="flex min-w-0 flex-1 flex-col bg-[var(--canvas)]" aria-label="File browser thumbnails">
              <div className="flex flex-col gap-1 border-b border-[var(--border)] bg-[var(--panel)] px-2 py-1.5 text-xs">
                <div className="flex items-center gap-1">
                  <span className="mono min-w-0 flex-1 truncate">
                    {seriesName || "Series"} · {photos.length}/{allPhotos.length} photos
                  </span>
                  <button type="button" className={`${btn} h-10 shrink-0 px-3`}
                    disabled={allPhotos.length === 0}
                    aria-pressed={selectMode}
                    onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}>
                    {selectMode ? "Done" : "Select"}
                  </button>
                  <button type="button" className={`${btn} h-10 shrink-0 px-3`}
                    disabled={allPhotos.length === 0 || queue.isPending}
                    onClick={() => void renderAllPreviews()}>
                    Render previews
                  </button>
                </div>
                {selectMode && (
                  <div className="flex items-center gap-1" role="group" aria-label="Multi-select actions">
                    <span role="status" className="min-w-0 flex-1 truncate font-semibold">
                      {checkedIds.size} selected — tap photos to check them
                    </span>
                    <button type="button" className={`${btn} h-10 shrink-0 px-2`}
                      disabled={photos.length === 0}
                      onClick={() => setCheckedIds(new Set(photos.map((ph) => ph.id)))}>
                      Select all
                    </button>
                    <button type="button"
                      className="h-10 shrink-0 rounded border border-[#8a4d4d] bg-[#5a3535] px-2 font-semibold text-[#f3c1c1] disabled:opacity-50"
                      disabled={checkedIds.size === 0}
                      aria-label={`Delete selected photos (${checkedIds.size})`}
                      onClick={() => askDelete(allPhotos.filter((ph) => checkedIds.has(ph.id)))}>
                      Delete selected ({checkedIds.size})
                    </button>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span aria-label="Rating filter" className="flex shrink-0 items-center">
                    {[0, 1, 2, 3, 4, 5].map((r) => (
                      <button key={r} type="button"
                        className="flex h-9 w-7 shrink-0 items-center justify-center text-base"
                        aria-label={r === 0 ? "Show all ratings" : `Show ${r} stars and up`}
                        aria-pressed={rankFilter === r}
                        onClick={() => setRankFilter(r)}>
                        <span style={{ color: r > 0 && rankFilter >= r ? "#e8c33d" : "var(--dim)" }}>
                          {r === 0 ? "☆" : "★"}
                        </span>
                      </button>
                    ))}
                  </span>
                  <span aria-label="Color label filter" className="flex shrink-0 items-center">
                    {COLOR_LABELS.map((c) => (
                      <button key={c || "none"} type="button"
                        className="flex h-9 w-8 shrink-0 items-center justify-center"
                        aria-label={c ? `Filter ${c} label` : "Show all color labels"}
                        aria-pressed={labelFilter === c}
                        onClick={() => setLabelFilter(c)}>
                        <span aria-hidden className="h-4 w-4 rounded-full border border-[var(--border2)]"
                          style={{
                            background: c ? LABEL_HEX[c] : "transparent",
                            outline: labelFilter === c ? "2px solid var(--accent)" : undefined,
                            outlineOffset: 1,
                          }} />
                      </button>
                    ))}
                  </span>
                  <select className={`${inputCls} h-10`} value={filter} aria-label="Approval filter"
                    onChange={(e) => setFilter(e.target.value as typeof filter)}>
                    <option value="all">All</option>
                    <option value="approved">Approved</option>
                    <option value="rejected">Rejected</option>
                  </select>
                  <select className={`${inputCls} h-10`} value={sort} aria-label="Sort thumbnails"
                    onChange={(e) => setSort(e.target.value as typeof sort)}>
                    <option value="date">Sort: date</option>
                    <option value="name">Sort: name</option>
                    <option value="rank">Sort: rating</option>
                  </select>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-2">
                {allPhotos.length === 0 ? (
                  <p className="p-4 text-sm text-[var(--dim)]">No photos yet.</p>
                ) : photos.length === 0 ? (
                  <p className="p-4 text-sm text-[var(--dim)]">No photos match the current filter.</p>
                ) : (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
                    {photos.map((p) => {
                      const checked = checkedIds.has(p.id);
                      return (
                      <article key={p.id}
                        className={`min-w-0 border bg-[var(--surface)] ${
                          selectMode && checked
                            ? "border-2 border-[var(--accent)]"
                            : selected?.id === p.id
                              ? "border-[var(--accent)]"
                              : "border-[var(--border)]"
                        } ${p.approved || selectMode ? "" : "opacity-70"}`}>
                        <button type="button" className="relative block w-full"
                          aria-label={selectMode
                            ? `${checked ? "Uncheck" : "Check"} ${p.name} for deletion`
                            : `Open ${p.name} in Editor`}
                          aria-pressed={selectMode ? checked : undefined}
                          onClick={() => {
                            if (selectMode) toggleChecked(p.id);
                            else { setSelectedId(p.id); setTab("editor"); }
                          }}>
                          {thumb(p) ? (
                            <img src={thumb(p) ?? ""} alt={`Preview of ${p.name}`}
                              className="aspect-[3/2] w-full object-cover" />
                          ) : (
                            <span className="flex aspect-[3/2] items-center justify-center bg-[var(--surface2)] text-xs text-[var(--dim)]">
                              no preview — render
                            </span>
                          )}
                          {selectMode && (
                            <span aria-hidden
                              className={`absolute left-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-[4px] border text-base font-bold ${
                                checked
                                  ? "border-[#2f6db3] bg-[var(--accent)] text-[var(--on-accent)]"
                                  : "border-[var(--border2)] bg-black/50 text-transparent"
                              }`}>
                              ✓
                            </span>
                          )}
                          {isDuplicateCopy(p) && (
                            <span className="absolute right-1.5 top-1.5 bg-[#5a3535] px-1.5 py-0.5 text-xs font-semibold text-[#f3c1c1]">
                              Duplicate
                            </span>
                          )}
                        </button>
                        <div className="flex flex-col gap-1 px-2 py-1.5">
                          <p className="h-5 truncate text-sm font-medium" title={p.name}>{p.name}</p>
                          <p className="h-4 truncate text-xs text-[var(--dim)]">
                            {fmtBytes(p.size)} · {p.source}
                            {p.id === brightestId ? " · Brightest" : p.id === darkestId ? " · Darkest" : ""}
                            {isDuplicateCopy(p) ? " · duplicate copy" : ""}
                            {p.afterStale ? " · recipe changed" : ""}
                          </p>
                          {selectMode ? (
                            <button type="button"
                              className={`${checked ? btnPrimary : btn} h-11 w-full`}
                              aria-label={`${checked ? "Uncheck" : "Check"} ${p.name}`}
                              aria-pressed={checked}
                              onClick={() => toggleChecked(p.id)}>
                              {checked ? "✓ Selected" : "Tap to select"}
                            </button>
                          ) : (
                            <>
                              <div className="flex h-9 items-center">
                                {[1, 2, 3, 4, 5].map((r) => (
                                  <button key={r} type="button"
                                    className="flex h-9 w-7 shrink-0 items-center justify-center text-base"
                                    aria-label={`Rate ${p.name} ${r} stars`}
                                    aria-pressed={p.rank === r}
                                    onClick={() => updatePhoto.mutate({ photoId: p.id, rank: p.rank === r ? 0 : r })}>
                                    <span style={{ color: p.rank >= r ? "#e8c33d" : "var(--dim)" }}>★</span>
                                  </button>
                                ))}
                                <span className="flex-1" />
                                <button type="button"
                                  className="flex h-9 shrink-0 items-center gap-1 px-1 text-xs text-[var(--dim)]"
                                  aria-label={`Color label for ${p.name}${p.colorLabel ? `: ${p.colorLabel}` : ""}`}
                                  aria-expanded={expandedLabelId === p.id}
                                  onClick={() => setExpandedLabelId(expandedLabelId === p.id ? "" : p.id)}>
                                  <span aria-hidden className="h-3.5 w-3.5 rounded-full border border-[var(--border2)]"
                                    style={{ background: p.colorLabel ? LABEL_HEX[p.colorLabel] : "transparent" }} />
                                  Label {expandedLabelId === p.id ? "▾" : "▸"}
                                </button>
                              </div>
                              {expandedLabelId === p.id && (
                                <div className="flex h-11 items-center" role="group"
                                  aria-label={`Choose color label for ${p.name}`}>
                                  {COLOR_LABELS.map((c) => (
                                    <button key={c || "none"} type="button"
                                      className="flex h-11 min-w-0 flex-1 items-center justify-center"
                                      aria-label={c ? `Label ${p.name} ${c}` : `Clear color label for ${p.name}`}
                                      aria-pressed={p.colorLabel === c}
                                      onClick={() => {
                                        updatePhoto.mutate({
                                          photoId: p.id,
                                          colorLabel: c as typeof c,
                                        });
                                        setExpandedLabelId("");
                                      }}>
                                      <span aria-hidden className="flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border2)] text-xs text-white"
                                        style={{
                                          background: c ? LABEL_HEX[c] : "transparent",
                                          outline: p.colorLabel === c ? "2px solid #fff" : undefined,
                                          outlineOffset: 1,
                                        }}>
                                        {c === "" ? "✕" : ""}
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              )}
                              <div className="flex gap-1">
                                <button type="button"
                                  className={`${p.approved ? btnPrimary : btn} h-11 min-w-0 flex-1 truncate px-1 text-xs`}
                                  aria-label={`${p.approved ? "Reject" : "Approve"} ${p.name}`}
                                  aria-pressed={p.approved}
                                  onClick={() => updatePhoto.mutate({ photoId: p.id, approved: !p.approved })}>
                                  {p.approved ? "Approved ✓" : "Rejected"}
                                </button>
                                <button type="button" className={`${btn} h-11 shrink-0 px-2 text-xs`}
                                  aria-label={`Render previews for ${p.name}`}
                                  onClick={async () => {
                                    await saveSeries.mutateAsync().catch(() => undefined);
                                    queue.mutate({ photoIds: [p.id], kind: "preview-before" });
                                    queue.mutate({ photoIds: [p.id], kind: "preview-after" });
                                  }}>
                                  Preview
                                </button>
                                <button type="button"
                                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded border border-[#8a4d4d] bg-[var(--panel)] text-[#f0a0a0] active:bg-[#5a3535]"
                                  aria-label={`Delete ${p.name}`}
                                  title={`Delete ${p.name} from this editor`}
                                  onClick={() => askDelete([p])}>
                                  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden fill="none"
                                    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                                    <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7" />
                                    <path d="M10 11v6M14 11v6" />
                                  </svg>
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      </article>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* Batch Edit panel */}
            <aside className="stable-scroll shrink-0 overflow-y-auto border-t border-[var(--border)] bg-[var(--surface)] lg:w-72 lg:border-l lg:border-t-0" aria-label="Batch Edit panel">
              <div className="flex items-center gap-1 border-b border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs">
                <span className="font-semibold">Batch Edit</span>
                <span className="flex-1" />
                {undoRedoButtons}
                <button type="button" className={`${btn} w-[4.75rem] shrink-0`} disabled={saveSeries.isPending}
                  onClick={() => saveSeries.mutate()}>
                  {saveSeries.isPending ? "Saving…" : "Save"}
                </button>
              </div>
              {detailTools}
              <div className="p-2">{historyPanel}</div>
            </aside>
          </div>
        )}

        {tab === "editor" && (
          <div className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
            {/* Canvas + filmstrip (photo selection). No Navigator panel:
                the filmstrip below the canvas is the selection view, and
                the histogram lives in the Processing Profiles header. */}
            <section className="flex min-w-0 flex-1 flex-col bg-[var(--canvas)]" aria-label="Editor canvas">
              <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs">
                {undoRedoButtons}
                <button type="button" className={`${showBefore ? btnPrimary : btn} shrink-0`}
                  aria-pressed={showBefore}
                  disabled={compareOn}
                  title={compareOn
                    ? "Compare is on — drag the wipe, or hold to peek at Before"
                    : "Toggle between the neutral before preview and the current recipe"}
                  onClick={() => setShowBefore(!showBefore)}>
                  {showBefore ? "Before (neutral)" : "After (recipe)"}
                </button>
                <button type="button"
                  className={`${compareOn ? btnPrimary : btn} w-[6.75rem] shrink-0`}
                  aria-pressed={compareOn}
                  disabled={!selected}
                  title={comparePair?.kind === "ai"
                    ? `Compare wipe: ${comparePair.beforePhoto.name} (Before) vs ${comparePair.afterPhoto.name} (After) — drag, hold to peek`
                    : "Compare wipe: Before (left) vs After (right) — drag, hold to peek"}
                  onClick={() => {
                    if (!compareOn) {
                      setShowBefore(false);
                      setZoom100(false);
                    }
                    setCompareOn(!compareOn);
                  }}>
                  ⇆ Compare
                </button>
                <button type="button" className={`${btn} shrink-0`} aria-pressed={zoom100}
                  disabled={compareOn}
                  title={compareOn ? "Compare fits both sides to the canvas" : undefined}
                  onClick={() => setZoom100(!zoom100)}>
                  {zoom100 ? "100%" : "Fit"}
                </button>
                {selected && (
                  <>
                    <button type="button" className={selected.approved ? btnPrimary : btn}
                      aria-label={`${selected.approved ? "Reject" : "Approve"} ${selected.name}`}
                      onClick={() => updatePhoto.mutate({ photoId: selected.id, approved: !selected.approved })}>
                      {selected.approved ? "Approved ✓" : "Rejected — approve"}
                    </button>
                    <button type="button" className={btn}
                      onClick={async () => {
                        await applyChainRef.current.catch(() => undefined);
                        await saveSeries.mutateAsync().catch(() => undefined);
                        queue.mutate({ photoIds: [selected.id], kind: "preview-before" });
                        queue.mutate({ photoIds: [selected.id], kind: "preview-after" });
                      }}>
                      Render preview
                    </button>
                    <button type="button"
                      className="h-10 shrink-0 rounded border border-[#8a4d4d] bg-[var(--panel)] px-2.5 text-sm font-semibold text-[#f0a0a0] active:bg-[#5a3535]"
                      aria-label={`Delete ${selected.name}`}
                      onClick={() => askDelete([selected])}>
                      Delete photo
                    </button>
                    <PerPhotoTweaks photo={selected} onNotice={setNotice} onError={fail} invalidate={invalidate}
                      onSaved={(tweakExposure, tweakTemp) => {
                        if (!sliders) return;
                        flushBurst();
                        recordStep(`Per-photo sidecar (${selected.name})`,
                          makeSnapshot(baseProfileId ?? "", sliders, {
                            [selected.id]: { exposure: tweakExposure, temp: tweakTemp },
                          }));
                      }} />
                  </>
                )}
                <span className="flex-1" />
                <button type="button" className={btn}
                  disabled={allPhotos.length === 0}
                  onClick={() => void renderAllPreviews()}>
                  Render all previews
                </button>
                <button type="button" className={btnPrimary}
                  disabled={allPhotos.every((p) => !p.approved)}
                  onClick={() => void queueExports()}>
                  Put approved in Queue
                </button>
              </div>
              <div className="relative flex flex-1 items-center justify-center overflow-auto p-2">
                {previewRendering && !showBefore &&
                  (!compareOn || comparePair?.kind !== "ai") && (
                  <p role="status"
                    className={`absolute z-20 border border-[var(--border)] bg-[var(--panel)] px-2 py-1 text-xs font-semibold text-[var(--text)] ${compareOn ? "bottom-2 left-2" : "left-2 top-2"}`}>
                    Rendering preview…
                  </p>
                )}
                {!previewRendering && !showBefore && selected?.afterStale &&
                  (!compareOn || comparePair?.kind !== "ai") && (
                  <p role="status"
                    className={`absolute z-20 border border-[#8a6d2f] bg-[#4d4226] px-2 py-1 text-xs text-[#f0d9a0] ${compareOn ? "bottom-2 left-2" : "left-2 top-2"}`}>
                    Recipe changed — this preview is stale. Render preview to update it.
                  </p>
                )}
                {!selected ? (
                  <p className="text-sm text-[var(--dim)]">Add photos in the File Browser first.</p>
                ) : compareOn ? (
                  !comparePair ? (
                    <CompareFallback
                      message="Compare could not be set up for this photo. Your photos and edits are untouched."
                      onExit={() => setCompareOn(false)}
                    />
                  ) : comparePair.beforeUrl && comparePair.afterUrl ? (
                    <CompareErrorBoundary
                      onExit={() => setCompareOn(false)}
                      resetKey={`${comparePair.beforePhoto.id}|${comparePair.afterPhoto.id}|${comparePair.beforeUrl}|${comparePair.afterUrl}`}>
                      <CompareSlider
                        beforeUrl={comparePair.beforeUrl}
                        afterUrl={comparePair.afterUrl}
                        beforeName={comparePair.beforePhoto.name}
                        afterName={comparePair.afterPhoto.name}
                        percent={comparePercent}
                        onPercentChange={setComparePercent}
                        onExit={() => setCompareOn(false)}
                        note={comparePair.note}
                        dimAfter={previewRendering && comparePair.kind !== "ai"}
                      />
                    </CompareErrorBoundary>
                  ) : (
                    <CompareFallback
                      message={
                        `Compare needs the ${!comparePair.beforeUrl ? "Before" : "After"} preview ` +
                        `of ${!comparePair.beforeUrl
                          ? comparePair.beforePhoto.name
                          : comparePair.afterPhoto.name} first.` +
                        (comparePair.note ? ` ${comparePair.note}.` : "")
                      }
                      onExit={() => setCompareOn(false)}>
                      {!selected.inputReady ? (
                        <RestoreButton photo={selected} onNotice={setNotice} onError={fail} invalidate={invalidate} />
                      ) : (
                        <button type="button" className={btn}
                          onClick={() => {
                            const ids = [...new Set([
                              comparePair.beforePhoto.id, comparePair.afterPhoto.id,
                            ])];
                            queue.mutate({ photoIds: ids, kind: "preview-before" });
                            queue.mutate({ photoIds: ids, kind: "preview-after" });
                          }}>
                          Render previews
                        </button>
                      )}
                    </CompareFallback>
                  )
                ) : (showBefore ? selected.beforeUrl : selected.afterUrl) ? (
                  <img
                    src={(showBefore ? selected.beforeUrl : selected.afterUrl) ?? ""}
                    alt={`${showBefore ? "Before" : "After"} preview of ${selected.name}`}
                    className={`${zoom100 ? "max-w-none" : "max-h-full max-w-full object-contain"}${previewRendering && !showBefore ? " opacity-70" : ""}`}
                    onLoad={(e) => {
                      if (!showBefore) {
                        void measureLuma(selected, e.currentTarget, updatePhoto.mutate);
                      }
                    }}
                  />
                ) : (
                  <div className="text-center">
                    <p className="text-sm text-[var(--dim)]">
                      No {showBefore ? "before" : "after"} preview of {selected.name} yet.
                    </p>
                    {!selected.inputReady && (
                      <RestoreButton photo={selected} onNotice={setNotice} onError={fail} invalidate={invalidate} />
                    )}
                  </div>
                )}
              </div>
              {/* Filmstrip */}
              <div className="flex gap-1 overflow-x-auto border-t border-[var(--border)] bg-[var(--surface2)] p-1" aria-label="Filmstrip">
                {allPhotos.map((p) => (
                  <button key={p.id} type="button"
                    className={`shrink-0 border ${selected?.id === p.id ? "border-[var(--accent)]" : "border-[var(--border)]"}`}
                    aria-label={`Select ${p.name}`}
                    aria-pressed={selected?.id === p.id}
                    onClick={() => setSelectedId(p.id)}>
                    {thumb(p) ? (
                      <img src={thumb(p) ?? ""} alt="" className="h-12 w-[72px] object-cover" />
                    ) : (
                      <span className="flex h-12 w-[72px] items-center justify-center text-xs text-[var(--dim)]">
                        {p.name.slice(0, 8)}
                      </span>
                    )}
                  </button>
                ))}
                {allPhotos.length === 0 && <span className={`${dimCls} px-2 py-3`}>Filmstrip is empty.</span>}
              </div>
            </section>

            {/* Processing Profiles. The header block above the tools has
                a fixed height in every state (rendering / applied /
                neutral) so adjusting a slider never shifts the panel. */}
            <aside className="stable-scroll shrink-0 overflow-y-auto border-t border-[var(--border)] bg-[var(--surface)] lg:w-80 lg:border-l lg:border-t-0" aria-label="Processing Profiles panel">
              <p className={panelHeadCls}>Processing Profiles</p>
              {/* Compact histogram + one-line photo caption, fixed height
                  in every state so the tools below never shift. */}
              <div className="px-2 pt-2">
                <Histogram src={selected
                  ? (compareOn && comparePair?.afterUrl
                      ? comparePair.afterUrl
                      : (showBefore ? selected.beforeUrl : selected.afterUrl) ?? thumb(selected))
                  : null} />
                <p className={`${dimCls} flex h-5 items-center truncate`}
                  title={selected ? selected.name : undefined}>
                  {selected
                    ? `${selected.name} · ${fmtBytes(selected.size)}${selected.meanLuma !== null ? ` · mean luma ${selected.meanLuma.toFixed(2)}` : ""}${selected.workingCopyReady ? " · fast preview ready" : ""}`
                    : "No photo selected"}
                </p>
              </div>
              <div className="flex items-center gap-1 px-2 py-1">
                <select className={`${inputCls} min-w-0 flex-1`} value={baseProfileId ?? ""}
                  aria-label="Base processing profile"
                  onChange={(e) => applyProfile(e.target.value)}>
                  <option value="">(Neutral)</option>
                  {data.profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}{p.version > 1 ? ` (v${p.version})` : ""}
                    </option>
                  ))}
                </select>
                <button type="button" className={`${btn} shrink-0`} onClick={() => setShowProfiles(true)}>
                  Load…
                </button>
                <button type="button" className={`${btn} w-[4.75rem] shrink-0`} disabled={saveSeries.isPending}
                  onClick={() => saveSeries.mutate()}>
                  {saveSeries.isPending ? "Saving…" : "Save"}
                </button>
              </div>
              <p role="status" className="flex h-6 items-center px-2 text-xs font-semibold text-[var(--text)]">
                <span className="min-w-0 truncate">
                  {previewRendering
                    ? "Rendering preview…"
                    : baseProfile
                      ? `${baseProfile.name} applied`
                      : "Neutral recipe"}
                </span>
              </p>
              {/* Muse: Optimal edit — fixed-size buttons and a
                  fixed-height rationale box, so applying it (or moving
                  sliders afterwards) never shifts the panel. */}
              <div className="border-b border-[var(--border)] px-2 py-2">
                <div className="flex h-9 gap-1">
                  <button type="button" className={`${btnPrimary} h-9 min-w-0 flex-1`}
                    disabled={optimalBusy}
                    aria-label="Muse: Optimal edit for the selected photo"
                    title="Muse analyzes the selected photo and applies its optimal edit as one undoable step"
                    onClick={() => void applyOptimalEdit()}>
                    {optimalBusy ? "Muse is analyzing…" : "✦ Muse: Optimal edit"}
                  </button>
                </div>
                {/* AI mode: scenario pull-down + strength + Apply.
                    Result is a new AI-labelled photo; original kept. */}
                <div className="mt-2 border-t border-[var(--border)] pt-2">
                  <div className="flex h-9 gap-1">
                    <select className={`${inputCls} h-9 min-w-0 flex-1`}
                      value={aiScenarioId}
                      aria-label="AI mode scenario"
                      onChange={(e) => { setAiScenarioId(e.target.value); setAiError(""); }}>
                      {AI_SCENARIOS.map((s) => (
                        <option key={s.id} value={s.id}>{s.label}</option>
                      ))}
                    </select>
                    <select className={`${inputCls} h-9 w-[6.5rem] shrink-0`}
                      value={aiStrength}
                      aria-label="AI mode strength"
                      disabled={aiScenarioDef?.inApp}
                      onChange={(e) => setAiStrength(e.target.value as AiStrength)}>
                      <option value="subtle">Subtle</option>
                      <option value="standard">Standard</option>
                      <option value="strong">Strong</option>
                    </select>
                  </div>
                  {(aiScenarioDef?.needsText || aiScenarioDef?.optionalText) && (
                    <div className="mt-1 flex h-9 gap-1">
                      <input {...FIELDS.startAiEdit.text} className={`${inputCls} h-9 min-w-0 flex-1`}
                        value={aiText}
                        aria-label={aiScenarioDef.textAriaLabel ?? (aiScenarioDef.id === "custom"
                          ? "Custom AI instruction"
                          : "Caption text to add to the photo")}
                        placeholder={aiScenarioDef.textPlaceholder ?? (aiScenarioDef.id === "custom"
                          ? "Describe the edit…"
                          : "Caption — 中文 / English")}
                        onChange={(e) => setAiText(e.target.value)} />
                      {aiScenarioDef.id === "add-text" && (
                        <select className={`${inputCls} h-9 w-[6.5rem] shrink-0`}
                          value={aiPlacement}
                          aria-label="Caption placement"
                          onChange={(e) => setAiPlacement(e.target.value as "bottom" | "top")}>
                          <option value="bottom">Bottom</option>
                          <option value="top">Top</option>
                        </select>
                      )}
                    </div>
                  )}
                  <button type="button" className={`${btnPrimary} mt-1 h-9 w-full`}
                    disabled={aiBusy || latestAiJob?.status === "pending"}
                    aria-label={`Apply AI mode: ${aiScenarioDef?.label ?? ""}`}
                    title="AI-edited copy is added as a new photo; the original stays untouched"
                    onClick={() => void applyAiMode()}>
                    {aiBusy
                      ? "Working…"
                      : latestAiJob?.status === "pending"
                        ? `AI ${latestAiJob.scenarioLabel} working…`
                        : `✦ Apply AI mode — ${aiScenarioDef?.label ?? ""}`}
                  </button>
                  <p className={`${dimCls} flex h-5 items-center truncate`}
                    title={aiScenarioDef?.hint}>
                    {aiScenarioDef?.hint}
                  </p>
                  {aiError ? (
                    <div role="alert" aria-label="AI mode error"
                      className="mt-1 min-w-0 max-w-full rounded border border-[var(--border)] border-l-4 border-l-[#e57373] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)]">
                      <p className="min-w-0 leading-snug [overflow-wrap:anywhere]">
                        <span className="font-semibold">AI mode: </span>{aiError}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <button type="button" className={`${btn} h-8 shrink-0 px-2.5 text-xs`}
                          aria-label="Dismiss AI mode error"
                          onClick={() => setAiError("")}>
                          Dismiss
                        </button>
                      </div>
                    </div>
                  ) : showAiBanner ? (
                    renderAiBanner("panel")
                  ) : (
                    <p className={`${dimCls} flex h-5 items-center truncate`}>
                      AI result appears as a new photo.
                    </p>
                  )}
                </div>
                <div className="mt-1 flex h-9 gap-1">
                  <button type="button" className={`${btn} h-9 min-w-0 flex-1`}
                    aria-label="Export PP3 for Windows RawTherapee"
                    title="Download the merged full profile (.pp3) for desktop RawTherapee 5.12 on Windows"
                    onClick={exportPp3ForWindows}>
                    Export PP3 for Windows
                  </button>
                  <button type="button" className={`${btn} h-9 w-24 shrink-0`}
                    aria-label="Copy PP3 text for Windows RawTherapee"
                    onClick={() => void copyPp3ForWindows()}>
                    Copy PP3
                  </button>
                </div>
                <div className="stable-scroll mt-1 h-[7.5rem] overflow-y-auto border border-[var(--border)] bg-[var(--surface2)] px-2 py-1"
                  role="status" aria-label="Muse optimal edit rationale">
                  {optimalError ? (
                    <p role="alert" className="text-xs text-[var(--bad)]">{optimalError}</p>
                  ) : optimalInfo ? (
                    <>
                      <p className="text-xs font-semibold text-[var(--text)]">
                        Muse: Optimal edit — {optimalInfo.photoName}
                      </p>
                      <ul className="mt-0.5 list-disc pl-4 text-xs text-[var(--dim)]">
                        {optimalInfo.rationale.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                      {optimalInfo.warnings.map((line) => (
                        <p key={line} role="alert" className="mt-1 text-xs text-[#f0d9a0]">{line}</p>
                      ))}
                    </>
                  ) : (
                    <p className={dimCls}>Reasoning appears here.</p>
                  )}
                  {pp3Note && <p className="mt-1 text-xs text-[var(--text)]">{pp3Note}</p>}
                </div>
              </div>
              <p className={`${dimCls} truncate px-2 pb-1`}
                title="Tools layer over the base profile and re-render automatically. Fast preview uses a cached 1280 px working copy (sharpening / noise / wavelet approximate); exports render full-res exact.">
                neutral → {baseProfile ? baseProfile.name : "(no base)"} → tools → sidecar
                {" · "}preview 1280 px approx. · exports full-res
              </p>
              {baseProfile && baseProfile.externalRefs.some((r) => !r.present) && (
                <p role="alert" className="mx-2 mb-1 border border-[#8a6d2f] bg-[#4d4226] px-2 py-1 text-xs text-[#f0d9a0]">
                  ⚠ Missing:{" "}
                  {baseProfile.externalRefs.filter((r) => !r.present).map((r) => r.basename).join(", ")}
                  {" "}— upload in Load… → Reference files. Fallback may differ.
                </p>
              )}
              {exposurePanel}
              {shadowsPanel}
              {sliders && (
                <Tool title="White Balance" enabled={sliders.wbEnabled}
                  onEnabled={(v) => set({ wbEnabled: v })}
                  onReset={() => set({ temperature: 5500, green: 1 })}>
                  <RtSlider label="Temperature" min={2000} max={12000} step={10}
                    value={sliders.temperature} disabled={!sliders.wbEnabled}
                    onChange={(v) => set({ temperature: v })} />
                  <RtSlider label="Tint" min={0.4} max={1.6} step={0.01} decimals={2}
                    value={sliders.green} disabled={!sliders.wbEnabled}
                    onChange={(v) => set({ green: v })} />
                </Tool>
              )}
              {sliders && (
                <Tool title="Vibrance"
                  onReset={() => set({ vibrancePastels: 0, vibranceSaturated: 0 })}>
                  <RtSlider label="Pastels" min={-100} max={100} step={1}
                    value={sliders.vibrancePastels} onChange={(v) => set({ vibrancePastels: v })} />
                  <RtSlider label="Saturated" min={-100} max={100} step={1}
                    value={sliders.vibranceSaturated} onChange={(v) => set({ vibranceSaturated: v })} />
                </Tool>
              )}
              <p className={panelHeadCls}>Detail</p>
              {detailTools}
              <RecipeText
                pp3={seriesPp3}
                onApply={(pp3) => {
                  if (!sliders) return;
                  flushBurst();
                  const nextSliders = pp3ToSliders(pp3, sliders);
                  recordStep("Pasted PP3 values",
                    makeSnapshot(baseProfileId ?? "", nextSliders));
                  dirtyRef.current = true;
                  setSliders(nextSliders);
                  setShowBefore(false);
                  setNotice("Pasted PP3 values loaded into the tools — rendering preview…");
                  scheduleRecipeApply();
                }}
                onNotice={setNotice}
              />
              {/* History / Snapshots (formerly under the Navigator). */}
              <div className="p-2">{historyPanel}</div>
              <SnapshotsPanel
                snapshots={data.snapshots}
                onNotice={setNotice} onError={fail} invalidate={invalidate}
                onApplied={() => {
                  flushBurst();
                  pendingExternalLabelRef.current = { label: "Snapshot applied", at: Date.now() };
                  dirtyRef.current = false;
                  setShowBefore(false);
                  if (selected) {
                    void api.queueRenders({
                      photoIds: [selected.id], kind: "preview-after",
                      format: "jpeg", quality: 92,
                    }).then(() => invalidate()).catch(fail);
                  }
                }}
              />
            </aside>
          </div>
        )}

        {tab === "queue" && queueSettings && (
          <div className="flex flex-1 flex-col lg:min-h-0 lg:flex-row">
            <aside className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] lg:w-44 lg:border-b-0 lg:border-r" aria-label="Queue controls">
              <p className={panelHeadCls}>Queue</p>
              <div className="px-2 py-1">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={queueSettings.autoStart}
                    aria-label="Auto-start queue"
                    onChange={(e) => {
                      queueDirtyRef.current = true;
                      setQueueSettings({ ...queueSettings, autoStart: e.target.checked });
                    }} />
                  Auto-start
                </label>
                <p className={`${dimCls} mt-1`}
                  title="One render at a time; full-res 24MP takes ~11 s. The queue runs while this page is open.">
                  {runningCount} rendering · {queuedCount} queued
                </p>
                {!queueSettings.autoStart && queuedCount > 0 && (
                  <button type="button" className={`${btnPrimary} mt-2 w-full`}
                    onClick={() => setQueueOverride(true)}>
                    Start queue
                  </button>
                )}
                <button type="button" className={`${btnPrimary} mt-2 w-full`}
                  disabled={allPhotos.every((p) => !p.approved)}
                  onClick={() => void queueExports()}>
                  Queue approved ({allPhotos.filter((p) => p.approved).length})
                </button>
              </div>
            </aside>

            <section className="min-w-0 flex-1 overflow-y-auto bg-[var(--canvas)] p-2" aria-label="Queue output settings and jobs">
              <div className="grid gap-2 xl:grid-cols-2">
                <div className={panelCls}>
                  <p className={panelHeadCls}>Output Location</p>
                  <div className="flex flex-col gap-1 px-2 py-2 text-sm">
                    <label className="flex items-center gap-2">
                      <input type="radio" name="output-mode" checked={queueSettings.outputMode === "template"}
                        aria-label="Use template"
                        onChange={() => { queueDirtyRef.current = true; setQueueSettings({ ...queueSettings, outputMode: "template" }); }} />
                      Use template
                      <input {...FIELDS.setQueueSettings.template} className={`${inputCls} mono min-w-0 flex-1`} value={queueSettings.template}
                        aria-label="Output template"
                        onChange={(e) => { queueDirtyRef.current = true; setQueueSettings({ ...queueSettings, template: e.target.value }); }} />
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="radio" name="output-mode" checked={queueSettings.outputMode === "folder"}
                        aria-label="Save to folder"
                        onChange={() => { queueDirtyRef.current = true; setQueueSettings({ ...queueSettings, outputMode: "folder" }); }} />
                      Save to folder
                      <input {...FIELDS.setQueueSettings.folder} className={`${inputCls} min-w-0 flex-1`} value={queueSettings.folder}
                        aria-label="Save to folder name"
                        onChange={(e) => { queueDirtyRef.current = true; setQueueSettings({ ...queueSettings, folder: e.target.value }); }} />
                    </label>
                    <p className={dimCls}>
                      {selected
                        ? `Destination preview: ${queueSettings.outputMode === "template"
                            ? queueSettings.template.replace("%p1", seriesName || "Series").replace("%f", selected.name.replace(/\.[^.]+$/, ""))
                            : `${queueSettings.folder}/${selected.name.replace(/\.[^.]+$/, "")}`}.${exportFormat === "tiff" ? "tif" : "jpg"}`
                        : "Select a thumbnail to preview its destination path here."}
                    </p>
                  </div>
                </div>
                <div className={panelCls}>
                  <p className={panelHeadCls}>File Format</p>
                  <div className="flex flex-col gap-1 px-2 py-2 text-sm">
                    <label className="flex items-center gap-2">
                      File format:
                      <select className={`${inputCls} flex-1`} value={queueSettings.format}
                        aria-label="Export file format"
                        onChange={(e) => {
                          queueDirtyRef.current = true;
                          setQueueSettings({ ...queueSettings, format: e.target.value as QueueSettings["format"] });
                        }}>
                        <option value="tiff16">TIFF (16-bit)</option>
                        <option value="tiff16-uncompressed">TIFF (16-bit) uncompressed</option>
                        <option value="jpeg">JPEG</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={queueSettings.format === "tiff16-uncompressed"}
                        aria-label="Uncompressed TIFF" disabled={queueSettings.format === "jpeg"}
                        onChange={(e) => {
                          queueDirtyRef.current = true;
                          setQueueSettings({ ...queueSettings, format: e.target.checked ? "tiff16-uncompressed" : "tiff16" });
                        }} />
                      Uncompressed TIFF
                    </label>
                    <label className="flex items-center gap-2 text-[var(--dim)]">
                      <input type="checkbox" checked={queueSettings.bigTiff} disabled
                        aria-label="BigTIFF (not wired yet)" />
                      BigTIFF (no metadata support) — not wired yet
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={queueSettings.saveParams}
                        aria-label="Save processing parameters with image"
                        onChange={(e) => { queueDirtyRef.current = true; setQueueSettings({ ...queueSettings, saveParams: e.target.checked }); }} />
                      Save processing parameters with image
                    </label>
                    {queueSettings.format === "jpeg" && (
                      <RtSlider label="JPEG quality" min={50} max={100} step={1}
                        value={queueSettings.jpegQuality}
                        onChange={(v) => { queueDirtyRef.current = true; setQueueSettings({ ...queueSettings, jpegQuality: v }); }} />
                    )}
                    <button type="button" className={`${btn} self-start`} disabled={saveQueue.isPending}
                      onClick={() => saveQueue.mutate()}>
                      {saveQueue.isPending ? "Saving…" : "Save queue settings"}
                    </button>
                  </div>
                </div>
              </div>

              <div className={`${panelCls} mt-2`}>
                <p className={panelHeadCls}>Queue ({data.renders.filter((r) => r.status === "queued" || r.status === "running").length} active)</p>
                {data.renders.length === 0 ? (
                  <p className={`${dimCls} px-2 py-2`}>Queue is empty.</p>
                ) : (
                  <ul>
                    {data.renders.slice(0, 30).map((r) => {
                      const p = allPhotos.find((x) => x.id === r.photoId);
                      return (
                        <li key={r.id} className="flex items-center gap-2 border-b border-[var(--border)] px-2 py-1 text-sm">
                          {p && thumb(p) ? (
                            <img src={thumb(p) ?? ""} alt="" className="h-9 w-[54px] object-cover" />
                          ) : (
                            <span className="flex h-9 w-[54px] items-center justify-center bg-[var(--surface2)] text-xs text-[var(--dim)]">—</span>
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{r.photoName}</span>
                            <span className={dimCls}>
                              {r.kind}{r.kind === "export" ? ` · ${r.format}` : ""}
                              {r.ms !== null ? ` · ${(r.ms / 1000).toFixed(1)}s` : ""}
                              {r.status === "failed" ? ` · ${r.detail}` : ""}
                            </span>
                          </span>
                          <span className="mono text-xs">{r.status}</span>
                          {(r.status === "queued" || r.status === "running") && (
                            <CancelButton renderId={r.id} invalidate={invalidate} onError={fail} />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div className={`${panelCls} mt-2`}>
                <p className={panelHeadCls}>Exports</p>
                <ExportsList
                  exports={data.exports}
                  seriesName={seriesName ?? ""}
                  jobs={data.bridgeJobs}
                  saveParams={queueSettings.saveParams}
                  cfg={data.cloudDrive}
                  templateFolder={queueSettings.outputMode === "folder"
                    ? queueSettings.folder
                    : queueSettings.template
                        .replace("%p1", seriesName || "Series")
                        .replace(/\/%f$/, "")}
                  onHelp={() => setShowCloudHelp(true)}
                  onNotice={setNotice}
                  onError={fail}
                  invalidate={invalidate}
                />
              </div>

              <details className={`${panelCls} mt-2`}>
                <summary className={`${panelHeadCls} cursor-pointer`}>How storage works</summary>
                <ul className="list-disc px-6 py-2 text-sm text-[var(--dim)]">
                  <li>
                    This Space cannot browse {data.cloudDrive.driveName} directly — no Space
                    can call another Space's storage. Import/export runs through Muse
                    carrying files between the two apps (the Muse Cloud Drive
                    button beside Add photos imports and exports; the Queue tab
                    also saves exports per file).
                    Originals are never modified.{" "}
                    <button type="button" className="underline"
                      onClick={() => setShowCloudHelp(true)}>
                      Connect Muse Cloud Drive — setup instructions
                    </button>
                  </li>
                  <li>
                    Originals and reference files (DCP/ICC/HaldCLUT) live in this editor's
                    private storage plus a durable engine copy. Each render materializes
                    the original and its referenced files inside one engine call and
                    path-remaps the profile layer copies to them — profile originals are
                    never rewritten. If an engine copy is missing, the Editor offers a
                    one-tap restore from the stored file.
                  </li>
                  <li>
                    The engine is your fork build (dev @ {engine?.forkCommit.slice(0, 7) ?? "ed85e66"})
                    as a relocatable bundle inside this Space (rt-engine/), invoked unmodified
                    as a separate GPL-3.0 tool. Rebuild notes: rt-engine/BUILD-ENGINE.md.
                    The Lightroom-like Batch Editor remains untouched as your fallback.
                  </li>
                </ul>
              </details>
            </section>
          </div>
        )}
      </div>

      {pendingDelete && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-3"
          role="alertdialog" aria-modal="true" aria-label="Confirm delete photo">
          <div className="w-full max-w-sm border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]">
            <div className="border-b border-[var(--border)] bg-[var(--panel)] px-3 py-2">
              <h2 className="text-sm font-semibold">
                {pendingDelete.length === 1
                  ? "Remove this photo from the editor?"
                  : `Remove ${pendingDelete.length} photos from the editor?`}
              </h2>
            </div>
            <div className="px-3 py-3">
              <ul className="max-h-32 overflow-y-auto text-sm">
                {pendingDelete.slice(0, 8).map((ph) => (
                  <li key={ph.id} className="truncate py-0.5">
                    {ph.name} <span className={dimCls}>({fmtBytes(ph.size)} · {ph.source})</span>
                  </li>
                ))}
                {pendingDelete.length > 8 && (
                  <li className={dimCls}>…and {pendingDelete.length - 8} more</li>
                )}
              </ul>
              <p className="mt-2 text-sm text-[var(--dim)]">
                Remove from editor? Cloud Drive original untouched.
                Previews and exports of {pendingDelete.length === 1 ? "it" : "them"} in
                this editor are removed too.
              </p>
              {deleteError && (
                <p role="alert" className="mt-2 border border-[#8a4d4d] bg-[#5a3535] px-2 py-1 text-xs text-[#f3c1c1]">
                  Could not delete: {deleteError}
                </p>
              )}
            </div>
            <div className="flex gap-2 border-t border-[var(--border)] px-3 py-2 pb-safe">
              <button type="button" className={`${btn} h-12 flex-1`}
                disabled={deleting}
                onClick={() => setPendingDelete(null)}>
                Cancel
              </button>
              <button type="button"
                className="h-12 flex-1 rounded border border-[#8a4d4d] bg-[#7a3535] font-semibold text-white disabled:opacity-50"
                disabled={deleting}
                aria-label={pendingDelete.length === 1
                  ? `Confirm delete ${pendingDelete[0]?.name ?? "photo"}`
                  : `Confirm delete ${pendingDelete.length} photos`}
                onClick={() => void confirmDelete()}>
                {deleting ? "Deleting…" : pendingDelete.length === 1 ? "Delete" : `Delete ${pendingDelete.length}`}
              </button>
            </div>
          </div>
        </div>
      )}
      {showCloudDrive && (
        <CloudDriveDialog
          cfg={data.cloudDrive}
          jobs={data.bridgeJobs}
          listing={data.bridgeListing}
          exports={data.exports}
          existingFiles={allPhotos.map((ph) => ({ name: ph.name, size: ph.size }))}
          onClose={() => setShowCloudDrive(false)}
          onHelp={() => { setShowCloudDrive(false); setShowCloudHelp(true); }}
          onNotice={setNotice}
          onError={fail}
          invalidate={invalidate}
          onSaveAllExports={(driveName, folder, onProgress) =>
            stageExportsToCloudDrive(
              data.exports, driveName, folder,
              queueSettings?.saveParams ?? true, onProgress,
            )}
        />
      )}
      {showCloudHelp && (
        <CloudHelpDialog
          cfg={data.cloudDrive}
          onClose={() => setShowCloudHelp(false)}
          onNotice={setNotice}
          onError={fail}
          invalidate={invalidate}
        />
      )}
      {showProfiles && (
        <ProfileDialog
          profiles={data.profiles}
          baseProfileId={baseProfileId ?? ""}
          onLoad={(id) => {
            setShowProfiles(false);
            applyProfile(id);
          }}
          onUpload={uploadProfiles}
          references={data.references}
          onUploadReference={uploadReferences}
          onRestoreReference={restoreReference}
          onClose={() => setShowProfiles(false)}
          onNotice={setNotice}
          onError={fail}
          invalidate={invalidate}
        />
      )}
    </div>
  );
}

const lumaSent = new Map<string, string>();
async function measureLuma(
  photo: Photo,
  img: HTMLImageElement,
  mutate: (args: Parameters<typeof api.updatePhoto>[0]) => void,
) {
  if (!photo.afterUrl || lumaSent.get(photo.id) === photo.afterUrl) return;
  lumaSent.set(photo.id, photo.afterUrl);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 64; canvas.height = 64;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return;
    ctx2d.drawImage(img, 0, 0, 64, 64);
    const px = ctx2d.getImageData(0, 0, 64, 64).data;
    let sum = 0;
    for (let i = 0; i < px.length; i += 4) {
      sum += 0.2126 * (px[i] ?? 0) + 0.7152 * (px[i + 1] ?? 0) + 0.0722 * (px[i + 2] ?? 0);
    }
    const mean = sum / (px.length / 4) / 255;
    if (photo.meanLuma === null || Math.abs(photo.meanLuma - mean) > 0.01) {
      mutate({ photoId: photo.id, meanLuma: mean });
    }
  } catch { /* preview is same-origin blob URL; ignore failures */ }
}

function RestoreButton(props: {
  photo: Photo;
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
}) {
  const [restoring, setRestoring] = useState(false);
  async function restore() {
    setRestoring(true);
    try {
      const res = await fetch(props.photo.originalUrl);
      if (!res.ok) throw new Error(`Could not fetch stored original (${res.status}).`);
      const chunks = await blobChunks(await res.blob());
      for (let i = 0; i < chunks.length; i++) {
        await api.uploadChunk({
          ownerKind: "restore", ownerId: props.photo.id, fileName: props.photo.name,
          mime: props.photo.mime, idx: i, total: chunks.length, data: chunks[i] ?? "",
        });
      }
      const done = await api.finishRestore({ photoId: props.photo.id, total: chunks.length });
      props.onNotice(done.ok
        ? `Engine copy of ${props.photo.name} restored.`
        : `Restore failed: ${done.detail}`);
      await props.invalidate();
    } catch (e) {
      props.onError(e);
    } finally {
      setRestoring(false);
    }
  }
  return (
    <p className="mt-2 text-sm text-[var(--bad)]">
      Engine copy not stored yet.{" "}
      <button type="button" className="underline" disabled={restoring}
        onClick={() => void restore()}>
        {restoring ? "Restoring…" : "Restore from stored original"}
      </button>
    </p>
  );
}

function PerPhotoTweaks(props: {
  photo: Photo;
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
  /** Records the saved sidecar values as an undoable History step. */
  onSaved: (tweakExposure: number, tweakTemp: number | null) => void;
}) {
  const { photo } = props;
  const [open, setOpen] = useState(false);
  const [tweak, setTweak] = useState<number | null>(null);
  const [temp, setTemp] = useState<string | null>(null);
  const update = useMutation({
    mutationFn: (args: Parameters<typeof api.updatePhoto>[0]) => api.updatePhoto(args),
    onSuccess: () => props.invalidate(),
    onError: props.onError,
  });
  const tweakValue = tweak ?? photo.tweakExposure;
  const tempValue = temp ?? (photo.tweakTemp === null ? "" : String(photo.tweakTemp));
  return (
    <>
      <button type="button" className={btn} aria-expanded={open}
        onClick={() => setOpen(!open)}>
        Per-photo sidecar
      </button>
      {open && (
        <span className="flex w-full flex-wrap items-end gap-2 pt-1">
          <span className="min-w-52 flex-1">
            <RtSlider label="Exposure tweak (EV)" min={-2} max={2} step={0.01} decimals={2}
              value={tweakValue} onChange={(v) => setTweak(v)} />
          </span>
          <label className="flex items-center gap-1 text-xs">
            WB temp (K)
            <input {...FIELDS.updatePhoto.tweakTemp}
              className={`${inputCls} w-24`} inputMode="numeric"
              aria-label={`Per-photo white balance temperature for ${photo.name}`}
              placeholder="series" value={tempValue}
              onChange={(e) => setTemp(e.target.value.replace(/[^\d]/g, ""))} />
          </label>
          <button type="button" className={btn} disabled={update.isPending}
            onClick={async () => {
              try {
                await update.mutateAsync({
                  photoId: photo.id,
                  tweakExposure: tweakValue,
                  tweakTemp: tempValue === "" ? null : Number(tempValue),
                });
                props.onSaved(tweakValue, tempValue === "" ? null : Number(tempValue));
                setTweak(null); setTemp(null);
                await api.queueRenders({
                  photoIds: [photo.id], kind: "preview-after",
                  format: "jpeg", quality: 92,
                });
                props.onNotice(`Sidecar tweaks saved for ${photo.name} — rendering preview…`);
                await props.invalidate();
              } catch (e) {
                props.onError(e);
              }
            }}>
            Save tweaks
          </button>
          {!photo.inputReady && (
            <RestoreButton photo={photo} onNotice={props.onNotice} onError={props.onError} invalidate={props.invalidate} />
          )}
        </span>
      )}
    </>
  );
}

function SnapshotsPanel(props: {
  snapshots: State["snapshots"];
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
  onApplied: () => void;
}) {
  const [name, setName] = useState("");
  const save = useMutation({
    mutationFn: () => api.saveSnapshot({ name: name.trim() || `Snapshot ${props.snapshots.length + 1}` }),
    onSuccess: () => { setName(""); props.onNotice("Snapshot saved."); props.invalidate(); },
    onError: props.onError,
  });
  const apply = useMutation({
    mutationFn: (snapshotId: string) => api.applySnapshot({ snapshotId }),
    onSuccess: () => { props.onApplied(); props.onNotice("Snapshot applied — rendering preview…"); props.invalidate(); },
    onError: props.onError,
  });
  const remove = useMutation({
    mutationFn: (snapshotId: string) => api.deleteSnapshot({ snapshotId }),
    onSuccess: () => props.invalidate(),
    onError: props.onError,
  });
  return (
    <div className={`${panelCls} m-2 mt-0`}>
      <p className={panelHeadCls}>Snapshots</p>
      <ul className="px-2 py-1">
        {props.snapshots.length === 0 && <li className={dimCls}>No snapshots yet.</li>}
        {props.snapshots.map((s) => (
          <li key={s.id} className="flex items-center gap-1 py-0.5 text-xs">
            <button type="button" className="min-w-0 flex-1 truncate text-left"
              aria-label={`Apply snapshot ${s.name}`}
              onClick={() => apply.mutate(s.id)}>
              {s.name}
            </button>
            <span className={dimCls}>{new Date(s.createdAt).toLocaleDateString()}</span>
            <button type="button" className="px-1 text-[var(--dim)]"
              aria-label={`Delete snapshot ${s.name}`}
              onClick={() => remove.mutate(s.id)}>✕</button>
          </li>
        ))}
      </ul>
      <div className="flex gap-1 px-2 pb-2">
        <input {...FIELDS.saveSnapshot.name} className={`${inputCls} min-w-0 flex-1`} value={name}
          aria-label="Snapshot name" placeholder="Snapshot name"
          onChange={(e) => setName(e.target.value)} />
        <button type="button" className={btn} disabled={save.isPending}
          onClick={() => save.mutate()}>
          Add
        </button>
      </div>
    </div>
  );
}

function RecipeText(props: {
  pp3: string;
  onApply: (pp3: string) => void;
  onNotice: (s: string) => void;
}) {
  const [paste, setPaste] = useState("");
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-[var(--border)] px-2 py-1">
      <button type="button" className="text-xs font-semibold" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} Series adjustment as PP3 (chat tuning)
      </button>
      {open && (
        <div className="mt-1 flex flex-col gap-2">
          <textarea
            className="mono h-32 w-full rounded border border-[var(--border)] bg-[var(--surface2)] p-2 text-xs"
            aria-label="Series adjustment PP3 (read-only)" readOnly
            value={props.pp3 || "(neutral — tools produce no layer)"} />
          <button type="button" className={btn} disabled={!props.pp3}
            onClick={async () => {
              await navigator.clipboard.writeText(props.pp3).catch(() => undefined);
              props.onNotice("Series PP3 copied — paste it to Muse in chat to tune together.");
            }}>
            Copy PP3 for chat tuning
          </button>
          <textarea
            className="mono h-24 w-full rounded border border-[var(--border)] bg-[var(--surface2)] p-2 text-xs"
            aria-label="Paste PP3 to load into tools"
            placeholder={"[Exposure]\nCompensation=0.3\n…"}
            value={paste} onChange={(e) => setPaste(e.target.value)} />
          <button type="button" className={btn} disabled={!paste.trim()}
            onClick={() => props.onApply(paste)}>
            Load pasted values into tools
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Search the catalogue of the owner's Camera_Profiles DCP library (names
 * only — the ~106 MB of DCP bytes are not bundled into this Space). Find a
 * camera profile here, then ask Muse in chat to extract it from its zip
 * and upload it, or upload the .dcp above directly.
 */
function DcpCatalogueSearch(props: { onError: (e: unknown) => void }) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{
    total: number;
    catalogueSize: number;
    results: { brand: string; name: string; size: number; zip: string; uploaded: boolean }[];
  } | null>(null);
  const search = useMutation({
    mutationFn: () => api.searchDcpCatalogue({ query: query.trim() }),
    onSuccess: (r) => setResult(r),
    onError: props.onError,
  });
  return (
    <div className="mt-2">
      <p className="text-xs font-semibold">Camera profile catalogue</p>
      <p className={dimCls}>Names only — ask Muse to extract, or upload the .dcp above.</p>
      <div className="mt-1 flex gap-1">
        <input {...FIELDS.searchDcpCatalogue.query}
          className={`${inputCls} min-w-0 flex-1`} value={query}
          aria-label="Search DCP catalogue by brand or model"
          placeholder="e.g. Leica D-Lux, Sony ZV-E10, Panasonic"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") search.mutate(); }} />
        <button type="button" className={btn} disabled={search.isPending}
          onClick={() => search.mutate()}>
          {search.isPending ? "Searching…" : "Search"}
        </button>
      </div>
      {result && (
        <>
          <p className={`${dimCls} py-1`}>
            {result.total} match{result.total === 1 ? "" : "es"} in catalogue of{" "}
            {result.catalogueSize} DCPs{result.total > result.results.length
              ? ` (showing first ${result.results.length})` : ""}.
          </p>
          <ul className="max-h-40 overflow-y-auto">
            {result.results.map((r) => (
              <li key={`${r.zip}/${r.brand}/${r.name}`} className="py-0.5 text-xs">
                <span className="mono">{r.brand}/{r.name}</span>{" "}
                <span className={dimCls}>
                  {fmtBytes(r.size)} · {r.zip}
                  {r.uploaded ? " · ✓ already uploaded" : ""}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** "Load Processing Parameters…" dialog equivalent: name / size / modified. */
function ProfileDialog(props: {
  profiles: Profile[];
  baseProfileId: string;
  onLoad: (id: string) => void;
  onUpload: (files: FileList | null) => Promise<void>;
  references: State["references"];
  onUploadReference: (files: FileList | null) => Promise<void>;
  onRestoreReference: (ref: State["references"][number]) => Promise<void>;
  onClose: () => void;
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
}) {
  const [selectedId, setSelectedId] = useState(props.baseProfileId);
  const [editText, setEditText] = useState<string | null>(null);
  const [pasteName, setPasteName] = useState("");
  const [pasteText, setPasteText] = useState("");
  const selected = props.profiles.find((p) => p.id === selectedId) ?? props.profiles[0];

  const addPaste = useMutation({
    mutationFn: () => api.addProfile({ name: pasteName.trim(), pp3: pasteText, source: "paste" }),
    onSuccess: () => {
      setPasteName(""); setPasteText("");
      props.onNotice("Profile added as an immutable original.");
      props.invalidate();
    },
    onError: props.onError,
  });
  const saveVersion = useMutation({
    mutationFn: async () => {
      if (!selected || editText === null) throw new Error("Nothing to save.");
      return api.newProfileVersion({
        profileId: selected.id,
        name: selected.name.replace(/ \(v\d+\)$/, ""),
        pp3: editText,
      });
    },
    onSuccess: (r) => {
      setEditText(null);
      props.onNotice(`Saved as version ${r.version}; the original is unchanged.`);
      props.invalidate();
    },
    onError: props.onError,
  });
  const removeReference = useMutation({
    mutationFn: (referenceId: string) => api.deleteReference({ referenceId }),
    onSuccess: () => { props.onNotice("Reference file deleted."); props.invalidate(); },
    onError: props.onError,
  });
  const remove = useMutation({
    mutationFn: (profileId: string) => api.deleteProfile({ profileId }),
    onSuccess: (_r, profileId) => {
      if (profileId === props.baseProfileId) {
        // The applied profile is gone: fall back to Neutral and render.
        props.onNotice("Profile deleted — applying Neutral.");
        props.onLoad("");
      } else {
        props.onNotice("Profile deleted.");
        props.invalidate();
      }
    },
    onError: props.onError,
  });

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-2 sm:items-center"
      role="dialog" aria-modal="true" aria-label="Load Processing Parameters">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto border border-[var(--border)] bg-[var(--surface)] text-[var(--text)]">
        <div className="flex items-center border-b border-[var(--border)] bg-[var(--panel)] px-3 py-2">
          <h2 className="flex-1 text-sm font-semibold">Load Processing Parameters…</h2>
          <button type="button" className="px-2" aria-label="Close profile loader" onClick={props.onClose}>✕</button>
        </div>
        <div className="flex flex-col sm:flex-row">
          <aside className="shrink-0 border-b border-[var(--border)] px-3 py-2 text-sm sm:w-44 sm:border-b-0 sm:border-r">
            <p className="py-0.5">◷ Recent</p>
            <p className="py-0.5">⌂ Home</p>
            <p className="py-0.5">▸ Documents_QNAS</p>
            <p className="py-0.5 pl-4 font-semibold">RawTherapy_Profiles</p>
            <label className={`${btn} mt-2 block cursor-pointer text-center`}>
              Add .pp3 files
              <input type="file" multiple accept=".pp3" className="sr-only"
                aria-label="Add PP3 profile files"
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  void props.onUpload(e.target.files);
                  e.target.value = "";
                }} />
            </label>
          </aside>
          <div className="min-w-0 flex-1 px-3 py-2">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs text-[var(--dim)]">
                  <th className="py-1 pr-2 font-medium">Name</th>
                  <th className="py-1 pr-2 font-medium">Size</th>
                  <th className="py-1 pr-2 font-medium">Type</th>
                  <th className="py-1 font-medium">Modified</th>
                </tr>
              </thead>
              <tbody>
                {props.profiles.length === 0 && (
                  <tr><td colSpan={4} className="py-2 text-[var(--dim)]">No profiles yet — add .pp3 files.</td></tr>
                )}
                {props.profiles.map((p) => (
                  <tr key={p.id}
                    className={`cursor-pointer ${selected?.id === p.id ? "bg-[var(--accent)] text-white" : ""}`}
                    onClick={() => { setSelectedId(p.id); setEditText(null); }}
                    onDoubleClick={() => props.onLoad(p.id)}>
                    <td className="py-1 pr-2">
                      <button type="button" className="text-left"
                        aria-label={`Select profile ${p.name}`}
                        onClick={() => { setSelectedId(p.id); setEditText(null); }}>
                        {p.name}{p.version > 1 ? ` (v${p.version})` : ""}{p.source === "example" ? " · example" : ""}
                      </button>
                    </td>
                    <td className="py-1 pr-2">{fmtBytes(p.size)}</td>
                    <td className="py-1 pr-2">pp3 filetype</td>
                    <td className="py-1">{new Date(p.createdAt).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {selected && (
              <div className="mt-2">
                <p className={`${dimCls} truncate`}
                  title="Editing saves a new version; originals never change. Double-click (or Open) applies it.">
                  {selected.name} · {selected.isOriginal ? "original" : `v${selected.version}`}
                  {" "}· {selected.source}
                </p>
                <textarea {...FIELDS.newProfileVersion.pp3}
                  className="mono mt-1 h-36 w-full rounded border border-[var(--border)] bg-[var(--surface2)] p-2 text-xs"
                  aria-label={`PP3 text of ${selected.name}`}
                  value={editText ?? selected.pp3}
                  onChange={(e) => setEditText(e.target.value)} />
                <div className="mt-1 flex flex-wrap gap-1">
                  <button type="button" className={btn}
                    disabled={editText === null || editText === selected.pp3 || saveVersion.isPending}
                    onClick={() => saveVersion.mutate()}>
                    Save edits as new version
                  </button>
                  <button type="button" className={btn}
                    onClick={async () => {
                      await navigator.clipboard.writeText(selected.pp3).catch(() => undefined);
                      props.onNotice(`Copied ${selected.name} PP3.`);
                    }}>
                    Copy PP3
                  </button>
                  <button type="button" className={btn} disabled={remove.isPending}
                    onClick={() => remove.mutate(selected.id)}>
                    Delete profile
                  </button>
                </div>
              </div>
            )}
            {selected && selected.externalRefs.length > 0 && (
              <div className="mt-2 border border-[var(--border)] px-2 py-1">
                <p className="text-xs font-semibold">External references in {selected.name}</p>
                <ul className="py-1">
                  {selected.externalRefs.map((r) => (
                    <li key={r.path} className="py-0.5 text-xs">
                      {r.present ? "✓" : "⚠"} {r.kind}: <span className="mono">{r.basename}</span>
                      {r.present
                        ? ""
                        : r.stored
                          ? " — restore engine copy below"
                          : " — MISSING, upload below"}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-3 border-t border-[var(--border)] pt-2">
              <p className="text-xs font-semibold">Reference files (DCP / ICC / HaldCLUT)</p>
              <p className={dimCls}>e.g. Leica D-Lux 7 Adobe_Standard.dcp · Hald_CLUT_Identity_12.tif</p>
              <ul className="py-1">
                {props.references.length === 0 && <li className={dimCls}>None uploaded yet.</li>}
                {props.references.map((r) => (
                  <li key={r.id} className="flex items-center gap-2 py-0.5 text-xs">
                    <span className="mono min-w-0 flex-1 truncate">{r.name}</span>
                    <span className={dimCls}>
                      {fmtBytes(r.size)} · {r.engineReady ? "✓ engine-ready" : "⚠ engine copy missing"}
                    </span>
                    {!r.engineReady && (
                      <button type="button" className="underline"
                        aria-label={`Restore engine copy of ${r.name}`}
                        onClick={() => void props.onRestoreReference(r).catch(props.onError)}>
                        Restore
                      </button>
                    )}
                    <button type="button" className="underline" disabled={removeReference.isPending}
                      aria-label={`Delete reference file ${r.name}`}
                      onClick={() => removeReference.mutate(r.id)}>
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
              <DcpCatalogueSearch onError={props.onError} />
              <label className={`${btn} inline-block cursor-pointer`}>
                Upload DCP / ICC / HaldCLUT
                <input type="file" multiple accept=".dcp,.icc,.icm,.tif,.tiff,.png" className="sr-only"
                  aria-label="Upload reference files"
                  onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    void props.onUploadReference(e.target.files);
                    e.target.value = "";
                  }} />
              </label>
            </div>
            <div className="mt-3 border-t border-[var(--border)] pt-2">
              <p className="text-xs font-semibold">Paste a profile</p>
              <div className="mt-1 flex flex-col gap-1">
                <input {...FIELDS.addProfile.name}
                  className={inputCls} value={pasteName}
                  aria-label="New profile name" placeholder="Profile name"
                  onChange={(e) => setPasteName(e.target.value)} />
                <textarea {...FIELDS.addProfile.pp3}
                  className="mono h-20 w-full rounded border border-[var(--border)] bg-[var(--surface2)] p-2 text-xs"
                  aria-label="New profile PP3 text" placeholder={"[Exposure]\n…"}
                  value={pasteText} onChange={(e) => setPasteText(e.target.value)} />
                <button type="button" className={`${btn} self-start`}
                  disabled={!pasteName.trim() || !pasteText.trim() || addPaste.isPending}
                  onClick={() => addPaste.mutate()}>
                  Add pasted profile
                </button>
              </div>
            </div>
          </div>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-3 py-2">
          <span className={`${dimCls} mr-auto`}>Processing profiles</span>
          <button type="button" className={btn} onClick={props.onClose}>Cancel</button>
          <button type="button" className={btnPrimary} disabled={!selected}
            onClick={() => selected && props.onLoad(selected.id)}>
            Open
          </button>
        </div>
      </div>
    </div>
  );
}

function CancelButton(props: {
  renderId: string;
  invalidate: () => Promise<unknown>;
  onError: (e: unknown) => void;
}) {
  const cancel = useMutation({
    mutationFn: () => api.cancelRender({ renderId: props.renderId }),
    onSuccess: () => props.invalidate(),
    onError: props.onError,
  });
  return (
    <button type="button" className="text-xs underline" disabled={cancel.isPending}
      aria-label="Cancel this render"
      onClick={() => cancel.mutate()}>
      Cancel
    </button>
  );
}

/**
 * Save edited copies (+ merged PP3 sidecars) into the user's Cloud
 * Drive: stage chunks here, then Muse carries them into the Drive
 * folder. Files over the 4 MB bridge limit (full-res TIFF) are
 * refused explicitly before anything is staged. Throws with a
 * readable message on any failure so callers can show it next to the
 * control that started it; returns the launch detail on success.
 */
async function stageExportsToCloudDrive(
  selected: State["exports"],
  driveName: string,
  folder: string,
  saveParams: boolean,
  onProgress: (s: string) => void,
): Promise<string> {
  const oversized = selected.filter((e) => e.size > BRIDGE_EXPORT_MAX_BYTES);
  if (oversized.length) {
    throw new Error(
      `Too large to save to Muse Cloud Drive: ${oversized
        .map((e) => `${e.name} (${fmtBytes(e.size)})`).join(", ")}. ` +
      `Each file sent through the bridge must be 4 MB or smaller ` +
      `(full-res 16-bit TIFF usually exceeds this). Re-export as JPEG ` +
      `for the Drive, or use ZIP download for the TIFF master. Nothing was sent.`,
    );
  }
  if (selected.length === 0) {
    throw new Error(
      "No exports to save yet — approve photos and queue exports in the " +
      "Queue tab first.",
    );
  }
  onProgress("Staging edited copies for Muse…");
  const { jobId } = await api.createBridgeExportJob({ driveName, folder });
  for (const e of selected) {
    const res = await fetch(e.url);
    if (!res.ok) throw new Error(`Could not fetch ${e.name} (${res.status}).`);
    const chunks = await blobChunks(await res.blob());
    for (let i = 0; i < chunks.length; i++) {
      await api.uploadChunk({
        ownerKind: "bridge-export", ownerId: jobId, fileName: e.name,
        mime: e.mime, idx: i, total: chunks.length, data: chunks[i] ?? "",
      });
      onProgress(`Staging ${e.name}: chunk ${i + 1}/${chunks.length}`);
    }
    if (saveParams && e.sidecarPp3) {
      const sidecarChunks = await blobChunks(new Blob([e.sidecarPp3], { type: "text/plain" }));
      for (let i = 0; i < sidecarChunks.length; i++) {
        await api.uploadChunk({
          ownerKind: "bridge-export", ownerId: jobId,
          fileName: `${e.name}.pp3`, mime: "text/plain",
          idx: i, total: sidecarChunks.length, data: sidecarChunks[i] ?? "",
        });
      }
    }
  }
  const launched = await api.launchBridgeExport({ jobId });
  if (!launched.ok) throw new Error(launched.detail);
  return launched.detail;
}

function ExportsList(props: {
  exports: State["exports"];
  seriesName: string;
  jobs: State["bridgeJobs"];
  saveParams: boolean;
  cfg: CloudDrive;
  templateFolder: string;
  onHelp: () => void;
  onNotice: (s: string) => void;
  onError: (e: unknown) => void;
  invalidate: () => Promise<unknown>;
}) {
  const [driveName, setDriveName] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const driveValue = driveName ?? props.cfg.driveName;
  const folderValue = folder ?? props.cfg.exportFolder;
  const remove = useMutation({
    mutationFn: (exportId: string) => api.deleteExport({ exportId }),
    onSuccess: () => props.invalidate(),
    onError: props.onError,
  });
  const latest = props.exports;
  const exportActive = props.jobs.some(
    (j) => j.kind === "export" && (j.status === "pending" || j.status === "staging"),
  );

  async function downloadZip() {
    setBusy("Building ZIP…");
    try {
      const files: Array<{ name: string; blob: Blob }> = [];
      for (const e of latest) {
        const res = await fetch(e.url);
        if (!res.ok) throw new Error(`Could not fetch ${e.name} (${res.status}).`);
        files.push({ name: e.name, blob: await res.blob() });
        if (props.saveParams && e.sidecarPp3) {
          files.push({ name: `${e.name}.pp3`, blob: new Blob([e.sidecarPp3], { type: "text/plain" }) });
        }
      }
      const zip = await makeZip(files);
      const url = URL.createObjectURL(zip);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(props.seriesName || "rawtherapee-edited").replace(/[^\w-]+/g, "-")}.zip`;
      a.click();
      URL.revokeObjectURL(url);
      props.onNotice(`ZIP with ${files.length} files downloaded.`);
    } catch (e) {
      props.onError(e);
    } finally {
      setBusy("");
    }
  }

  async function sendToCloudDrive(selected: State["exports"]) {
    setBusy("Staging edited copies for Muse…");
    try {
      const detail = await stageExportsToCloudDrive(
        selected, driveValue.trim(), folderValue.trim(),
        props.saveParams, setBusy,
      );
      props.onNotice(detail);
      await props.invalidate();
    } catch (e) {
      props.onError(e);
      await props.invalidate();
    } finally {
      setBusy("");
    }
  }

  const cloudControls = (
    <div className="border-t border-[var(--border)] py-2">
      <div className="flex items-center gap-1">
        <p className="text-xs font-semibold">Save to Muse Cloud Drive</p>
        <button type="button"
          className="flex h-8 w-8 touch-manipulation items-center justify-center text-sm text-[var(--dim)] select-none active:bg-[#5a5a5a]"
          aria-label="Connect Muse Cloud Drive (setup guide)"
          title="Connect Muse Cloud Drive (setup guide)"
          onClick={props.onHelp}>
          ⓘ
        </button>
      </div>
      <p className={dimCls}
        title="Muse carries edited copies into your Drive; originals are never overwritten. JPEG saves reliably; full-res TIFF over 4 MB is refused.">
        ≤ 4 MB/file{props.saveParams ? " · + PP3 sidecars" : ""} · originals never overwritten
      </p>
      <div className="mt-1 flex flex-wrap items-end gap-2">
        <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">
          Cloud Drive Space name
          <input {...FIELDS.createBridgeExportJob.driveName}
            className={`${inputCls} w-full`} value={driveValue}
            aria-label="Cloud Drive Space name for exports"
            onChange={(e) => setDriveName(e.target.value)} />
        </label>
        <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">
          Destination folder
          <input {...FIELDS.createBridgeExportJob.folder}
            className={`${inputCls} w-full`} value={folderValue}
            aria-label="Muse Cloud Drive folder for edited copies"
            onChange={(e) => setFolder(e.target.value)} />
        </label>
      </div>
      <p className={`${dimCls} mt-1 truncate`}>Template folder: {props.templateFolder}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <button type="button" className={`${btnPrimary} h-11 w-72 max-w-full shrink-0`}
          disabled={busy !== "" || exportActive || latest.length === 0 ||
            !driveValue.trim() || !folderValue.trim()}
          onClick={() => void sendToCloudDrive(latest)}>
          {exportActive
            ? "Saving to Cloud Drive…"
            : "Save all exports to Muse Cloud Drive"}
        </button>
        {busy && <span role="status" className={dimCls}>{busy}</span>}
        {!busy && latest.length === 0 && (
          <span role="status" className={dimCls}>No exports yet.</span>
        )}
      </div>
      <BridgeJobLines jobs={props.jobs} kind="export" />
    </div>
  );

  if (latest.length === 0) {
    return (
      <div className="px-2 py-1">
        <p className={`${dimCls} py-1`}>No exports yet.</p>
        {cloudControls}
      </div>
    );
  }
  return (
    <div className="px-2 py-1">
      <ul>
        {latest.map((e) => (
          <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border)] py-1 text-sm">
            <span className="min-w-0 font-medium">{e.name}</span>
            <span className={dimCls}>
              {fmtBytes(e.size)} · {new Date(e.createdAt).toLocaleString()}
              {e.sidecarPp3 ? " · + PP3 sidecar" : ""}
              {e.size > BRIDGE_EXPORT_MAX_BYTES ? " · over 4 MB Drive limit" : ""}
            </span>
            <span className="flex-1" />
            <a className="underline" href={e.url} download={e.name}
              aria-label={`Download ${e.name}`}>
              Download
            </a>
            <button type="button" className={btn}
              disabled={busy !== "" || exportActive || !driveValue.trim() || !folderValue.trim()}
              aria-label={`Save ${e.name} to Muse Cloud Drive`}
              onClick={() => void sendToCloudDrive([e])}>
              Save to Muse Cloud Drive
            </button>
            <button type="button" className="text-xs underline" disabled={remove.isPending}
              aria-label={`Delete export ${e.name}`}
              onClick={() => remove.mutate(e.id)}>
              Delete
            </button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 py-2">
        <button type="button" className={btn} disabled={busy !== ""}
          onClick={() => void downloadZip()}>
          Download all{props.saveParams ? " + sidecars" : ""} as ZIP
        </button>
      </div>
      {cloudControls}
    </div>
  );
}
