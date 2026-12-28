// AI mode scenario catalogue + prompt templates.
//
// Pure module (no SDK imports) so the client dropdown and the server
// job spawner share exactly one list. Every template preserves the
// photo's identity and composition except for the scenario's target;
// the beauty template is explicitly natural (no ethnicity change, no
// face reshaping/slimming except a mild Strong option the owner
// picks), and people removal touches only anonymous/background
// people, never the main subjects.

export const AI_STRENGTHS = ["subtle", "standard", "strong"] as const;
export type AiStrength = (typeof AI_STRENGTHS)[number];

export interface AiScenario {
  id: string;
  label: string;
  /** One-line hint under the dropdown. */
  hint: string;
  /** Needs the owner's typed text (caption / instruction). */
  needsText?: boolean;
  /** Shows the text field, but blank falls back to defaultText. */
  optionalText?: boolean;
  /** Text used when the owner leaves the optional field blank. */
  defaultText?: string;
  /** Placeholder / accessible name for the text field. */
  textPlaceholder?: string;
  textAriaLabel?: string;
  /** Rendered deterministically in-app (canvas), no agent job. */
  inApp?: boolean;
  prompt: string;
}

const PRESERVE =
  "Except for the specific change requested, preserve the original " +
  "composition, camera angle, framing, and every person's identity and " +
  "facial features. Moving, rotating, removing, or reshaping the named " +
  "target objects is allowed — and required — when the instruction asks " +
  "for it; everything else stays put. Do not add new people, objects, " +
  "logos, watermarks, or text unless the instruction explicitly asks for " +
  "text. Keep the result photorealistic, with natural color and no " +
  "over-processed or plastic look.";

