# RawTherapee + local GPU AI sidecar (Windows, RTX 5060 Laptop 8 GB)

RawTherapee stays the photographic core. ComfyUI on your Alienware
(RTX 5060 Laptop, 8 GB GDDR7, Blackwell, driver 610.74, 32 GB RAM)
handles only AI-mode scenarios, locally, no tokens. RAW + PP3 remain
archival; AI results are derivatives judged in the compare slider.

Verified 2026-12-28 against ComfyUI docs and Hugging Face listings;
sizes approximate, links may move — see "Unverified" at the end.

## Package index (v2 bridge)

- `docs/BRIDGE.md` — architecture, transport, security, PP3 contract
- `bridge/watcher.py` — v2 watcher: heartbeat, retries, log, atomic status
- `workflows/README.md` — export owner's proven Kontext API JSON
- `docs/CHEATSHEET.md` — make-job.py switches + quality spot-check plan
- `space-integration.md` — Local GPU spec for Space artifact builder
- `install-bridge.ps1` — folders + ComfyUI API check, no admin/firewall
- `install-check.ps1`, `SECURITY.md`, `inbox/`, `outbox/`

## 1. Install ComfyUI portable (Blackwell-correct build)

1. Go to https://docs.comfy.org/installation/comfyui_portable_windows
2. Download **Nvidia GPU (CUDA 13.0, Python 3.13)** — the modern RTX
   package. Do NOT take the CUDA 12.6 package (GTX 10-series and older).
   Blackwell (RTX 50-series, sm_120) needs PyTorch built for
   CUDA 12.8+; older builds launch fine then crash on first generation
   with "no kernel image is available for execution on the device".
3. Extract with 7-Zip to a short path, e.g. `D:\AI\ComfyUI_windows_portable`
   (avoid OneDrive-synced folders and very long paths).
4. Double-click `run_nvidia_gpu.bat`. First start takes a minute;
   browser should open http://127.0.0.1:8188
5. Verify GPU: in the console window, look for your RTX 5060 named as
   the CUDA device. Or run, from the portable folder:
   `.\python_embeded\python.exe -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_device_name(0))"`
   Expect a cu128/cu130 build, `True`, and `NVIDIA GeForce RTX 5060 Laptop GPU`.

## 2. Install Git + ComfyUI-GGUF custom node

Required so ComfyUI can load `.gguf` models (Kontext + T5 above).

1. Install **Git for Windows** from https://git-scm.com/download/win
   (default options; provides Git Bash). Verify: `git --version`
