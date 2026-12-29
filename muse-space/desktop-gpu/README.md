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
(`flux-kontext` | `sdxl-inpaint` | `lama-removal`), `input`, optional
`mask` (white = edit area), `prompt`, `strength`, `seed`, `output`.
Watcher uploads to ComfyUI (`/upload/image`), queues (`/prompt`),
polls `/history`, downloads via `/view`, writes result +
`<id>.status.json` to outbox, moves job to `inbox\done\` or
`inbox\failed\`. Failures never kill the watcher.

Scenario routing: remove people → `lama-removal` first, escalate to
`sdxl-inpaint`; align tables / geometry / custom → `flux-kontext`,
rerun seeds free; add text → deterministic overlay (no model);
Muse avatars dining → stay cloud (identity fidelity).

## 7. First experiment

1. `powershell -ExecutionPolicy Bypass -File install-check.ps1`
2. Start ComfyUI, open http://127.0.0.1:8188, run one built-in
   template to confirm GPU generation works.
3. Copy last night's restaurant photo + a mask into `inbox\`, add a
   `lama-removal` job and a `flux-kontext` "align the two tables" job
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

## Florence inpaint crop switch + resolution
- `make-job.py --crop` / `--no-crop`; default SD1.5 off, Juggernaut on.
- Input cap: 2048 crop / 1536 no-crop (Florence scenarios), 1280 others.
  Detailed-photo PNG output typically ~4MB+ at 2048; blank/solid far smaller.

## Florence inpaint full-mask (bypass Florence)
- `make-job.py --full-mask`: entire image is the mask (white PNG
  generated by watcher at capped input size, LoadImageMask node 99);
  Florence model/run nodes removed. Both Florence scenarios.
- `--mask-prompt` ignored; defaults `--no-crop`, explicit `--crop`
  overrides; cannot combine with `--photo2`.
- Example: `python bridge\make-job.py "inbox\blank.jpg" "flat solid blue color, no objects, no texture" --scenario sd15-florence-inpaint --full-mask --seed 43`

## Florence inpaint quality notes
- Juggernaut-XL v9 is standard (not dedicated inpaint): denoise 0.65, CFG 5, clean natural prompt, no SD1.5 tag spam. Dedicated Juggernaut-XL-Inpainting / Fooocus patch allows higher denoise.
- Crop context_from_mask_extend_factor 2.2; Juggernaut crop 832x1216 portrait (swap landscape), SD1.5 crop 512x512 (512x768 portrait native note).
- FaceDetailer before Save both: guide512 denoise0.35 threshold0.25 feather15 dilation20; requires Impact Pack+Subpack+face_yolov8m.pt in models/ultralytics/bbox/; if detector missing node errors explicitly — install or bypass in canvas.

## Multi-pass detailing + ControlNet (Florence inpaint)
- Pass 1 inpaint KSampler -> stitch -> FaceDetailer pass1 (guide512
  denoise0.35 threshold0.25 feather15) -> FaceDetailer pass2 (guide768
  denoise0.25 threshold0.3 feather10) -> Save. `--detail-passes 0|1|2`
  (default 2; 0 = raw inpaint, 1 = single detailer).
- `--controlnet depth|canny|openpose|off` (default off) +
  `--controlnet-strength 0.6`: watcher injects ControlNetLoader +
  preprocessor + ControlNetApplyAdvanced (start 0, end 0.8) into main
  KSampler only; preprocessor reads cropped pixels when crop on, full
  frame when off. Depth = pose/layout/room structure; canny = edges/
  architecture; openpose = body/hand/face pose lock (DWPreprocessor). Requires comfyui_controlnet_aux (Manager:
  ComfyUI ControlNet Auxiliary Preprocessors,
  https://github.com/Fannovel16/comfyui_controlnet_aux) — preprocessor
  nodes DepthAnythingV2Preprocessor / CannyEdgePreprocessor, depth
  weights auto-download on first use. NOT yet owner-GPU-verified.
- ControlNet models -> `ComfyUI\models\controlnet\` (exact filenames):
  | File | Download |
  |---|---|
  | `control_v11f1p_sd15_depth.pth` | https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11f1p_sd15_depth.pth |
  | `control_v11p_sd15_canny.pth` | https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11p_sd15_canny.pth |
  | `controlnet-depth-sdxl.safetensors` (rename on save) | https://huggingface.co/diffusers/controlnet-depth-sdxl-1.0/resolve/main/diffusion_pytorch_model.fp16.safetensors |
  | `controlnet-canny-sdxl.safetensors` (rename on save) | https://huggingface.co/diffusers/controlnet-canny-sdxl-1.0/resolve/main/diffusion_pytorch_model.fp16.safetensors |
  | `control_v11p_sd15_openpose.pth` | https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11p_sd15_openpose.pth |
  | `controlnet-openpose-sdxl.safetensors` | https://huggingface.co/ll00292007/Controlnet-sdxl-1.0/resolve/main/controlnet-openpose-sdxl.safetensors |
- Examples:
  `python bridge\make-job.py "inbox\photo.jpg" "<prompt>" --scenario juggernaut-florence-inpaint --mask-prompt "<object>" --controlnet depth --seed 43`
  `python bridge\make-job.py "inbox\photo.jpg" "<prompt>" --scenario sd15-florence-inpaint --mask-prompt "<object>" --controlnet canny --controlnet-strength 0.5 --detail-passes 1 --seed 43`
- SDXL canny: https://huggingface.co/ll00292007/Controlnet-sdxl-1.0/resolve/71d0befba72b676a5be9e5055149dedf62d2c24e/controlnet-canny-sdxl.safetensors -> `ComfyUI\models\controlnet\controlnet-canny-sdxl.safetensors`
- SDXL openpose: https://huggingface.co/ll00292007/Controlnet-sdxl-1.0/resolve/main/controlnet-openpose-sdxl.safetensors -> `ComfyUI\models\controlnet\controlnet-openpose-sdxl.safetensors`
- SD1.5 openpose: https://huggingface.co/lllyasviel/ControlNet-v1-1/resolve/main/control_v11p_sd15_openpose.pth -> `ComfyUI\models\controlnet\`
- SDXL depth: https://huggingface.co/diffusers/controlnet-depth-sdxl-1.0/resolve/main/diffusion_pytorch_model.fp16.safetensors -> save as `ComfyUI\models\controlnet\controlnet-depth-sdxl.safetensors`

## Juggernaut full-mask speed/VRAM (8GB)
- Full-mask cap: Juggernaut **832** long edge (SD1.5 1024); was 1024,
  VAE encode OOM -> tiled retry + SDXL/ControlNet thrash.
- Steps default **20** (template was 35). `--steps N` overrides.
- `--detail-passes` default **1** with `--full-mask` or `--controlnet`
  (else 2); each FaceDetailer pass reloads detector+checkpoint.
- Tiled VAE: VAEDecodeTiled both workflows, VAEEncodeTiled Juggernaut
  (tile512 overlap64, core nodes); SD1.5 VAEEncodeForInpaint has no
  tiled variant, kept.
- ControlNet Juggernaut full-mask: preprocessor resolution 512,
  strength default 0.5, end_percent 0.7 (late steps ControlNet-free).
- Unload hints: before a Juggernaut full-mask+ControlNet run, free
  VRAM — ComfyUI Manager "Unload Models" / restart ComfyUI, close
  other GPU apps; avoid running Kontext (GGUF) right before without
  unloading. If still OOM: `--detail-passes 0`, `--steps 15`, or
  drop ControlNet. Watcher log line shows cap/steps/detail per job.