export const AI_SCENARIOS: AiScenario[] = [
  {
    id: "beauty-portrait",
    label: "Beauty portrait",
    hint: "Gentle skin smoothing, even tone, slight brightening — natural, identity kept.",
    prompt:
      "Apply a gentle Asian beauty-filter portrait retouch: smooth skin " +
      "texture softly while keeping real pores and detail, even out skin " +
      "tone, reduce shine and blemishes, brighten the face slightly, and " +
      "add a soft healthy glow. Keep every person's identity, ethnicity, " +
      "age, and facial features exactly as they are. Do NOT reshape the " +
      "face, slim the jaw or body, enlarge eyes, or change hair/makeup " +
      "unless the strength note below explicitly allows a mild touch. " +
      PRESERVE,
  },
  {
    id: "remove-people",
    label: "Remove anonymous people",
    hint: "Erase background strangers; main subjects stay, background filled naturally.",
    prompt:
      "Remove only the anonymous background people (passers-by, strangers, " +
      "photobombers who are not posing for the camera). Keep every main " +
      "subject who is posing or clearly part of the photo exactly as they " +
      "are. Fill the vacated areas by naturally extending the surrounding " +
      "background, architecture, ground, and lighting, with no smearing, " +
      "ghosting, or leftover body parts/shadows of removed people. " +
      PRESERVE,
  },
  {
    id: "add-text",
    label: "Add text / context",
    hint: "Elegant caption overlay with your text (中文 / English), top or bottom.",
    needsText: true,
    inApp: true,
    prompt:
      "Add the owner's caption text as an elegant, legible overlay band " +
      "that does not cover faces or the main subject. Render the text " +
      "exactly as written, including Chinese characters. " + PRESERVE,
  },
  {
    id: "food-hero",
    label: "Food hero",
    hint: "Steam, gloss, appetite color; clean table distractions.",
    prompt:
      "Make the dish the hero: enhance appetizing color and gloss, add " +
      "gentle natural steam only if the food is hot, sharpen food texture, " +
      "soften harsh shadows, and clean up table distractions (crumbs, " +
      "stray utensils, clutter at the edges) without changing the dish, " +
      "plating, or ingredients. No fake garnish or added food. " + PRESERVE,
  },
  {
    id: "wine-label",
    label: "Wine bottle & label",
    hint: "Label readability, glass highlights, fewer reflections and clutter.",
    prompt:
      "Enhance the wine bottle shot: make the label crisp and readable " +
      "without altering any label text, artwork, or vintage, clean up " +
      "glass reflections and glare, deepen the wine's color naturally, " +
      "add clean highlight definition to the glass, and remove background " +
      "clutter. Never invent or change label wording. " + PRESERVE,
  },
  {
    id: "restaurant-ambience",
    label: "Restaurant ambience",
    hint: "Warm glow, straighten, remove exit signs and clutter.",
    prompt:
      "Enhance the restaurant interior: warm inviting glow, balanced " +
      "exposure between windows and interior, straighten verticals and " +
      "level the horizon, remove exit signs, stray clutter, and distracting " +
      "cables, and keep the decor, furniture, and layout exactly as they " +
      "are. " + PRESERVE,
  },
  {
    id: "landmark-cleanup",
    label: "Travel landmark cleanup",
    hint: "Wires, signs, trash, and photobombers out; landmark untouched.",
    prompt:
      "Clean up the travel landmark photo: remove overhead wires, " +
      "distracting signs, trash, barriers, and anonymous photobombers, " +
      "filling in sky, architecture, and ground naturally. Keep the " +
      "landmark's architecture, colors, and any main subjects exactly as " +
      "they are, and keep the sky and light believable for the scene. " +
      PRESERVE,
  },
  {
    id: "sky-enhance",
    label: "Sky enhance",
    hint: "Recover blown sky with natural clouds; no fake sunset unless Strong.",
    prompt:
      "Recover the sky: restore natural blue gradient and soft realistic " +
      "clouds where the sky is blown out or dull, matched to the scene's " +
      "lighting and time of day. Do not invent a dramatic sunset or storm " +
      "unless the strength note below explicitly allows it. Keep buildings, " +
      "land, and people unchanged. " + PRESERVE,
  },
  {
    id: "low-light",
    label: "Low-light clean-up",
    hint: "Denoise, deblur, and an upscale feel for dim shots.",
    prompt:
      "Clean up this low-light photo: reduce noise and grain, gently " +
      "deblur and sharpen real detail, lift shadows without washing out " +
      "the night mood, correct color cast, and give an upscaled, crisp " +
      "feel. Do not invent detail that was not there or change faces. " +
      PRESERVE,
  },
  {
    id: "architecture",
    label: "Architecture straighten",
    hint: "Perspective/keystone correction and a level horizon.",
    prompt:
      "Correct the architecture: fix perspective/keystone so verticals are " +
      "vertical and horizontals level, straighten the horizon, and crop " +
      "minimally to keep the original framing. Keep all building detail, " +
      "windows, signage text, and colors accurate; do not redesign the " +
      "building. " + PRESERVE,
  },
  {
    id: "instagram-ready",
    label: "Instagram ready",
    hint: "4:5-friendly crop, caption space, warm @jenglee style.",
    prompt:
      "Prepare this photo for Instagram: recompose toward a 4:5 portrait " +
      "crop that keeps the subject and leaves calm caption space, apply a " +
      "warm documentary color grade (warm highlights, rich but natural " +
      "saturation, gentle vignette), and clean minor distractions. Keep " +
      "identity, composition essentials, and realism; add no text, logo, " +
      "or watermark. " + PRESERVE,
  },
  {
    id: "vintage-film",
    label: "Vintage film",
    hint: "Film grain, faded color, soft halation — like a scanned negative.",
    prompt:
      "Give the photo a vintage film look: soft film grain, gently faded " +
      "color with warm highlights and lifted shadows, slight halation " +
      "around bright areas, and a subtle vignette, like a well-scanned " +
      "color negative. Keep the scene, people, and composition unchanged " +
      "and believable. " + PRESERVE,
  },
  {
    id: "dramatic-bw",
    label: "Dramatic B&W",
    hint: "High-contrast monochrome with deep blacks and texture.",
    prompt:
      "Convert to dramatic black and white: deep blacks, bright clean " +
      "highlights, strong local contrast and texture, and careful tonal " +
      "separation so faces and the subject stay clear. Keep composition " +
      "and identity exactly; no color tint. " + PRESERVE,
  },
  {
    id: "muse-avatars-dining",
    label: "Muse avatars dining",
    hint: "Your Muse + network Muses dine here — avatar references attached, no strangers.",
    optionalText: true,
    defaultText:
      "My Muse (mosaic), 小小 (shark-hood cat), " +
      "Minnie (poodle in straw hat), Jeng Lee's Muse (grey figure)",
    textPlaceholder:
      "Which Muses / occasion — default: my Muse, 小小, Minnie, Jeng Lee's Muse",
    textAriaLabel: "Which Muses and occasion",
    // No PRESERVE here: it forbids adding people and demands
    // photorealism — the opposite of this scenario. A previous
    // custom job asked for "Muse(s) avatar from my network to dine
    // together" with no reference images attached and the model
    // invented five random photoreal strangers; the reference rule
    // and the no-strangers guard below exist so that never repeats.
    // Default references are the owner's mosaic avatar plus exact
    // crops from the owner's Muse Network screenshot (小小, Minnie,
    // Jeng Lee's Muse — see the job template in actions.ts). Noor is
    // not on that network page, so she is included only when a
    // reference for her has been supplied.
    prompt:
      "Seat the selected Muse avatars at the table in this scene for a " +
      "joyful meal together. The input images after the scene photo are " +
      "exact avatar reference images, and the input-mapping line names " +
      "each one. Seat the default four guests unless the owner's choice " +
      "below clearly names a subset; if it only names an occasion, use " +
      "the default four. Each seated character MUST match its reference " +
      "— same character design, colors, artwork look, and proportions — " +
      "sitting at the table on a chair or booth seat, scaled believably " +
      "to the furniture, holding or reaching for food or a drink. " +
      "Character identities: (1) My Muse (mosaic) — the tall, colorful " +
      "mosaic sculpture-like figure with patchwork red, orange, yellow, " +
      "blue, and green sections, a white lower garment with blue " +
      "vertical stripes, and the small yellow round-headed figure in an " +
      "orange-red torso and tie at the front center; keep the mosaic " +
      "texture and design. (2) 小小 (shark-hood cat) — a fluffy " +
      "grey-and-white tabby cat wearing a grey shark hood/costume with " +
      "a dorsal fin, a black shark eye, and white jagged shark teeth " +
      "framing its grumpy cat face; seat it like a cat at the table " +
      "with its paws near its plate. (3) Minnie (poodle in straw hat) " +
      "— a small brown/orange pixel-art poodle dog with floppy ears, a " +
      "yellow straw hat with a pink tulip, a pink-and-white gingham " +
      "dress, and a gold necklace with a round pendant. Minnie is a " +
      "poodle, NOT Disney and NOT Minnie Mouse: no mouse ears, no bow, " +
      "and no black mouse face. (4) Jeng Lee's Muse (grey figure) — a " +
      "matte grey stylized figure with a cream spherical head, black X " +
      "eyes, dark grey cloud-like ear/hair puffs, white gloved hands, " +
      "and grey limbs and shoes, adapted from its reclining reference " +
      "pose to sitting at the table; it may hold its cream sphere or " +
      "have it beside its seat, but must remain recognizably the same " +
      "grey figure. Noor or any other Muse may be seated ONLY if that " +
      "Muse is named below AND an avatar reference for them is " +
      "attached; if no reference is attached, omit that guest entirely " +
      "— never invent a generic substitute. Put appetizing food and " +
      "wine on the table appropriate to the scene and occasion. Keep " +
      "the room, furniture, decor, camera angle, and lighting of the " +
      "original photo. HARD RULE: NO invented human strangers, NO " +
      "photorealistic human faces, and NO generic Muse characters — " +
      "every diner must match an attached avatar reference; if you " +
      "cannot do that, add no people at all rather than inventing " +
      "anyone. Do not add text, logos, or watermarks.",
  },
  {
    id: "custom",
    label: "Custom instruction",
    hint: "Describe the edit — the result is checked for a visible change.",
    needsText: true,
    prompt:
      "Carry out the owner's custom instruction below. It is MANDATORY, " +
      "not a suggestion: the finished photo must show a clearly visible " +
      "change that does exactly what the instruction says, obvious at " +
      "thumbnail size and unmistakable with a before/after compare slider. " +
      "Interpret spatial words literally and geometrically: aligning means " +
      "the named objects' edges end up on one straight line, moving means " +
      "the object visibly relocates, removing means it is completely gone. " +
      "Physically move, rotate, resize, or remove the named objects as " +
      "needed, and fill any vacated area naturally. A result that merely " +
      "recompresses, sharpens, or slightly re-tones the original without " +
      "the requested change is a failure — do not return it. Change only " +
      "what the instruction asks for. " + PRESERVE,
  },
];