2. Clone into `custom_nodes`. Owner Comfy Desktop path:
   `C:\Users\fireb\AppData\Local\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\custom_nodes\`
   In Git Bash or PowerShell:
   ```
   cd "$env:LOCALAPPDATA\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\custom_nodes"
   git clone https://github.com/city96/ComfyUI-GGUF
   ```
   Portable instead: clone into `ComfyUI\custom_nodes\` under portable root.
3. Install Python requirement into ComfyUI's own Python:
   - Comfy Desktop: build's **Terminal** tab ->
     `pip install -r custom_nodes/ComfyUI-GGUF/requirements.txt`
   - Portable: `.\python_embeded\python.exe -s -m pip install -r .\ComfyUI\custom_nodes\ComfyUI-GGUF\requirements.txt`
4. Restart ComfyUI; node menu shows **Unet Loader (GGUF)** and
   **DualCLIPLoader (GGUF)**. Missing -> check startup log import errors.
5. No-Git alternative: ComfyUI Manager -> search "ComfyUI-GGUF" -> Install,
   restart. Git preferred: reproducible, `git pull` updates.


Verified on owner install 2026-12-28: plain PowerShell has no `pip`
(expected — ComfyUI Python is not on system PATH). Use Comfy Desktop
build -> **Terminal** tab; prompt shows `(.venv)` in
`...\ComfyUI-Installs\ComfyUI\ComfyUI>`. There,
`pip install -r custom_nodes/ComfyUI-GGUF/requirements.txt` installed
`gguf==0.19.0` + `protobuf==7.37.1`. Then click **Restart** (top-right
of build panel) and verify Unet Loader (GGUF) in node menu.
Clone directly into custom_nodes; cloning to Downloads first only
creates a stray copy to move/delete.

## 3. Download models (8 GB tier, ~20 GB total)

| File | Size | Put in | Source |
|---|---|---|---|
| `flux1-kontext-dev-Q4_K_S.gguf` | ~6.3–6.8 GB | `ComfyUI\models\unet\` | https://huggingface.co/unsloth/FLUX.1-Kontext-dev-GGUF/resolve/main/flux1-kontext-dev-Q4_K_S.gguf |
| `t5-v1_1-xxl-encoder-Q4_K_S.gguf` | ~2.7 GB | `ComfyUI\models\clip\` | https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/main/t5-v1_1-xxl-encoder-Q4_K_S.gguf |
| `clip_l.safetensors` | ~0.25 GB | `ComfyUI\models\clip\` | https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/clip_l.safetensors |
| `ae.safetensors` (FLUX VAE) | ~0.34 GB | `ComfyUI\models\vae\` | https://huggingface.co/flux-safetensors/flux-safetensors/resolve/main/ae.safetensors |
| `sd_xl_base_1.0.safetensors` | ~6.9 GB | `ComfyUI\models\checkpoints\` | https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors |
| `sd_xl_base_1.0_inpainting_0.1.safetensors` | ~5.1 GB | `ComfyUI\models\checkpoints\` | https://huggingface.co/wangqyqq/sd_xl_base_1.0_inpainting_0.1.safetensors/resolve/main/sd_xl_base_1.0_inpainting_0.1.safetensors |

Notes:
- Kontext Q4_K_S at 8 GB VRAM runs with CPU offload to your 32 GB RAM;
  expect roughly 1–3 min per edit at ~1 MP. Work at rendered-derivative
  size (1024–1536 px long edge), not full 24 MP.
- FLUX dev-family weights: non-commercial terms. Fine for personal
  photos; check before any commercial use.
- Some FLUX repos are gated (accept license + HF login). The unsloth
  GGUF mirror above was ungated when checked.
- Newer ComfyUI also accepts `models\diffusion_models\` and
  `models\text_encoders\`; GGUF loaders read both old and new names.

## 4. Optional: LaMa eraser via IOPaint

Fastest people/clutter removal. IOPaint is archived/unmaintained
(last release Mar 2025) — treat as a disposable eraser in its own venv:

```
py -3.10 -m venv %USERPROFILE%\iopaint-env
%USERPROFILE%\iopaint-env\Scripts\activate
pip install iopaint
iopaint start --model=lama --device=cuda --port=8080
```

First start downloads the LaMa model automatically. If CUDA install
fights Blackwell, `--device=cpu` still works (seconds-to-a-minute).
Keep it localhost-only (SECURITY.md).

## 5. RawTherapee same-build note

Desktop is RawTherapee 5.12; the Muse Space engine is your fork
`dev` build. PP3 profiles interchange between them — that is the
contract. Export PP3 from the Space ("Export PP3 for Windows"), load
in desktop 5.12, and vice versa; if a parameter renders differently,
note it (version skew), don't silently re-tune. AI sidecar receives a
rendered TIFF/JPEG derivative + mask, never the RAW.

## 6. Bridge: watched folder

```
bridge\watcher.py     stdlib-only watcher (this package)
workflows\            ComfyUI API-format templates + placeholders
inbox\  outbox\       drop job JSON + images in inbox; results in outbox
install-check.ps1     PASS/FAIL environment check
```

Run:
```
py bridge\watcher.py --selftest     # mock server, no GPU needed
py bridge\watcher.py                # watch inbox\, ComfyUI on 127.0.0.1:8188
py bridge\watcher.py --once         # single scan
```

Job JSON (see `bridge\example-job.json`): `id`, `scenario`
(see `python bridge\make-job.py --help` for the list), `input`, optional
`mask` (white = edit area), `prompt`, `strength`, `seed`, `gpu`, `output`.
Watcher uploads to ComfyUI (`/upload/image`), queues (`/prompt`),
polls `/history`, downloads via `/view`, writes result +
`<id>.status.json` to outbox, moves job to `inbox\done\` or
`inbox\failed\`. Failures never kill the watcher.

Scenario routing: remove or replace an object → `juggernaut-florence-inpaint`
(`--mask-prompt`); align tables / geometry / custom → `flux-kontext-q6`,
rerun seeds free; add text → deterministic overlay (no model);
Muse avatars dining → stay cloud (identity fidelity).

## 7. First experiment

1. `powershell -ExecutionPolicy Bypass -File install-check.ps1`
2. Start ComfyUI, open http://127.0.0.1:8188, run one built-in
   template to confirm GPU generation works.
3. Copy last night's restaurant photo + a mask into `inbox\`, add a
   `lama-removal` job and a `flux-kontext-q6` "align the two tables" job
   at seeds 42/43/44. Compare against cloud results in the slider.

## Unverified / verify on first run

- Exact T5 GGUF and `ae.safetensors` mirror URLs (repos move; filenames
  and folders above are the stable part).
- Workflow node wiring (ReferenceLatent for Kontext, UNETLoader +
  VAEEncodeForInpaint for SDXL) — templates follow documented ComfyUI
  patterns but were not run on a live ComfyUI here. First run: load
  the equivalent built-in template in the UI and diff node names.
- IOPaint on Blackwell CUDA — CPU fallback documented above.

## Replacement checkpoints (owner-selected, 2026-12-28)

| Original | Replacement | Copy file to | Source |
|---|---|---|---|
| `flux1-kontext-dev-Q6_K.gguf` | Keep QuantStack FLUX.1-Kontext-dev-Q6_K + Flux NSFW LoRA | `ComfyUI\models\unet\flux1-kontext-dev-Q6_K.gguf` + LoRA below | https://huggingface.co/QuantStack/FLUX.1-Kontext-dev-GGUF/resolve/main/flux1-kontext-dev-Q6_K.gguf |
| — (LoRA) | `nsfw_flux_lora_v1.safetensors` | `ComfyUI\models\loras\nsfw_flux_lora_v1.safetensors` | https://huggingface.co/Nesslovver/Nsfw_flux_lora/resolve/main/nsfw_flux_lora_v1.safetensors |
| `sd_xl_base_1.0.safetensors` | LUSTIFY! SDXL v2.0 `lustifySDXLNSFWSFW_v20.safetensors` | `ComfyUI\models\checkpoints\lustifySDXLNSFWSFW_v20.safetensors` | https://huggingface.co/shootstuff/LUSTIFY-v2.0/resolve/main/lustifySDXLNSFWSFW_v20.safetensors |
| `sd_xl_base_1.0_inpainting_0.1.safetensors` | Juggernaut XL Inpainting `juggernautXL_versionXInpaint.safetensors` | `ComfyUI\models\checkpoints\juggernautXL_versionXInpaint.safetensors` | https://huggingface.co/crj/dl-ws/resolve/f0403c375b29837f99f2fa50db621695a2055276/juggernautXL_versionXInpaint.safetensors |

After replacing, re-export API workflows from ComfyUI (LoRA loader node for Kontext) and update `workflows/` filenames so watcher scenarios match.

| Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors | https://huggingface.co/RunDiffusion/Juggernaut-XL-v9/resolve/main/Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors | `ComfyUI\models\checkpoints\Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors` |

## ComfyUI-Florence2
- Repo: https://github.com/kijai/ComfyUI-Florence2 (installed via ComfyUI Manager; repo documents underlying method, possible future direct calls from RawTherapee panel)
- Nodes: DownloadAndLoadFlorence2Model, Florence2Run (referring_expression_segmentation auto-mask)

| taesdxl_decoder.safetensors | https://huggingface.co/UmeAiRT/ComfyUI-Auto-Installer-Assets/resolve/e54f2c7305d7335c47f54e84927765f4fb21ecce/models/vae_approx/taesdxl_decoder.safetensors | `ComfyUI\models\vae_approx\taesdxl_decoder.safetensors` |
Preview: Settings -> Live preview method -> taesd, restart. SDXL/Juggernaut flows; Flux needs taef1_decoder.
- ComfyUI-Inpaint-CropAndStitch: https://github.com/lquesada/ComfyUI-Inpaint-CropAndStitch (Manager install, Florence inpaint crop/stitch)

## SD1.5 inpaint (CPU debug / desktop test)
- Checkpoint: https://huggingface.co/runwayml/stable-diffusion-inpainting/resolve/main/sd-v1-5-inpainting.ckpt
- Copy file to: `ComfyUI\models\checkpoints\sd-v1-5-inpainting.ckpt`
- Florence-2-base/large auto-download via DownloadAndLoadFlorence2Model.
- Note: SD1.5 dedicated inpaint, denoise 1.0, 512-native; not interchangeable with Juggernaut XL.

## Florence inpaint + Kontext (managed workflows, 2026-12-29)
Full description (GPU profiles, pipeline, prompting): `workflows\README.md`.

- GPU switch: `make-job.py --gpu 5060|5080` (or `watcher.py --gpu`, env
  `MUSE_GPU`; default 5060). Steps, sizes, hires factor, detailer passes and
  VAE tiles follow the profile; `--steps/--hires/--detail-passes` override.
- Sampling never exceeds the model-native area (SD1.5 ~0.4 MP, SDXL ~0.8/1.05 MP);
  a hires refine pass and stitch/composite bring the result back to full size.
- `--crop` / `--no-crop` (default Juggernaut on, SD1.5 off). No-crop composites
  the edit into the untouched original.
- `--full-mask`: text-to-image at the photo's aspect ratio on both models;
  `--strength 0.5` turns it into image-to-image. Always whole-frame.
- `--mask file.png` drawn mask (white = edit) instead of Florence.
- `--face-prompt`, `--detail-passes 0|1|2`, `--no-hands` (claude only).
- Kontext: `--lora-strength` (default 0 = LoRA removed); negatives are ignored
  (CFG 1); `--photo2` fixed.
- `--controlnet depth|canny|openpose` (+ `--controlnet-strength`): main pass
  only, end_percent 0.7. Requires comfyui_controlnet_aux
  (https://github.com/Fannovel16/comfyui_controlnet_aux). The `claude-juggernaut`
  scenario uses one ControlNet Union ProMax model for all three modes.
- Examples:
  `python bridge\make-job.py "inbox\photo.jpg" "a red summer dress, natural folds" --scenario juggernaut-florence-inpaint --mask-prompt "the dress" --gpu 5080 --seed 43`
  `python bridge\make-job.py "inbox\photo.jpg" "portrait of a woman in a cafe, window light" --scenario sd15-florence-inpaint --full-mask --seed 43`
  `python bridge\make-job.py "inbox\photo.jpg" "Make it golden hour. Keep the people, faces and framing unchanged." --scenario claude-flux-kontext-q6 --gpu 5060`
- ControlNet models (base scenarios) -> `ComfyUI\models\controlnet\` (exact filenames):
  | File | Download |
  |---|---|
  | `control_v11f1p_sd15_depth.pth` | https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11f1p_sd15_depth.pth |
  | `control_v11p_sd15_canny.pth` | https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11p_sd15_canny.pth |
  | `control_v11p_sd15_openpose.pth` | https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11p_sd15_openpose.pth |
  | `controlnet-depth-sdxl.safetensors` (rename on save) | https://huggingface.co/diffusers/controlnet-depth-sdxl-1.0/resolve/main/diffusion_pytorch_model.fp16.safetensors |
  | `controlnet-canny-sdxl.safetensors` | https://huggingface.co/ll00292007/Controlnet-sdxl-1.0/resolve/71d0befba72b676a5be9e5055149dedf62d2c24e/controlnet-canny-sdxl.safetensors |
  | `controlnet-openpose-sdxl.safetensors` | https://huggingface.co/ll00292007/Controlnet-sdxl-1.0/resolve/main/controlnet-openpose-sdxl.safetensors |
- 8 GB tips: if a 5060 run still runs out of memory, unload models in ComfyUI
  Manager before Juggernaut + ControlNet, or use `--hires 1 --detail-passes 0`.

## Proposed models for the claude_* workflows
Checkpoints stay the same (Kontext Q6_K, SD1.5 inpainting, Juggernaut XL v9).
These add-ons target realism: sharper faces and eyes, real inpainting for SDXL,
cleaner face/hand masks, better upscaling. All fit on both GPUs.

| File (exact name) | Used by | Copy to | Source |
|---|---|---|---|
| `vae-ft-mse-840000-ema-pruned.safetensors` | claude SD1.5 (VAE: sharper faces/eyes than the bundled one) | `ComfyUI\models\vae\` | https://huggingface.co/stabilityai/sd-vae-ft-mse-original/resolve/main/vae-ft-mse-840000-ema-pruned.safetensors |
| `fooocus_inpaint_head.pth` + `inpaint_v26.fooocus.patch` | claude Juggernaut (turns Juggernaut XL into a true inpaint model, denoise 1.0) | `ComfyUI\models\inpaint\` | https://huggingface.co/lllyasviel/fooocus_inpaint (both files) + node pack https://github.com/Acly/comfyui-inpaint-nodes |
| `controlnet-union-sdxl-1.0-promax.safetensors` (rename) | claude Juggernaut `--controlnet` (one model: depth/pose/canny) | `ComfyUI\models\controlnet\` | `diffusion_pytorch_model_promax.safetensors` from https://huggingface.co/xinsir/controlnet-union-sdxl-1.0 |
| `4x-UltraSharp.pth` | all claude (hires/upscale) | `ComfyUI\models\upscale_models\` | ComfyUI Manager > Model Manager, or Hugging Face repo lokCX/4x-Ultrasharp |
| `sam_vit_b_01ec64.pth` | all claude (FaceDetailer SAM masks; Impact Pack may already have it) | `ComfyUI\models\sams\` | https://dl.fbaipublicfiles.com/segment_anything/sam_vit_b_01ec64.pth |
| `hand_yolov8s.pt` | claude SD1.5 / Juggernaut (hand pass) | `ComfyUI\models\ultralytics\bbox\` | https://huggingface.co/Bingsu/adetailer/resolve/main/hand_yolov8s.pt |
| `t5-v1_1-xxl-encoder-Q8_0.gguf` | claude Kontext (better instruction understanding than Q6_K) | `ComfyUI\models\clip\` | https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/main/t5-v1_1-xxl-encoder-Q8_0.gguf |

Further options, not wired in (larger changes): SAM2 / GroundingDINO masks
instead of Florence polygons for hair and fingers; IP-Adapter FaceID or InstantID
on Juggernaut to keep a person's identity through heavy edits.
