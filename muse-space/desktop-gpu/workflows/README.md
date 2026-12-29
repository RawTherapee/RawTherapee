# Workflows: replace template with owner's proven Kontext workflow

Templates here are API-format JSON with placeholders. Owner's Comfy
Desktop v0.50 graph (Flux Kontext Dev template, loaders swapped to
GGUF, verified running 2026-12-28) is better than any template guess:
export it and replace flux-kontext-gguf.json.

## Export API JSON from ComfyUI
1. Open the working Kontext workflow in ComfyUI.
2. Settings (gear) -> enable Dev mode options if "Save (API Format)"
   is not visible in the workflow menu.
3. Workflow menu -> Save (API Format) / Export (API) -> save as
   flux-kontext-gguf.json into this workflows/ folder (keep a backup
   of the template as flux-kontext-gguf.template.json).
4. Edit exported JSON: replace literal values with placeholders:
   - LoadImage image filename -> {{INPUT_IMAGE}}
   - prompt text -> {{PROMPT}} (negative -> {{NEGATIVE_PROMPT}})
   - KSampler seed -> "{{SEED}}"  (quoted; watcher keeps numeric type)
   - KSampler steps -> "{{STEPS}}", denoise -> "{{STRENGTH}}" if used
   - SaveImage filename_prefix -> {{OUTPUT_PREFIX}}
   Keep model filenames literal (flux1-kontext-dev-Q4_K_S.gguf,
   clip_l.safetensors, t5-v1_1-xxl-encoder-Q4_K_S.gguf, ae.safetensors;
   DualCLIPLoaderGGUF type=flux).
5. Verify: py bridge/watcher.py --selftest, then one real job in inbox
   with ComfyUI running; check outbox result + status.json.

Placeholders supported: INPUT_IMAGE, MASK_IMAGE, PROMPT,
NEGATIVE_PROMPT, SEED, STRENGTH, STEPS, OUTPUT_PREFIX. Whole-string
"{{SEED}}" substitutes as number; embedded tokens substitute as text.
Unknown {{TOKENS}} are left as-is and will fail loudly in ComfyUI.

sdxl-inpaint.json / lama-removal.json: same export-and-placeholder
process once those graphs are proven in UI.

Standing rule: always keep -ui.json pairs in sync with API workflows; regenerate UI whenever API changes.

Florence inpaint tuning (2026-12-29): SD1.5 crop target 512x512
(native), VAEEncodeForInpaint denoise 1.0, dpmpp_2m/karras.
Juggernaut XL crop target 1024x1536 portrait (swap to 1536x1024
for landscape masks), noise-mask denoise 0.85, dpmpp_2m/karras.
Both: Florence2Run -> InpaintCropImproved -> sample crop ->
InpaintStitchImproved -> SaveImage.

Crop switch (2026-12-29): make-job --crop / --no-crop writes job
"crop" field. Default: SD1.5 no-crop (crop damaged blank/synthetic
fills; no-crop solid proven), Juggernaut crop on (detail). Watcher
bypasses InpaintCropImproved/InpaintStitchImproved when off: encode
gets LoadImage + Florence mask, SaveImage gets VAEDecode. UI -ui.json
pairs show the crop-on graph (canvas equivalent: bypass crop/stitch
and rewire manually); node sets otherwise in sync.

Output resolution: Florence scenarios input cap 2048 long edge with
crop (stitch restores full frame; detailed photo PNG typically
4-7MB), 1536 no-crop (full-frame sampling bound; ~2-4MB PNG).
Other scenarios keep 1280 cap (8GB VRAM thrash at full res).
File size depends on detail; solid/blank PNGs stay far smaller.

Full-mask switch (2026-12-29): make-job --full-mask writes job
"full_mask": true (sd15-florence-inpaint / juggernaut-florence-inpaint
only). Watcher bypasses Florence entirely: removes
DownloadAndLoadFlorence2Model + Florence2Run, generates an all-white
mask PNG sized exactly to the capped input, uploads it as
LoadImageMask node 99 (red channel), wires InpaintCropImproved /
VAEEncodeForInpaint / SetLatentNoiseMask mask inputs to it.
--mask-prompt ignored; drawn mask ignored; cannot combine with
--photo2 (explicit error). Defaults --no-crop (whole-frame crop only
resizes/distorts); explicit --crop overrides. API/UI workflow files
unchanged (watcher-side transform, pairs stay in sync); canvas
equivalent: delete/bypass the two Florence nodes, add LoadImageMask
with an all-white image (or SolidMask value 1.0 at image size), wire
its MASK output to the crop/encode mask input.

Multi-pass + ControlNet (2026-12-29): both Florence templates chain
FaceDetailer pass1 (node30 guide512/0.35) -> pass2 (node31
guide768/0.25/threshold0.3/feather10) -> Save; UI pairs synced.
Watcher --detail-passes 0|1|2 bypasses. --controlnet depth|canny|openpose
injects nodes 40 ControlNetLoader / 41 preprocessor
(DepthAnythingV2Preprocessor|CannyEdgePreprocessor|DWPreprocessor, controlnet_aux) /
42 ControlNetApplyAdvanced into main KSampler conditioning only
(strength default 0.6, end_percent 0.8); canvas equivalent: add those
three nodes manually. Models in models/controlnet (see main README).

Speed/VRAM (2026-12-29): VAEDecodeTiled both Florence workflows,
VAEEncodeTiled Juggernaut (tile512/overlap64), Juggernaut KSampler
steps 20; UI pairs synced. Watcher defaults: full-mask cap Juggernaut
832 / SD1.5 1024, detail-passes 1 with full-mask/ControlNet else 2,
ControlNet end_percent 0.7, Juggernaut full-mask preprocessor 512 +
strength 0.5.