export const AI_SCENARIO_IDS = AI_SCENARIOS.map((s) => s.id);

export function aiScenario(id: string): AiScenario | undefined {
  return AI_SCENARIOS.find((s) => s.id === id);
}

/**
 * The text a job actually runs with: the owner's typed text, or the
 * scenario's default when the field is optional and left blank
 * (Muse avatars dining defaults to owner + network Muses).
 */
export function effectiveAiText(scenarioId: string, text?: string): string {
  const trimmed = (text ?? "").trim();
  return trimmed || (aiScenario(scenarioId)?.defaultText ?? "");
}

const STRENGTH_NOTE: Record<AiStrength, string> = {
  subtle:
    "Strength: SUBTLE — the lightest touch, fully natural, but still a " +
    "real, detectable change in the target area on a close before/after " +
    "comparison; an unchanged photo is never acceptable.",
  standard:
    "Strength: STANDARD — the change must be clearly visible at a glance " +
    "while still natural and believable.",
  strong:
    "Strength: STRONG — a pronounced, unmistakable change is wanted: move " +
    "or transform the target decisively rather than nudging it, while " +
    "staying photorealistic and keeping identity and everything outside " +
    "the target unchanged.",
};

/**
 * Deterministic geometric restatement of common custom instructions, so
 * a terse owner phrase ("align the two tables") reaches the image model
 * as an explicit spatial end-state instead of a vague suggestion it can
 * ignore. Returns "" when no known pattern matches.
 */
