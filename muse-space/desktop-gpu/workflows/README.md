# Workflows: replace template with owner's proven Kontext workflow

The six Florence-inpaint / Kontext workflows are managed differently (literal
values, patched by node id): see "Managed workflows" below. The placeholder
process in this first part applies to the legacy scenarios only.

Legacy templates are API-format JSON with placeholders. Owner's Comfy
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

## Managed workflows (2026-12-29 rework)

| Scenario (`--scenario`) | File | Models needed |
|---|---|---|
| `sd15-florence-inpaint` | `sd15_florence_inpaint.json` | what you have today |
| `juggernaut-florence-inpaint` | `juggernaut_xl_florence2_inpaint.json` | what you have today |
| `flux-kontext-q6` | `flux-kontext-gguf_K6.json` | what you have today |
| `claude-sd15-florence-inpaint` | `claude_sd15_florence_inpaint.json` | + ft-MSE VAE, 4x-UltraSharp, SAM, hand detector |
| `claude-juggernaut-florence-inpaint` | `claude_juggernaut_xl_florence2_inpaint.json` | + Fooocus inpaint, 4x-UltraSharp, SAM, hand detector, (ControlNet Union ProMax) |
| `claude-flux-kontext-q6` | `claude_flux-kontext-gguf_K6.json` | + T5 Q8_0, 4x-UltraSharp, SAM (face pass uses your Juggernaut XL) |

Downloads for the `claude_*` files: see "Proposed models" in the main README.

### No more -ui.json
These six files are plain API-format JSON with literal values: drag one onto the
ComfyUI canvas (or Workflow > Open) and it loads with default prompts and the
crop-mode graph; pick an input image and queue. Nodes arrive without a tidy
layout, titles describe each step. The watcher patches them by node id per job
(prompt, seed, sizes, switches), so a template never has to be edited for a run.
To see exactly what a job ran, drag its output PNG onto the canvas (the executed
graph is embedded). The remaining `-ui.json` files belong to the legacy
scenarios only.

### GPU switch
`make-job.py --gpu 5060|5080` per job, or `watcher.py --gpu ...` / `MUSE_GPU`
for every job without one (default 5060). Model-native limits are identical on
both cards; the profile only trades VRAM and time:

| | 5060 (8 GB) | 5080 (16 GB) |
|---|---|---|
| SD1.5 sampling | ~0.4 MP (512x768 class), crop 512 | same |
| SDXL sampling | ~0.8 MP, crop 896 | ~1.05 MP, crop 1024 |
| Hires refine factor SD1.5 / SDXL | 1.5 / 1.25 | 2.0 / 1.5 |
| Main steps SD1.5 / SDXL / Kontext | 25 / 25 / 20 | 30 / 32 / 28 |
| Face detailer passes | 1 | 2 |
| VAE tile size, ControlNet preprocessor res | 512 | 1024 |
| Upload cap (output size) crop / no-crop | 2048 / 1536 | 2048 / 2048 |
| claude Kontext final upscale | 1.5x | 2x |

Every value can still be overridden per job (`--steps`, `--hires`, `--detail-passes`).

### Pipeline (inpaint)
1. Mask: Florence-2-large from `--mask-prompt`, or `--mask` drawn mask, or
   `--full-mask` (SolidMask, no Florence).
2. Crop mode (default Juggernaut): InpaintCropImproved crops the mask region to a
   square model-native target. No-crop (default SD1.5): the whole frame is scaled
   to the model-native area at the photo's aspect ratio (never above it - this is
   what caused duplicated people / stretched bodies before).
3. Pass 1 at native size. SD1.5 uses InpaintModelConditioning (inpainting model);
   Juggernaut uses SetLatentNoiseMask at denoise 0.65 (standard checkpoint), the
   claude version uses the Fooocus inpaint patch at denoise 1.0.
4. Hires refine: upscale (lanczos; claude: 4x-UltraSharp) by the profile factor,
   re-sample masked area at denoise 0.35-0.4.
5. Back to full resolution: crop mode stitches; no-crop composites the result into
   the original with a grown + feathered mask, so unmasked pixels stay untouched.
6. FaceDetailer 1-2 passes (threshold 0.5, drop_size 32, own face prompt
   `--face-prompt`, SD1.5 guide 512); claude: SAM masks + hand pass.

`--full-mask` now means the same on both models: text-to-image at the photo's
aspect ratio (Juggernaut: empty latent, denoise 1.0; SD1.5: full inpaint mask,
denoise 1.0), or image-to-image when `--strength` is given. It always samples the
whole frame (`--crop` ignored).

### Kontext
LoRA is off by default (node removed); `--lora-strength 0.6` restores the old
behaviour. CFG 1, so negatives do nothing: put constraints in the instruction.
`--photo2` now works (second LoadImage node 191 was missing from the export).
claude version: T5 Q8_0, then a Juggernaut FaceDetailer pass at denoise 0.25 with
SAM, then 4x-UltraSharp to 1.5x/2x.

### Prompting
- Inpaint: describe only what goes inside the mask ("a red summer dress, cotton,
  natural folds"), not the whole scene - scene words inside a crop add people.
- Juggernaut: natural sentences, CFG 4.5; short negative (default provided).
- SD1.5: tag style works; default negative covers anatomy/duplicates.
- Kontext: imperative edit + what to keep ("Change X to Y. Keep the face, pose,
  framing, lighting and number of people exactly the same.").
- Default negatives / face / hand prompts live in `bridge/watcher.py`
  (DEFAULT_NEGATIVE, DEFAULT_FACE_PROMPT, DEFAULT_HAND_PROMPT).

### Verification status
`py bridge\watcher.py --selftest` builds and structurally checks 3168 switch
combinations (every reference, output slot and required input) against node
signatures as known for ComfyUI 0.3.x and the node packs used. Not yet run on a
live ComfyUI: on first open, red nodes mean a missing node pack or model, and the
`claude_*` Fooocus node names (comfyui-inpaint-nodes) are the most likely place for
a mismatch.
