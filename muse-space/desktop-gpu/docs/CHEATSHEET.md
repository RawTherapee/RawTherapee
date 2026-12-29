# make-job.py cheatsheet + quality spot-check plan

Commands are PowerShell, run from the `desktop-gpu` folder. `make-job.py` copies
your photo into `inbox\`, so the photo can live anywhere.

## 0. Setup (once per session)

```powershell
# terminal 1: ComfyUI running on 127.0.0.1:8188, then the watcher
$env:MUSE_GPU = "5080"                 # or "5060": this machine's card
py bridge\watcher.py

# terminal 2: same GPU setting (make-job prints the settings it will use),
# your test photo, and a fixed seed so runs are comparable
$env:MUSE_GPU = "5080"
$IMG  = "C:\photos\test.jpg"           # a photo with a person (face + hands visible), >= 1500 px
$SEED = 43
```
`--gpu` on a single job overrides `MUSE_GPU` for that job.

Splatting (`@S`) passes each array element as a separate argument, so one
variable holds the switches shared by a block of tests.

Each job's results:
- `outbox\<job-id>_result.png`: the image.
- `outbox\<job-id>.status.json`: `ok`, seconds taken, or the error text.
- `bridge.log`: one `build <job-id>: ...` line per job listing the settings that were actually used (gpu, steps, crop, work size, hires, denoise, mask source). Check this line first if a result looks wrong.
- To see the exact graph that ran, drag the result PNG onto the ComfyUI canvas.

`--tag` puts a label in the job id and output filename (`job-...-A2-crop_result.png`), so
side-by-side comparisons are easy. Queue a whole block at once; the watcher runs jobs in order.

## 1. Switch reference

| Switch | Applies to | Effect | Default |
|---|---|---|---|
| `--scenario NAME` | all | which workflow (table in section 2) | `flux-kontext-q6` |
| `--gpu 5060\|5080` | all | VRAM/time profile: sizes, steps, hires, passes | watcher `--gpu` / `MUSE_GPU` / 5060 |
| `--seed N` | all | fixed seed; keep it constant for A/B tests | 42 |
| `--tag TEXT` | all | label in job id + output name | none |
| `--steps N` | all | main-pass steps | 5060: 25/25/20, 5080: 30/32/28 (SD1.5/SDXL/Kontext) |
| `--mask-prompt "the dress"` | inpaint | what Florence-2 masks | "the main subject" |
| `--mask file.png` | inpaint | drawn mask (white = edit), replaces Florence | off |
| `--full-mask` | inpaint | whole frame is the canvas: text-to-image at the photo's aspect | off |
| `--strength X` | inpaint | main-pass denoise; with `--full-mask` = image-to-image | SD1.5 1.0, Juggernaut 0.65, claude Juggernaut 1.0 |
| `--crop` / `--no-crop` | inpaint | crop the mask region (detail) vs whole frame + composite | Juggernaut crop, SD1.5 no-crop |
| `--hires X` | inpaint, claude Kontext | hires refine factor (claude Kontext: final upscale); `1` = off | 5060: 1.5/1.25/1.5, 5080: 2/1.5/2 (SD1.5/SDXL/claude Kontext) |
| `--detail-passes 0\|1\|2` | inpaint, claude Kontext | face detailer passes (claude Kontext has one) | 5060: 1, 5080: 2 |
| `--face-prompt "..."` | inpaint, claude Kontext | prompt for face crops; `same` = reuse the main prompt | generic realistic face |
| `--no-hands` | claude inpaint | skip the hand detailer pass | hands on |
| `--controlnet depth\|canny\|openpose` | inpaint | lock structure/pose of the main pass | off |
| `--controlnet-strength X` | inpaint | ControlNet weight | 0.6 (0.5 Juggernaut full-mask on 5060) |
| `--negative "..."` | inpaint, claude Kontext face pass | negative prompt | per model (see `watcher.py` DEFAULT_NEGATIVE) |
| `--photo2 file` | Kontext | second image (subject/reference) stitched beside the first | off |
| `--lora-strength X` | Kontext | Flux LoRA; 0 removes the node | 0 |

Ignored where they don't apply: `--controlnet`, `--strength`, `--mask*` on Kontext;
`--photo2`, `--lora-strength` on inpaint. The base Kontext workflow has no face pass.

## 2. Scenarios

| `--scenario` | Use for | Extra models (main README "Proposed models") |
|---|---|---|
| `sd15-florence-inpaint` | quick inpaint, low VRAM | none |
| `juggernaut-florence-inpaint` | photoreal inpaint / text-to-image | none |
| `flux-kontext-q6` | instruction edits ("make it night") | none |
| `claude-sd15-florence-inpaint` | as SD1.5 + better VAE, upscaler, SAM, hands | ft-MSE VAE, 4x-UltraSharp, SAM, hand_yolov8s |
| `claude-juggernaut-florence-inpaint` | as Juggernaut + real inpainting (Fooocus), Union ControlNet | Fooocus inpaint + node pack, 4x-UltraSharp, SAM, hand_yolov8s, (Union ProMax) |
| `claude-flux-kontext-q6` | as Kontext + face pass + upscale | T5 Q8_0, 4x-UltraSharp, SAM (+ your Juggernaut) |

## 3. Prompting rules that matter most

- **Inpaint:** describe only what goes inside the mask, e.g. `"a red linen summer dress, natural folds"`.
  Scene words such as "two women at a beach" get painted into the masked area and add people.
- **Full-mask (text-to-image):** describe the whole picture, and say how many people:
  `"one woman, portrait, sitting in a cafe, window light, 85mm photo"`.
- **Juggernaut:** natural sentences. SD1.5: tag style is fine.
- **Kontext:** an imperative edit plus what to keep:
  `"Change the jacket to black leather. Keep the face, pose, framing, lighting and number of people exactly the same."`
  Negatives do nothing on Kontext.

## 4. Spot-check plan

Rule: same photo, same seed, change **one** switch per test, and compare each test
against the baseline of its block. Pick a `--mask-prompt` that exists in your photo
(below: `"the shirt"`) and adjust the prompt to match.

### A. sd15-florence-inpaint
```powershell
$S = "--scenario","sd15-florence-inpaint","--seed",$SEED,"--mask-prompt","the shirt"
$P = "a dark blue denim shirt, natural fabric folds, realistic photo"
py bridge\make-job.py $IMG $P @S --tag A1-base
py bridge\make-job.py $IMG $P @S --tag A2-crop        --crop
py bridge\make-job.py $IMG $P @S --tag A3-nohires     --hires 1
py bridge\make-job.py $IMG $P @S --tag A4-nodetail    --detail-passes 0
py bridge\make-job.py $IMG $P @S --tag A5-cn-depth    --controlnet depth
py bridge\make-job.py $IMG "one woman, portrait, cafe, window light, realistic photo" @S --tag A6-txt2img --full-mask
py bridge\make-job.py $IMG "same person, oil painting style" @S --tag A7-img2img --full-mask --strength 0.5
```
| Test | Look for |
|---|---|
| A1 vs A2 | crop: sharper detail in a small mask; no-crop: better blend across a large mask |
| A1 vs A3 | hires: finer fabric texture, cleaner edges; without hires: softer |
| A1 vs A4 | detailer on: fixed eyes and teeth; check it hasn't changed who the person is |
| A5 | shirt keeps the body shape and folds of the original |
| A6 | exactly one person, correct proportions (the old 1024 px version duplicated people) |
| A7 | original layout kept; try `--strength` 0.3 / 0.5 / 0.7 |

### B. juggernaut-florence-inpaint
```powershell
$S = "--scenario","juggernaut-florence-inpaint","--seed",$SEED,"--mask-prompt","the shirt"
py bridge\make-job.py $IMG $P @S --tag B1-base
py bridge\make-job.py $IMG $P @S --tag B2-nocrop      --no-crop
py bridge\make-job.py $IMG $P @S --tag B3-strength85  --strength 0.85
py bridge\make-job.py $IMG $P @S --tag B4-nohires     --hires 1
py bridge\make-job.py $IMG $P @S --tag B5-cn-pose     --controlnet openpose
py bridge\make-job.py $IMG "one woman, portrait, cafe, window light, 85mm photo" @S --tag B6-txt2img --full-mask
py bridge\make-job.py $IMG "same scene at golden hour" @S --tag B7-img2img --full-mask --strength 0.55
py bridge\make-job.py $IMG $P @S --tag B8-5060        --gpu 5060
```
| Test | Look for |
|---|---|
| B1 vs B3 | 0.85 changes more, but watch for seams/ghosting at the mask edge (the reason the claude version exists) |
| B1 vs B4 | hires gain at about 1 MP |
| B5 | pose and hands kept while the shirt changes |
| B6 vs A6 | SDXL vs SD1.5 text-to-image: skin, hands, background realism |
| B1 vs B8 | on the 5080 machine: how much the smaller 5060 profile costs in quality, and how much faster it is (on a 5060, B8 is identical to B1) |

### C. flux-kontext-q6
```powershell
$S = "--scenario","flux-kontext-q6","--seed",$SEED
$K = "Change the shirt to dark blue denim. Keep the face, pose, framing, lighting and number of people exactly the same."
py bridge\make-job.py $IMG $K @S --tag C1-base
py bridge\make-job.py $IMG $K @S --tag C2-steps28 --steps 28
py bridge\make-job.py $IMG $K @S --tag C3-lora06  --lora-strength 0.6
py bridge\make-job.py $IMG "Place the person from the right image into the left scene, matching the lighting." @S --tag C4-photo2 --photo2 "C:\photos\subject.jpg"
```
| Test | Look for |
|---|---|
| C1 vs C3 | the old behaviour: if C3 has worse faces or ignores the instruction, keep the LoRA off |
| C1 vs C2 | 28 steps on a 5060: is the detail worth the extra time? |
| C4 | `--photo2` works (it used to fail) |

### D-F. claude_* versions (after downloading the proposed models)
Run the same command as the matching baseline with the claude scenario, then compare
the two results side by side.
```powershell
$SD = "--scenario","claude-sd15-florence-inpaint","--seed",$SEED,"--mask-prompt","the shirt"
$SJ = "--scenario","claude-juggernaut-florence-inpaint","--seed",$SEED,"--mask-prompt","the shirt"
$SK = "--scenario","claude-flux-kontext-q6","--seed",$SEED
py bridge\make-job.py $IMG $P @SD --tag D1-vs-A1
py bridge\make-job.py $IMG $P @SD --tag D2-nohands     --no-hands
py bridge\make-job.py $IMG $P @SJ --tag E1-vs-B1
py bridge\make-job.py $IMG $P @SJ --tag E2-strength08  --strength 0.8
py bridge\make-job.py $IMG $P @SJ --tag E3-union-depth --controlnet depth
py bridge\make-job.py $IMG $K @SK --tag F1-vs-C1
py bridge\make-job.py $IMG $K @SK --tag F2-noupscale   --hires 1
py bridge\make-job.py $IMG $K @SK --tag F3-noface      --detail-passes 0
```
| Test | Look for |
|---|---|
| D1 vs A1 | sharper eyes and face (VAE), crisper texture (upscaler), cleaner face edges (SAM) |
| D1 vs D2 | the hand pass fixes fingers without changing the pose |
| E1 vs B1 | Fooocus: the whole object replaced cleanly, no edge seams, even at denoise 1.0 |
| E3 | Union ControlNet holds structure as well as the separate depth model in B |
| F1 vs C1 | the face pass fixes Kontext's waxy skin; final image 1.5-2x larger |
| F1 vs F3 | the face pass keeps identity (denoise 0.25); if it drifts, keep F3 |

## 5. If something goes wrong

| Symptom | Try |
|---|---|
| status `ok:false`, "...not found" / node type missing | the model or node pack for that scenario isn't installed (section 2) |
| out of memory on the 5060 | `--hires 1 --detail-passes 0`, or drop `--controlnet` |
| extra people / duplicated bodies | a narrower inpaint prompt, `--crop`, lower `--strength`; with `--full-mask` state the number of people |
| face changed identity | `--detail-passes 1` or `0`, or `--face-prompt same` (reuse the main prompt) |
| visible seam around the edit | SD1.5: `--crop`; Juggernaut: lower `--strength` or the claude version (Fooocus) |
| mask grabbed the wrong thing | a more specific `--mask-prompt` ("the man's blue shirt"), or draw one and pass `--mask` |
| wrong settings used | read the `build <job-id>:` line in `bridge.log` |