export function expandCustomInstruction(text: string): string {
  const t = text.toLowerCase();
  const parts: string[] = [];
  if (/\b(align|line up|lined up|in line|flush|even up)\b/.test(t)) {
    parts.push(
      "Geometric end-state: the named objects must end up aligned — " +
        "their front edges (and top surfaces, for tables/furniture) form " +
        "one single continuous straight line with no step, gap, or angle " +
        "between them, as if they were one piece. Physically slide and " +
        "rotate each object until its edges are collinear with the " +
        "others, even if the move is large and clearly noticeable; keep " +
        "their size, material, and surroundings, and fill any floor or " +
        "background vacated by the move naturally.",
    );
  }
  if (/\b(remove|erase|delete|get rid of|take out)\b/.test(t)) {
    parts.push(
      "The named subject must be completely gone — no part, shadow, or " +
        "reflection of it remains — with the background behind it " +
        "reconstructed naturally.",
    );
  }
  if (/\b(move|shift|reposition|relocate|push|pull|bring)\b/.test(t) &&
      !parts.length) {
    parts.push(
      "The named object must visibly change position by a clear, " +
        "unmistakable amount in the stated direction; fill the space it " +
        "vacated naturally.",
    );
  }
  if (/\b(straighten|level|rotate|tilt|angle|square up)\b/.test(t)) {
    parts.push(
      "The named object's angle must visibly change until it is level / " +
        "square with the frame and its neighbours; a barely perceptible " +
        "nudge does not count.",
    );
  }
  if (/\b(bigger|larger|enlarge|smaller|shrink|scale)\b/.test(t)) {
    parts.push(
      "The named object's size must change by a clearly noticeable " +
        "amount, with perspective, shadows, and contact with the ground " +
        "or surface kept believable.",
    );
  }
  if (/\b(add|put|place|insert)\b/.test(t) && !parts.length) {
    parts.push(
      "The added element must be clearly present, correctly lit and " +
        "scaled for the scene, and integrated with believable shadows.",
    );
  }
  return parts.join(" ");
}

export function buildAiPrompt(args: {
  scenarioId: string;
  strength: AiStrength;
  text?: string;
  placement?: "bottom" | "top";
}): string {
  const scenario = aiScenario(args.scenarioId);
  if (!scenario) throw new Error(`Unknown AI scenario "${args.scenarioId}".`);
  const text = effectiveAiText(args.scenarioId, args.text);
  const parts = [scenario.prompt];
  if (text) {
    parts.push(
      args.scenarioId === "add-text"
        ? `Caption text (render exactly, placement: ${args.placement ?? "bottom"}): "${text}"`
        : args.scenarioId === "muse-avatars-dining"
          ? `Which Muses / occasion (owner's choice): "${text}"`
          : `Owner's instruction (mandatory): "${text}"`,
    );
    if (args.scenarioId === "custom") {
      const expansion = expandCustomInstruction(text);
      if (expansion) parts.push(expansion);
    }
  }
  if (args.scenarioId !== "add-text") {
    parts.push(
      "Visible-change requirement: the result must differ from the " +
        "original in the target area in a way the owner can see with a " +
        "before/after compare slider. Returning essentially the same " +
        "photo — only recompressed, sharpened, or slightly re-toned — " +
        "is a failure.",
    );
  }
  if (args.scenarioId === "muse-avatars-dining") {
    // The generic strength notes demand photorealism; here strength
    // only scales how prominent the stylized characters and feast are.
    parts.push(
      args.strength === "subtle"
        ? "Strength: SUBTLE — the Muse characters sit a little smaller " +
          "and less prominent, with modest food on the table; the scene " +
          "dominates. They must still be clearly seated, reference-" +
          "matching stylized Muse characters — never human strangers."
        : args.strength === "strong"
          ? "Strength: STRONG — the Muse characters are large and " +
            "prominent, filling the seats around a celebratory feast " +
            "with wine poured. They must still be stylized characters " +
            "matching their references — never photoreal human strangers."
          : "Strength: STANDARD — the Muse characters are clearly " +
            "visible seated around the table with a generous meal, " +
            "stylized and matching their references — never human " +
            "strangers.",
    );
  } else {
    parts.push(STRENGTH_NOTE[args.strength]);
  }
  if (args.scenarioId === "beauty-portrait" && args.strength === "strong") {
    parts.push(
      "Strong beauty only: a very mild jawline/face slimming and slightly " +
        "brighter eyes are allowed; identity, ethnicity, and age must " +
        "still be unmistakably the same person.",
    );
  }
  if (args.scenarioId === "sky-enhance" && args.strength === "strong") {
    parts.push(
      "Strong sky only: a richer golden-hour sky is allowed if it still " +
        "matches the scene's light direction.",
    );
  }
  return parts.join("\n");
}

/**
 * Stronger second-attempt prompt, used when difference verification
 * found the first result essentially unchanged in the target area.
 */
export function buildAiRetryPrompt(args: {
  scenarioId: string;
  strength: AiStrength;
  text?: string;
  placement?: "bottom" | "top";
}): string {
  const text = (args.text ?? "").trim();
  const target = args.scenarioId === "custom" && text
    ? `the owner's instruction "${text}"`
    : `the "${aiScenario(args.scenarioId)?.label ?? args.scenarioId}" edit`;
  return [
    buildAiPrompt(args),
    `RETRY — the previous attempt failed verification: it came back ` +
      `essentially unchanged and did not visibly carry out ${target}. ` +
      `This time make the change pronounced and unmistakable, even at ` +
      `thumbnail size: physically move, rotate, resize, remove, or ` +
      `transform the target as the instruction requires, by a large, ` +
      `clearly noticeable amount. Do not play safe, do not merely ` +
      `re-tone or sharpen, and do not return a near-copy of the ` +
      `original. Everything outside the target stays as it was.`,
    ...(args.scenarioId === "muse-avatars-dining"
      ? [
          "Muse avatars dining retry guard: re-attach the same exact " +
            "avatar reference images in the same order. Every diner " +
            "must match its reference: the owner's colorful mosaic " +
            "Muse; 小小 the grey-and-white tabby cat in a grey shark " +
            "hood; Minnie the brown/orange poodle in a yellow straw " +
            "hat and pink gingham dress (a poodle, NOT Disney/Minnie " +
            "Mouse — no mouse ears or bow); and Jeng Lee's Muse the " +
            "matte grey figure with a cream spherical X-eyed head and " +
            "white gloves. Omit Noor or any other Muse unless their " +
            "reference is attached. NO generic substitutes, NO invented " +
            "human strangers, and NO photorealistic human faces — a " +
            "result with random or generic people fails verification " +
            "even if it is visibly different.",
        ]
      : []),
  ].join("\n");
}

// ---- Difference verification ---------------------------------------------
// After editing, the agent compares result vs source (both resized to
// the same dimensions, long edge capped at 512 px) and reports:
//   meanAbsDiff            mean per-channel absolute difference, 0–255
//   changedPixelFraction   fraction of pixels with any channel |diff| > 24
//   maxTileChangedFraction the largest such fraction over an 8×8 grid
//                          (a local move, e.g. aligning tables, lights up
//                          its tiles even when the global fraction is low)
// The metrics are a recompression-noise floor, NOT a strength gate:
// strength guides how pronounced the edit prompt asks for, but a local
// geometric edit (aligning two tables, straightening one chair) only
// touches a small area, so its global metrics stay modest even at
// Strong. Measured cases: a recompressed identical copy scored mean
// diff 0.445 with 0% pixels changed, while a visually confirmed table
// alignment scored mean diff 3.24 with 1.28% changed — the old Strong
// gate (≥4 / ≥2.5% / tile ≥15%) wrongly rejected the real edit. So a
// result passes the metrics when ANY metric is clearly above noise
// (mean diff >1.5, or >0.5% of pixels changed, or a busy tile ≥2%),
// at every strength. Pixel metrics alone cannot prove the *requested*
// change happened — a regenerated near-copy can differ pixel-wise — so
// the agent must also visually confirm the target end-state; a
// visually confirmed target change with metrics above the noise floor
// is never rejected for being "not strong enough".

export interface AiDifferenceMetrics {
  meanAbsDiff: number;
  changedPixelFraction: number;
  maxTileChangedFraction: number;
}

/** Recompression-noise floor every strength shares (see above). */
export const AI_DIFF_NOISE_FLOOR: AiDifferenceMetrics = {
  meanAbsDiff: 1.5, changedPixelFraction: 0.005, maxTileChangedFraction: 0.02,
};

/**
 * Kept as a per-strength record for the aiGetSource bridge shape;
 * every strength maps to the same noise floor — strength shapes the
 * prompt, not acceptance.
 */
export const AI_DIFF_THRESHOLDS: Record<AiStrength, AiDifferenceMetrics> = {
  subtle: AI_DIFF_NOISE_FLOOR,
  standard: AI_DIFF_NOISE_FLOOR,
  strong: AI_DIFF_NOISE_FLOOR,
};

export function assessAiDifference(
  metrics: AiDifferenceMetrics,
  // Strength no longer gates acceptance (see above); kept in the
  // signature so callers still pass the job's strength explicitly.
  _strength: AiStrength,
): { visible: boolean; reason: string } {
  const t = AI_DIFF_NOISE_FLOOR;
  const visible =
    metrics.meanAbsDiff > t.meanAbsDiff ||
    metrics.changedPixelFraction > t.changedPixelFraction ||
    metrics.maxTileChangedFraction >= t.maxTileChangedFraction;
  const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
  const summary =
    `mean diff ${metrics.meanAbsDiff.toFixed(2)}/255, ` +
    `${pct(metrics.changedPixelFraction)} of pixels changed, ` +
    `busiest tile ${pct(metrics.maxTileChangedFraction)} changed`;
  return {
    visible,
    reason: visible
      ? `Visible difference verified (${summary}).`
      : `No visible change (${summary}; that is within recompression ` +
        `noise — a real edit needs mean diff >${t.meanAbsDiff}, or ` +
        `>${pct(t.changedPixelFraction)} of pixels changed, or a tile ` +
        `≥${pct(t.maxTileChangedFraction)} changed).`,
  };
}

/** "<base>_ai-<scenario>.jpg" for the result photo. */
export function aiResultName(photoName: string, scenarioId: string): string {
  const base = photoName.replace(/\.[^.]+$/, "").replace(/[^\w\- ]+/g, "").trim() || "photo";
  return `${base}_ai-${scenarioId}.jpg`;
}
