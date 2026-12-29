#!/usr/bin/env python3
"""Watched-folder bridge: RawTherapee derivatives -> local ComfyUI -> outbox.

Python standard library only. No network exposure: talks only to a local
ComfyUI at http://127.0.0.1:8188 by default.

Job JSON (place in inbox/, with input/mask files beside it):
{
  "id": "restaurant-align-001",
  "scenario": "flux-kontext-q6" | "juggernaut-florence-inpaint" | ...  // see WORKFLOWS
  "input": "IMG_8477.jpg",
  "mask": "IMG_8477_mask.png",        // optional; white = edit area
  "prompt": "align the two tables into one straight line",
  "strength": 0.6,                     // optional main-pass denoise override;
                                       // with full_mask: image-to-image strength
  "seed": 42,
  "output": "IMG_8477_local-align.jpg", // optional; default <id>_result.png
  "gpu": "5060" | "5080",              // GPU profile; default watcher --gpu / MUSE_GPU
  "steps": 30,                         // optional main-pass steps (default per profile)
  "crop": true,                        // Florence inpaint only; default on for
                                       // Juggernaut, off for SD1.5; off with full_mask
  "full_mask": true,                   // Florence scenarios only; whole frame is the
                                       // canvas: text-to-image (or image-to-image
                                       // when "strength" is set), photo aspect ratio
  "mask_prompt": "the dress",          // Florence target; ignored with mask/full_mask
  "controlnet": "depth"|"canny"|"openpose"|"off", // Florence only; structure lock
  "controlnet_strength": 0.6,
  "detail_passes": 2,                  // FaceDetailer 0|1|2; default per profile
  "face_prompt": "...",                // FaceDetailer prompt (default generic face)
  "hand_pass": true,                   // claude-* inpaint only: hand detailer
  "hires": 1.5,                        // hires refine factor (claude flux: final
                                       // upscale); <= 1 disables; default per profile
  "lora_strength": 0.0                 // Kontext LoRA; 0 (default) removes it
}

Result: outbox/<output> + outbox/<id>.status.json
Processed job files move to inbox/done/ (success) or inbox/failed/.
"""
import argparse, datetime, json, mimetypes, os, shutil, struct, subprocess, sys, tempfile, time, zlib
import urllib.request, urllib.error, uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = {
    "flux-kontext-q6": "flux-kontext-gguf_K6.json",
    "kontext-subject-scene": "kontext-subject-scene-facedetailer.json",
    "juggernaut-inpaint": "juggernaut_xl_inpaint_facedetailer.json",
    "juggernaut-txt2img": "juggernaut_xl_facedetailer.json",
    "juggernaut-florence-inpaint": "juggernaut_xl_florence2_inpaint.json",
    "sd15-florence-inpaint": "sd15_florence_inpaint.json",
    "claude-flux-kontext-q6": "claude_flux-kontext-gguf_K6.json",
    "claude-juggernaut-florence-inpaint": "claude_juggernaut_xl_florence2_inpaint.json",
    "claude-sd15-florence-inpaint": "claude_sd15_florence_inpaint.json",
}

LOG_PATH = ROOT / "bridge.log"
def _now(): return datetime.datetime.now(datetime.timezone.utc).isoformat()
def log(msg):
    line = f"{_now()} [bridge] {msg}"
    print(line, flush=True)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as f: f.write(line + "\n")
    except OSError: pass
def write_json_atomic(path: Path, obj):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, indent=2), encoding="utf-8")
    os.replace(tmp, path)
def heartbeat(outbox: Path, base: str, state="idle", current=None):
    comfy_ok = False
    try:
        http_json(base + "/system_stats", timeout=3); comfy_ok = True
    except Exception: pass
    try:
        write_json_atomic(outbox / "heartbeat.json",
            {"ts": _now(), "state": state, "current_job": current,
             "comfy_url": base, "comfy_ok": comfy_ok, "pid": os.getpid()})
    except OSError: pass

def http_json(url, payload=None, timeout=30):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data,
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code} {url}: {e.read().decode(errors='replace')[:1500]}") from e

def upload_image(base, path: Path, unique_prefix="", cap=1280) -> str:
    """POST /upload/image (multipart, stdlib). Returns ComfyUI filename."""
    data = path.read_bytes(); name = path.name; mime = "image/jpeg"
    try:
        from PIL import Image
        import io
        im = Image.open(path); im.thumbnail((cap, cap))
        buf = io.BytesIO(); im.convert("RGB").save(buf, "JPEG", quality=95); data = buf.getvalue(); name = path.stem + ".jpg"
    except Exception:
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    boundary = uuid.uuid4().hex
    body = b""
    body += f"--{boundary}\r\n".encode()
    body += (f'Content-Disposition: form-data; name="image"; '
             f'filename="{unique_prefix}{name}"\r\n').encode()
    body += f"Content-Type: {mime}\r\n\r\n".encode()
    body += data + b"\r\n"
    body += f"--{boundary}\r\n".encode()
    body += b'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n'
    body += f"--{boundary}--\r\n".encode()
    req = urllib.request.Request(base + "/upload/image", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read().decode())["name"]

def substitute(obj, values):
    """Replace {{TOKEN}} placeholders; whole-string tokens keep their type."""
    if isinstance(obj, dict):
        return {k: substitute(v, values) for k, v in obj.items()}
    if isinstance(obj, list):
        return [substitute(v, values) for v in obj]
    if isinstance(obj, str):
        if obj.startswith("{{") and obj.endswith("}}") and obj[2:-2] in values:
            return values[obj[2:-2]]
        for k, v in values.items():
            obj = obj.replace("{{" + k + "}}", str(v))
        return obj
    return obj


def patch_by_class(wf, values):
    """Patch real exported workflows (no placeholders) by node class."""
    if not isinstance(wf, dict):
        return wf
    prompt_done = image_done = False
    for nid, node in wf.items():
        if not isinstance(node, dict):
            continue
        ct, inp = node.get("class_type"), node.get("inputs", {})
        if ct == "LoadImage" and "INPUT_IMAGE" in values and not image_done:
            inp["image"] = values["INPUT_IMAGE"]; image_done = True
        elif ct == "CLIPTextEncode" and "PROMPT" in values and not prompt_done and inp.get("text"):
            inp["text"] = values["PROMPT"]; prompt_done = True
        elif ct == "KSampler":
            if "SEED" in values: inp["seed"] = values["SEED"]
            if "STEPS" in values: inp["steps"] = values["STEPS"]
        elif ct == "SaveImage" and "OUTPUT_PREFIX" in values:
            inp["filename_prefix"] = values["OUTPUT_PREFIX"]
    return wf


import math
# ---------------------------------------------------------------------------
# Managed workflows: the six templates below are plain API-format JSON with
# literal values (they open and run unchanged in ComfyUI). The watcher patches
# them by node id and applies the job switches. Node-id conventions:
#   inpaint: 1 ckpt, 4 VAE (claude sd15), 2/3 pos/neg, 10 LoadImage,
#            12/13 Florence, 20/21 crop/stitch, 11 main encoder, 22 noise mask,
#            5 main KSampler, 6 decode, 50-55 hires refine (70/71 model upscale),
#            7/33 face/hand detector, 8 SAM, 30/31 face passes, 32 hand pass,
#            60/62 Fooocus inpaint, 9 Save. Watcher-added: 15 work-size scale,
#            23 EmptyLatentImage, 24 img2img encode, 40-43 ControlNet,
#            80-84 soft composite, 99 mask (SolidMask / drawn LoadImageMask).
#   flux:    190/191 images, 192:* Kontext graph, 192:198 LoRA,
#            1/2/3/7/8/30 Juggernaut face pass + 70-72 upscale (claude), 136 Save.
# ---------------------------------------------------------------------------
FAMILY = {
    "sd15-florence-inpaint": "sd15", "claude-sd15-florence-inpaint": "sd15",
    "juggernaut-florence-inpaint": "sdxl", "claude-juggernaut-florence-inpaint": "sdxl",
    "flux-kontext-q6": "flux", "claude-flux-kontext-q6": "flux",
}
FLORENCE_SCENARIOS = {s for s, f in FAMILY.items() if f != "flux"}

# GPU profiles. Model-native limits (SD1.5 ~0.4 MP, SDXL ~1 MP) are the same on
# both cards; the profile only trades VRAM/time (SDXL size, hires factor, steps,
# detailer passes, VAE tile size, ControlNet preprocessor resolution).
GPU_PROFILES = {
    "5060": {"label": "RTX 5060 8GB", "sd15_mp": 0.39, "sdxl_mp": 0.80,
             "sd15_crop": 512, "sdxl_crop": 896,
             "hires": {"sd15": 1.5, "sdxl": 1.25, "flux": 1.5},
             "steps": {"sd15": 25, "sdxl": 25, "flux": 20},
             "detail_passes": 1, "tile": 512, "cn_res": 512,
             "cap_crop": 2048, "cap_nocrop": 1536, "cap_other": 1280},
    "5080": {"label": "RTX 5080 16GB", "sd15_mp": 0.39, "sdxl_mp": 1.05,
             "sd15_crop": 512, "sdxl_crop": 1024,
             "hires": {"sd15": 2.0, "sdxl": 1.5, "flux": 2.0},
             "steps": {"sd15": 30, "sdxl": 32, "flux": 28},
             "detail_passes": 2, "tile": 1024, "cn_res": 1024,
             "cap_crop": 2048, "cap_nocrop": 2048, "cap_other": 1280},
}
DEFAULT_GPU = os.environ.get("MUSE_GPU", "5060")

DEFAULT_NEGATIVE = {
    "sd15": ("(worst quality, low quality:1.4), deformed, disfigured, bad anatomy, bad proportions, "
             "extra limbs, extra fingers, mutated hands, poorly drawn face, cloned face, duplicate, "
             "extra people, blurry, watermark, text"),
    "sdxl": ("deformed, bad anatomy, bad proportions, extra limbs, extra people, duplicate, "
             "blurry, watermark, text, cartoon, illustration, cgi"),
}
DEFAULT_FACE_PROMPT = ("close-up photo of a human face, natural skin texture, detailed eyes, "
                       "sharp focus, realistic")
DEFAULT_HAND_PROMPT = "realistic human hands, five fingers, natural pose, detailed skin"
DEFAULT_MASK_PROMPT = "the main subject"
# Main-pass denoise when inpainting (full_mask without strength is always 1.0)
DEFAULT_DENOISE = {"sd15-florence-inpaint": 1.0, "claude-sd15-florence-inpaint": 1.0,
                   "juggernaut-florence-inpaint": 0.65,          # standard checkpoint
                   "claude-juggernaut-florence-inpaint": 1.0}    # Fooocus inpaint patch

def resolve_profile(job):
    gpu = str(job.get("gpu") or DEFAULT_GPU)
    if gpu not in GPU_PROFILES:
        raise ValueError(f"gpu must be one of {sorted(GPU_PROFILES)}, not {gpu!r}")
    return gpu, GPU_PROFILES[gpu]

def resolve_crop(job):
    """full_mask always samples the whole frame (crop of the whole frame only
    resizes). Otherwise explicit job field wins; default on for SDXL (detail
    in small masks), off for SD1.5 (whole-frame sampling at native size, then
    hires + soft composite back into the original)."""
    if job.get("full_mask"):
        return False
    if job.get("crop") is not None:
        return bool(job["crop"])
    return FAMILY.get(job.get("scenario")) == "sdxl"

def resolve_cap(job, crop, prof=None):
    """Upload long-edge cap = final output size for inpaint (sampling size is
    set separately by the work-size scale / crop target)."""
    prof = prof or resolve_profile(job)[1]
    if job.get("scenario") not in FLORENCE_SCENARIOS:
        return prof["cap_other"]
    return prof["cap_crop"] if crop else prof["cap_nocrop"]

def resolve_detail_passes(job, prof=None):
    if job.get("detail_passes") is not None:
        p = int(job["detail_passes"])
        if p not in (0, 1, 2):
            raise ValueError(f"detail_passes must be 0|1|2, not {p}")
        return p
    return (prof or resolve_profile(job)[1])["detail_passes"]

def resolve_steps(job, prof=None):
    if job.get("steps") is not None:
        return int(job["steps"])
    fam = FAMILY.get(job.get("scenario"), "sdxl")
    return (prof or resolve_profile(job)[1])["steps"][fam]

def resolve_hires(job, prof=None):
    """Hires refine factor (inpaint) / final upscale factor (claude flux).
    <= 1.0 disables the stage."""
    if job.get("hires") is not None:
        return float(job["hires"])
    fam = FAMILY.get(job.get("scenario"), "sdxl")
    return (prof or resolve_profile(job)[1])["hires"][fam]

def capped_size(w, h, cap):
    if max(w, h) <= cap:
        return w, h
    s = cap / max(w, h)
    return max(1, int(w * s)), max(1, int(h * s))

def bucket(w, h, megapixels, mult=8):
    """Same aspect as (w, h), area ~megapixels, sides multiple of `mult`."""
    aspect = w / h
    bw = math.sqrt(megapixels * 1e6 * aspect)
    rnd = lambda v: max(mult * 32, int(round(v / mult)) * mult)
    return rnd(bw), rnd(bw / aspect)

def _image_size(path):
    """(width, height) via PIL if present, else PNG/JPEG header parse."""
    try:
        from PIL import Image
        with Image.open(path) as im:
            return im.size
    except Exception:
        pass
    data = Path(path).read_bytes()
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return struct.unpack(">II", data[16:24])
    if data[:2] == b"\xff\xd8":  # JPEG: scan for SOF0/SOF2
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1; continue
            marker = data[i + 1]
            if marker in (0xC0, 0xC2):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return w, h
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2; continue
            i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    raise ValueError(f"cannot read image size: {path}")

def _node(cls, title, **inputs):
    return {"class_type": cls, "inputs": inputs, "_meta": {"title": title}}

def _is_ref(v):
    return isinstance(v, list) and len(v) == 2 and isinstance(v[1], int)

def remap_refs(wf, remap):
    """Rewire every input that points at (node, slot) in remap. Chains are
    resolved, so remapping A->B and B->C sends A's consumers to C."""
    def final(ref):
        seen = set()
        while (str(ref[0]), ref[1]) in remap and (str(ref[0]), ref[1]) not in seen:
            seen.add((str(ref[0]), ref[1])); ref = remap[(str(ref[0]), ref[1])]
        return list(ref)
    for node in wf.values():
        if isinstance(node, dict):
            for k, v in node.get("inputs", {}).items():
                if _is_ref(v) and (str(v[0]), v[1]) in remap:
                    node["inputs"][k] = final(v)

def bypass_image(wf, nid, key="image"):
    """Remove node nid, sending its consumers to whatever fed its `key` input."""
    if nid in wf:
        remap_refs(wf, {(nid, 0): wf[nid]["inputs"][key]})
        wf.pop(nid)

def prune(wf):
    """Drop nodes that no SaveImage depends on (e.g. Florence when a mask is
    supplied, detectors when detailers are off, hires loaders when hires off)."""
    keep, stack = set(), [k for k, n in wf.items() if isinstance(n, dict) and n.get("class_type") == "SaveImage"]
    while stack:
        nid = stack.pop()
        if nid in keep or nid not in wf:
            continue
        keep.add(nid)
        stack += [str(v[0]) for v in wf[nid].get("inputs", {}).values() if _is_ref(v)]
    for nid in [k for k in wf if k not in keep]:
        wf.pop(nid)
    return wf

def _set(wf, nid, **kv):
    if nid in wf:
        wf[nid]["inputs"].update(kv)

def vae_ref(wf):
    return ["4", 0] if "4" in wf else ["1", 2]

def main_pixels(wf):
    """Pixels the main sampler works on (crop, or work-size full frame)."""
    for nid in ("11", "24"):
        if nid in wf and "pixels" in wf[nid]["inputs"]:
            return wf[nid]["inputs"]["pixels"]
    return ["15", 0] if "15" in wf else ["10", 0]

CONTROLNET_MODELS = {
    ("sd15", "depth"): "control_v11f1p_sd15_depth.pth",
    ("sd15", "canny"): "control_v11p_sd15_canny.pth",
    ("sd15", "openpose"): "control_v11p_sd15_openpose.pth",
    ("sdxl", "depth"): "controlnet-depth-sdxl.safetensors",
    ("sdxl", "canny"): "controlnet-canny-sdxl.safetensors",
    ("sdxl", "openpose"): "controlnet-openpose-sdxl.safetensors",
}
# claude-juggernaut: one ControlNet Union ProMax model, mode picked per job
CONTROLNET_UNION = "controlnet-union-sdxl-1.0-promax.safetensors"
UNION_TYPES = {"depth": "depth", "openpose": "openpose", "canny": "canny/lineart/anime_lineart/mlsd"}

def apply_controlnet(wf, mode, scenario, strength=0.6, resolution=1024, end_percent=0.7):
    """Inject ControlNet (nodes 40-43) into the main KSampler (5) conditioning
    only; the preprocessor reads the pixels the main pass samples. Hires and
    detailer passes keep plain conditioning."""
    if not mode or mode == "off":
        return wf
    if mode not in UNION_TYPES:
        raise ValueError(f"controlnet must be depth|canny|openpose|off, not {mode!r}")
    if scenario not in FLORENCE_SCENARIOS:
        raise ValueError(f"controlnet only for {sorted(FLORENCE_SCENARIOS)}, not {scenario!r}")
    fam = FAMILY[scenario]
    ks = wf["5"]["inputs"]
    image = main_pixels(wf)
    if mode == "depth":
        pre = _node("DepthAnythingV2Preprocessor", "ControlNet preprocessor (depth)", image=image,
                    ckpt_name="depth_anything_v2_vitl.pth", resolution=resolution)
    elif mode == "openpose":
        pre = _node("DWPreprocessor", "ControlNet preprocessor (pose)", image=image,
                    detect_hand="enable", detect_body="enable", detect_face="enable",
                    resolution=resolution, bbox_detector="yolox_l.onnx",
                    pose_estimator="dw-ll_ucoco_384_bs5.torchscript.pt",
                    scale_stick_for_xinsr_cn="enable" if scenario.startswith("claude-juggernaut") else "disable")
    else:
        pre = _node("CannyEdgePreprocessor", "ControlNet preprocessor (canny)", image=image,
                    low_threshold=100, high_threshold=200, resolution=resolution)
    control = ["40", 0]
    if scenario == "claude-juggernaut-florence-inpaint":
        wf["40"] = _node("ControlNetLoader", "ControlNet Union ProMax", control_net_name=CONTROLNET_UNION)
        wf["43"] = _node("SetUnionControlNetType", "Union mode", control_net=["40", 0], type=UNION_TYPES[mode])
        control = ["43", 0]
    else:
        wf["40"] = _node("ControlNetLoader", f"ControlNet ({mode})",
                         control_net_name=CONTROLNET_MODELS[(fam, mode)])
    wf["41"] = pre
    wf["42"] = _node("ControlNetApplyAdvanced", "Apply ControlNet (main pass)",
                     positive=ks["positive"], negative=ks["negative"], control_net=control,
                     image=["41", 0], vae=vae_ref(wf), strength=float(strength),
                     start_percent=0.0, end_percent=float(end_percent))
    ks["positive"], ks["negative"] = ["42", 0], ["42", 1]
    return wf

def apply_detail_passes(wf, passes, hand=True):
    """Face passes are 30 -> 31 (-> hand pass 32) -> Save. Keep the first
    `passes` face passes; detectors/SAM fall away in prune()."""
    passes = int(passes)
    if passes not in (0, 1, 2):
        raise ValueError(f"detail_passes must be 0|1|2, not {passes}")
    for nid in [n for n in ("30", "31") if n in wf][passes:][::-1]:
        bypass_image(wf, nid)
    if not hand:
        bypass_image(wf, "32")
    return wf

def build_workflow(job, template, names, input_size):
    """Return (workflow, summary) ready for POST /prompt. names: uploaded
    ComfyUI filenames {'input', 'input2'?, 'mask'?}; input_size: original
    (w, h) of the input photo."""
    scen = job["scenario"]
    fam = FAMILY.get(scen)
    wf = json.loads(json.dumps(template))
    wf.pop("_comment", None)
    full = bool(job.get("full_mask"))
    if full and scen not in FLORENCE_SCENARIOS:
        raise ValueError(f"full_mask only for {sorted(FLORENCE_SCENARIOS)}, not {scen!r}")
    if full and job.get("input2"):
        raise ValueError("full_mask cannot combine with input2")
    if fam is None:
        return build_legacy(job, wf, names), {"scenario": scen, "managed": False}
    gpu, prof = resolve_profile(job)
    crop = resolve_crop(job)
    steps, hires = resolve_steps(job, prof), resolve_hires(job, prof)
    passes = resolve_detail_passes(job, prof)
    seed = int(job.get("seed", 42))
    prompt = job.get("prompt", "")
    face = job.get("face_prompt", DEFAULT_FACE_PROMPT)
    hand = job.get("hand_prompt", DEFAULT_HAND_PROMPT)
    summary = {"scenario": scen, "managed": True, "gpu": gpu, "steps": steps,
               "hires": hires, "detail_passes": passes}

    for nid in ("30", "31"):
        _set(wf, nid, seed=seed, wildcard=face)
    _set(wf, "32", seed=seed, wildcard=hand)

    if fam == "flux":
        neg = job.get("negative_prompt") or DEFAULT_NEGATIVE["sdxl"]   # face pass only
        _set(wf, "190", image=names["input"])
        _set(wf, "191", image=names.get("input2") or names["input"])
        _set(wf, "192:6", text=prompt)
        _set(wf, "192:31", seed=seed, steps=steps)
        _set(wf, "136", filename_prefix=job["id"])
        _set(wf, "2", text=face); _set(wf, "3", text=neg)
        if not names.get("input2"):
            bypass_image(wf, "192:146", key="image1")
        lora = float(job.get("lora_strength") or 0.0)
        if lora == 0.0:
            bypass_image(wf, "192:198", key="model")
        else:
            _set(wf, "192:198", strength_model=lora)
        if "72" in wf:
            if hires <= 1.0:
                remap_refs(wf, {("72", 0): wf["71"]["inputs"]["image"]})
            else:
                _set(wf, "72", scale_by=round(hires / 4.0, 4))
        apply_detail_passes(wf, passes)
        summary.update(lora_strength=lora, input2=bool(names.get("input2")))
        return prune(wf), summary

    # ---- Florence inpaint families (sd15 / sdxl) ----
    neg = job.get("negative_prompt") or DEFAULT_NEGATIVE[fam]
    cap = resolve_cap(job, crop, prof)
    out_w, out_h = capped_size(*input_size, cap)
    work_w, work_h = bucket(out_w, out_h, prof[f"{fam}_mp"])
    target = prof[f"{fam}_crop"]
    _set(wf, "10", image=names["input"])
    _set(wf, "2", text=prompt); _set(wf, "3", text=neg)
    _set(wf, "13", text_input=job.get("mask_prompt") or DEFAULT_MASK_PROMPT)
    _set(wf, "9", filename_prefix=job["id"])
    _set(wf, "5", seed=seed, steps=steps)
    _set(wf, "52", seed=seed)
    _set(wf, "20", output_target_width=target, output_target_height=target,
         preresize_min_width=target, preresize_min_height=target)
    for node in wf.values():
        if node.get("class_type") in ("VAEEncodeTiled", "VAEDecodeTiled"):
            node["inputs"]["tile_size"] = prof["tile"]

    # mask source: drawn mask replaces Florence
    if names.get("mask") and not full:
        wf["99"] = _node("LoadImageMask", "Drawn mask (white = edit)", image=names["mask"], channel="red")
        remap_refs(wf, {("13", 1): ["99", 0]})

    if not crop:
        wf["15"] = _node("ImageScale", "Work size (model-native area, same aspect)", image=["10", 0],
                         upscale_method="lanczos", width=work_w, height=work_h, crop="disabled")
        mask_ref = wf["20"]["inputs"]["mask"]
        final_ref = wf["21"]["inputs"]["inpainted_image"]
        remap = {("20", 1): ["15", 0], ("20", 2): mask_ref}
        if full:
            remap[("21", 0)] = final_ref
        else:
            # paste the generated area back into the full-resolution original
            wf["80"] = _node("GrowMask", "Composite mask: grow", mask=mask_ref, expand=8, tapered_corners=True)
            wf["81"] = _node("MaskToImage", "Composite mask: to image", mask=["80", 0])
            wf["82"] = _node("ImageBlur", "Composite mask: feather", image=["81", 0], blur_radius=15, sigma=5.0)
            wf["83"] = _node("ImageToMask", "Composite mask: to mask", image=["82", 0], channel="red")
            wf["84"] = _node("ImageCompositeMasked", "Composite into original", destination=["10", 0],
                             source=final_ref, x=0, y=0, resize_source=True, mask=["83", 0])
            remap[("21", 0)] = ["84", 0]
        remap_refs(wf, remap)
        wf.pop("20"); wf.pop("21")

    strength = job.get("strength")
    if full:
        # whole frame is the canvas: text-to-image at the photo's aspect ratio,
        # or image-to-image at `strength` (same meaning for SD1.5 and SDXL)
        wf["99"] = _node("SolidMask", "Full mask", value=1.0, width=work_w, height=work_h)
        remap_refs(wf, {("13", 1): ["99", 0]})
        if fam == "sdxl":
            ks = wf["5"]["inputs"]
            ks.update(model=["1", 0], positive=["2", 0], negative=["3", 0])   # no inpaint patch
            if strength is None:
                wf["23"] = _node("EmptyLatentImage", "Empty latent (text-to-image)",
                                 width=work_w, height=work_h, batch_size=1)
                ks["latent_image"] = ["23", 0]
            else:
                wf["24"] = _node("VAEEncodeTiled", "Encode (image-to-image)", pixels=["15", 0],
                                 vae=vae_ref(wf), tile_size=prof["tile"], overlap=64,
                                 temporal_size=64, temporal_overlap=8)
                ks["latent_image"] = ["24", 0]
            for nid in ("11", "22", "60", "62"):
                wf.pop(nid, None)
        denoise = 1.0 if strength is None else float(strength)
    else:
        denoise = DEFAULT_DENOISE[scen] if strength is None else float(strength)
    _set(wf, "5", denoise=denoise)

    if hires <= 1.0:
        remap_refs(wf, {("53", 0): ["6", 0]})
    else:
        _set(wf, "50", scale_by=round(hires / (4.0 if "71" in wf else 1.0), 4))

    cn = job.get("controlnet", "off") or "off"
    if cn != "off":
        default_strength = 0.5 if (full and fam == "sdxl" and gpu == "5060") else 0.6
        apply_controlnet(wf, cn, scen, job.get("controlnet_strength") or default_strength,
                         resolution=prof["cn_res"])
    apply_detail_passes(wf, passes, hand=bool(job.get("hand_pass", True)))
    summary.update(crop=crop, full_mask=full, denoise=denoise, controlnet=cn, cap=cap,
                   work=f"{work_w}x{work_h}" if not crop else f"crop {target}x{target}",
                   mask="drawn" if names.get("mask") and not full else ("full" if full else "florence"))
    return prune(wf), summary

def build_legacy(job, workflow, names):
    """Unmanaged workflows (placeholders + patch by class), unchanged behaviour."""
    values = {
        "INPUT_IMAGE": names["input"],
        "MASK_IMAGE": names.get("mask", names["input"]),
        "INPUT_IMAGE_2": names.get("input2", names["input"]),
        "PROMPT": job.get("prompt", ""),
        "MASK_PROMPT": job.get("mask_prompt", DEFAULT_MASK_PROMPT),
        "NEGATIVE_PROMPT": job.get("negative_prompt", "blurry, distorted, watermark"),
        "SEED": int(job.get("seed", 42)),
        "STRENGTH": float(job.get("strength") if job.get("strength") is not None else 0.85),
        "STEPS": int(job.get("steps") or 20),
        "OUTPUT_PREFIX": job["id"],
    }
    workflow = patch_by_class(substitute(workflow, values), values)
    if names.get("input2") and not any(isinstance(n, dict) and n.get("class_type") == "ImageStitch" for n in workflow.values()):
        workflow["98"] = {"class_type": "LoadImage", "inputs": {"image": names["input2"]}}
        workflow["97"] = {"class_type": "ImageStitch", "inputs": {"image1": None, "image2": ["98", 0], "direction": "right", "match_image_size": True, "spacing_width": 0, "spacing_color": "white"}}
        for node in workflow.values():
            if isinstance(node, dict) and node.get("class_type") in ("FluxKontextImageScale", "VAEEncodeForInpaint", "Florence2Run"):
                key = "pixels" if node["class_type"] != "Florence2Run" else "image"
                if workflow["97"]["inputs"]["image1"] is None:
                    workflow["97"]["inputs"]["image1"] = node["inputs"][key]
                node["inputs"][key] = ["97", 0]
    if names.get("mask"):
        workflow["99"] = {"class_type": "LoadImageMask", "inputs": {"image": names["mask"], "channel": "red"}}
        for node in workflow.values():
            if isinstance(node, dict) and node.get("class_type") in ("VAEEncodeForInpaint", "SetLatentNoiseMask"):
                node["inputs"]["mask"] = ["99", 0]
    if not names.get("input2"):
        for nid, node in list(workflow.items()):
            if isinstance(node, dict) and node.get("class_type") == "ImageStitch":
                remap_refs(workflow, {(nid, 0): node["inputs"]["image1"]})
                del workflow[nid]
            elif isinstance(node, dict) and nid == "191":
                del workflow[nid]
    return workflow

def run_comfy_job(base, job, inbox: Path, outbox: Path, timeout_s=1800):
    wf_file = WORKFLOWS[job["scenario"]]
    template = json.loads((ROOT / "workflows" / wf_file).read_text())
    crop = resolve_crop(job)
    cap = resolve_cap(job, crop)
    src = inbox / job["input"]
    names = {"input": upload_image(base, src, unique_prefix=job["id"] + "-" + uuid.uuid4().hex[:8] + "-", cap=cap)}
    if job.get("input2"):
        p2 = Path(job["input2"]); p2 = p2 if p2.is_absolute() else inbox / p2
        names["input2"] = upload_image(base, p2, unique_prefix=job["id"] + "-2-", cap=cap)
    if job.get("mask"):
        pm = Path(job["mask"]); pm = pm if pm.is_absolute() else inbox / pm
        names["mask"] = upload_image(base, pm, unique_prefix=job["id"] + "-mask-", cap=cap)
    workflow, summary = build_workflow(job, template, names, _image_size(src))
    log(f"build {job['id']}: " + " ".join(f"{k}={v}" for k, v in summary.items()))
    resp = http_json(base + "/prompt",
                     {"prompt": workflow, "client_id": "rt-bridge"})
    prompt_id = resp["prompt_id"]
    log(f"queued {job['id']} [{job['scenario']} -> workflows/{wf_file}] seed={job.get('seed', 42)} as {prompt_id}")
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        hist = http_json(f"{base}/history/{prompt_id}", timeout=30)
        entry = hist.get(prompt_id)
        if entry:
            status = entry.get("status", {})
            if status.get("status_str") == "error":
                msgs = [m[1] for m in status.get("messages", []) if m and m[0] == "execution_error"]
                detail = "; ".join(f"{m.get('node_type')} {m.get('exception_type')}: {m.get('exception_message')}" for m in msgs)
                raise RuntimeError(f"ComfyUI error: {detail or json.dumps(status)[-800:]}")
            outputs = entry.get("outputs", {})
            for node_out in outputs.values():
                for img in node_out.get("images", []):
                    q = (f"filename={urllib.request.quote(img['filename'])}"
                         f"&subfolder={urllib.request.quote(img.get('subfolder',''))}"
                         f"&type={img.get('type','output')}")
                    with urllib.request.urlopen(f"{base}/view?{q}", timeout=120) as r:
                        data = r.read()
                    out_name = job.get("output") or f"{job['id']}_result.png"
                    (outbox / out_name).write_bytes(data)
                    return out_name
        time.sleep(2)
    raise TimeoutError(f"job {job['id']} exceeded {timeout_s}s")
def run_lama_job(job, inbox: Path, outbox: Path):
    """LaMa removal via IOPaint CLI (separate install; see README)."""
    if not job.get("mask"):
        raise ValueError("lama-removal requires a mask")
    exe = shutil.which("iopaint")
    if not exe:
        raise RuntimeError("iopaint not on PATH; install per README or use juggernaut-florence-inpaint")
    tmp = outbox / f".lama-{job['id']}"
    tmp.mkdir(exist_ok=True)
    cmd = [exe, "run", "--model=lama", "--device=cuda",
           f"--image={inbox / job['input']}", f"--mask={inbox / job['mask']}",
           f"--output={tmp}"]
    log(" ".join(cmd))
    subprocess.run(cmd, check=True, timeout=1800)
    results = [p for p in tmp.iterdir() if p.is_file()]
    if not results:
        raise RuntimeError("iopaint produced no output")
    out_name = job.get("output") or f"{job['id']}_result.png"
    shutil.move(str(results[0]), str(outbox / out_name))
    shutil.rmtree(tmp, ignore_errors=True)
    return out_name

def process_job(job_path: Path, inbox: Path, outbox: Path, base: str):
    job = json.loads(job_path.read_text())
    for field in ("id", "scenario", "input"):
        if field not in job:
            raise ValueError(f"job missing '{field}'")
    if job["scenario"] not in WORKFLOWS:
        raise ValueError(f"unknown scenario {job['scenario']!r}; "
                         f"expected one of {sorted(WORKFLOWS)}")
    if not (inbox / job["input"]).exists():
        raise FileNotFoundError(f"input not found: {job['input']}")
    started = time.time()
    if job["scenario"] == "lama-removal":
        out_name = run_lama_job(job, inbox, outbox)
    else:
        out_name = run_comfy_job(base, job, inbox, outbox)
    status = {"id": job["id"], "scenario": job["scenario"], "ok": True,
              "output": out_name, "seed": job.get("seed", 42),
              "prompt": job.get("prompt", ""), "finished_at": _now(),
              "seconds": round(time.time() - started, 1)}
    write_json_atomic(outbox / f"{job['id']}.status.json", status)
    return status

def scan_once(inbox: Path, outbox: Path, base: str, max_attempts=1):
    inbox.mkdir(parents=True, exist_ok=True)
    outbox.mkdir(parents=True, exist_ok=True)
    done, failed = inbox / "done", inbox / "failed"
    done.mkdir(exist_ok=True); failed.mkdir(exist_ok=True)
    # recover stale claims from a crashed watcher
    for stale in inbox.glob("*.json.processing"):
        if time.time() - stale.stat().st_mtime > 600:  # only crashed-watcher claims
            stale.rename(inbox / stale.name.removesuffix(".processing"))
    heartbeat(outbox, base)
    results = []
    for job_path in sorted(inbox.glob("*.json")):
        claimed = job_path.with_suffix(".json.processing")
        try: job_path.rename(claimed)  # atomic claim; sync tools see it taken
        except OSError: continue
        jid = claimed.name.removesuffix(".json.processing")
        try: jid = json.loads(claimed.read_text()).get("id", jid)
        except Exception: pass
        heartbeat(outbox, base, state="running", current=jid)
        last_err = None
        for attempt in range(1, max_attempts + 1):
            try:
                status = process_job(claimed, inbox, outbox, base)
                status["attempts"] = attempt
                write_json_atomic(outbox / f"{jid}.status.json", status)
                log(f"OK {status['id']} -> {status['output']} ({status['seconds']}s, attempt {attempt})")
                shutil.move(str(claimed), str(done / job_path.name))
                results.append(status); last_err = None; break
            except Exception as e:
                last_err = e
                log(f"attempt {attempt}/{max_attempts} failed {job_path.name}: {e}")
                if isinstance(e, (ValueError, FileNotFoundError, KeyError)) or "ComfyUI error" in str(e) or "HTTP 400" in str(e): break  # deterministic: retry cannot help
                if attempt < max_attempts: time.sleep(5)
        if last_err is not None:
            write_json_atomic(outbox / f"{jid}.status.json",
                {"id": jid, "ok": False, "error": str(last_err),
                 "attempts": attempt, "finished_at": _now()})
            shutil.move(str(claimed), str(failed / job_path.name))
            results.append({"id": jid, "ok": False, "error": str(last_err)})
        heartbeat(outbox, base)
    return results


# Output slot counts and required inputs of every node class the managed
# workflows use (selftest structural check; signatures as of ComfyUI 0.3.x /
# Impact Pack / Inpaint-CropAndStitch v2 / Florence2 / comfyui-inpaint-nodes).
NODE_OUTPUTS = {
    "CheckpointLoaderSimple": 3, "CLIPTextEncode": 1, "LoadImage": 2, "LoadImageMask": 1,
    "DownloadAndLoadFlorence2Model": 1, "Florence2Run": 4, "InpaintCropImproved": 3,
    "InpaintStitchImproved": 1, "InpaintModelConditioning": 3, "KSampler": 1,
    "VAEDecodeTiled": 1, "VAEEncodeTiled": 1, "SetLatentNoiseMask": 1, "ImageScaleBy": 1,
    "ImageScale": 1, "UpscaleModelLoader": 1, "ImageUpscaleWithModel": 1,
    "UltralyticsDetectorProvider": 2, "SAMLoader": 1, "FaceDetailer": 6, "SaveImage": 0,
    "VAELoader": 1, "INPAINT_LoadFooocusInpaint": 1, "INPAINT_VAEEncodeInpaintConditioning": 4,
    "INPAINT_ApplyFooocusInpaint": 1, "EmptyLatentImage": 1, "SolidMask": 1, "GrowMask": 1,
    "MaskToImage": 1, "ImageBlur": 1, "ImageToMask": 1, "ImageCompositeMasked": 1,
    "ControlNetLoader": 1, "SetUnionControlNetType": 1, "ControlNetApplyAdvanced": 2,
    "DepthAnythingV2Preprocessor": 1, "CannyEdgePreprocessor": 1, "DWPreprocessor": 2,
    "ImageStitch": 1, "FluxKontextImageScale": 1, "VAEEncode": 1, "VAEDecode": 1,
    "UnetLoaderGGUF": 1, "DualCLIPLoaderGGUF": 1, "LoraLoaderModelOnly": 1,
    "ReferenceLatent": 1, "FluxGuidance": 1, "ConditioningZeroOut": 1,
}
NODE_REQUIRED = {
    "ImageScale": {"image", "upscale_method", "width", "height", "crop"},
    "ImageScaleBy": {"image", "upscale_method", "scale_by"},
    "SolidMask": {"value", "width", "height"},
    "EmptyLatentImage": {"width", "height", "batch_size"},
    "GrowMask": {"mask", "expand", "tapered_corners"},
    "MaskToImage": {"mask"}, "ImageToMask": {"image", "channel"},
    "ImageBlur": {"image", "blur_radius", "sigma"},
    "ImageCompositeMasked": {"destination", "source", "x", "y", "resize_source"},
    "InpaintModelConditioning": {"positive", "negative", "vae", "pixels", "mask", "noise_mask"},
    "VAEEncodeTiled": {"pixels", "vae", "tile_size", "overlap"},
    "VAEDecodeTiled": {"samples", "vae", "tile_size", "overlap"},
    "SetLatentNoiseMask": {"samples", "mask"},
    "KSampler": {"model", "seed", "steps", "cfg", "sampler_name", "scheduler", "positive",
                 "negative", "latent_image", "denoise"},
    "ControlNetApplyAdvanced": {"positive", "negative", "control_net", "image", "strength",
                                "start_percent", "end_percent"},
    "SetUnionControlNetType": {"control_net", "type"},
    "LoadImageMask": {"image", "channel"}, "UpscaleModelLoader": {"model_name"},
    "ImageUpscaleWithModel": {"upscale_model", "image"},
    "INPAINT_LoadFooocusInpaint": {"head", "patch"},
    "INPAINT_VAEEncodeInpaintConditioning": {"positive", "negative", "vae", "pixels", "mask"},
    "INPAINT_ApplyFooocusInpaint": {"model", "patch", "latent"},
    "LoraLoaderModelOnly": {"model", "lora_name", "strength_model"},
    "FaceDetailer": {"image", "model", "clip", "vae", "positive", "negative", "bbox_detector",
                     "guide_size", "max_size", "seed", "steps", "cfg", "sampler_name",
                     "scheduler", "denoise", "wildcard"},
}

def check_graph(wf, ctx):
    """Every reference resolves to an existing node and a valid output slot,
    required inputs are present, no placeholders left, nothing orphaned."""
    assert any(n["class_type"] == "SaveImage" for n in wf.values()), ctx
    for nid, node in wf.items():
        ct = node["class_type"]
        assert ct in NODE_OUTPUTS, (ctx, nid, ct)
        missing = NODE_REQUIRED.get(ct, set()) - set(node["inputs"])
        assert not missing, (ctx, nid, ct, missing)
        for k, v in node["inputs"].items():
            if _is_ref(v):
                src = wf.get(str(v[0]))
                assert src is not None, (ctx, nid, k, v)
                assert 0 <= v[1] < NODE_OUTPUTS[src["class_type"]], (ctx, nid, k, v)
            assert not (isinstance(v, str) and "{{" in v), (ctx, nid, k, v)
    assert len(prune(json.loads(json.dumps(wf)))) == len(wf), (ctx, "orphan nodes")

def selftest_graphs():
    import itertools
    names = {"input": "in.jpg"}
    size = (3000, 2000)
    count = 0
    for scen in sorted(FLORENCE_SCENARIOS):
        tpl = json.loads((ROOT / "workflows" / WORKFLOWS[scen]).read_text())
        check_graph(tpl, scen)                                # opens/runs as-is
        fam = FAMILY[scen]
        for gpu, crop, full, strength, cn, passes, hires, drawn in itertools.product(
                GPU_PROFILES, (True, False), (False, True), (None, 0.55),
                ("off", "depth", "canny", "openpose"), (0, 1, 2), (None, 1.0), (False, True)):
            job = {"id": "t", "scenario": scen, "gpu": gpu, "crop": crop, "full_mask": full,
                   "strength": strength, "controlnet": cn, "detail_passes": passes,
                   "hires": hires, "seed": 7, "prompt": "p"}
            nm = dict(names, mask="m.jpg") if drawn else names
            ctx = (scen, gpu, crop, full, strength, cn, passes, hires, drawn)
            wf, info = build_workflow(job, tpl, nm, size)
            check_graph(wf, ctx); count += 1
            types = [n["class_type"] for n in wf.values()]
            prof = GPU_PROFILES[gpu]
            eff_crop = crop and not full
            # mask source
            assert ("Florence2Run" in types) == (not full and not drawn), ctx
            if full:   # SD1.5 inpaint model always needs the mask; SDXL only for hires
                assert wf.get("99", {"class_type": "SolidMask"})["class_type"] == "SolidMask", ctx
                assert "99" in wf or fam == "sdxl", ctx
            elif drawn:
                assert wf["99"]["class_type"] == "LoadImageMask", ctx
            # crop / work size / composite
            assert ("InpaintCropImproved" in types) == eff_crop, ctx
            assert ("ImageCompositeMasked" in types) == (not eff_crop and not full), ctx
            if eff_crop:
                assert wf["20"]["inputs"]["output_target_width"] == prof[f"{fam}_crop"], ctx
            else:
                size_node = wf["15"] if "15" in wf else wf["23"]   # SDXL txt2img: empty latent only
                w, h = size_node["inputs"]["width"], size_node["inputs"]["height"]
                assert w % 8 == 0 and h % 8 == 0 and abs(w * h / 1e6 - prof[f"{fam}_mp"]) < 0.06, (ctx, w, h)
                assert abs((w / h) - 1.5) < 0.03, (ctx, w, h)    # 3000x2000 aspect kept
            # main pass
            ks = wf["5"]["inputs"]
            want = (1.0 if strength is None else strength) if full else \
                   (DEFAULT_DENOISE[scen] if strength is None else strength)
            assert ks["denoise"] == want and ks["seed"] == 7 and ks["steps"] == prof["steps"][fam], ctx
            if fam == "sdxl" and full:
                assert "INPAINT_ApplyFooocusInpaint" not in types, ctx
                lat = wf[str(ks["latent_image"][0])]["class_type"]
                assert lat == ("EmptyLatentImage" if strength is None else "VAEEncodeTiled"), ctx
            if scen == "claude-juggernaut-florence-inpaint" and not full:
                assert wf[str(ks["model"][0])]["class_type"] == "INPAINT_ApplyFooocusInpaint", ctx
            # hires
            has_hires = hires is None and prof["hires"][fam] > 1.0
            assert ("52" in wf) == has_hires, ctx
            # controlnet
            assert ("42" in wf) == (cn != "off"), ctx
            if cn != "off":
                assert ks["positive"] == ["42", 0] and wf["41"]["inputs"]["resolution"] == prof["cn_res"], ctx
                if scen == "claude-juggernaut-florence-inpaint":
                    assert wf["40"]["inputs"]["control_net_name"] == CONTROLNET_UNION and "43" in wf, ctx
            # detailers
            assert sum(1 for nid in ("30", "31") if nid in wf) == passes, ctx
            assert ("32" in wf) == scen.startswith("claude"), ctx
            for nid in ("30", "31"):
                if nid in wf:
                    assert wf[nid]["inputs"]["wildcard"] == DEFAULT_FACE_PROMPT and wf[nid]["inputs"]["seed"] == 7
            assert all(n["inputs"]["tile_size"] == prof["tile"] for n in wf.values()
                       if n["class_type"] in ("VAEEncodeTiled", "VAEDecodeTiled")), ctx
    for scen in sorted(s for s, f in FAMILY.items() if f == "flux"):
        tpl = json.loads((ROOT / "workflows" / WORKFLOWS[scen]).read_text())
        check_graph(tpl, scen)
        for gpu, two, lora, passes, hires in itertools.product(
                GPU_PROFILES, (False, True), (0.0, 0.7), (0, 1, 2), (None, 1.0)):
            job = {"id": "t", "scenario": scen, "gpu": gpu, "lora_strength": lora,
                   "detail_passes": passes, "hires": hires, "seed": 7, "prompt": "edit"}
            nm = dict(names, input2="in2.jpg") if two else names
            ctx = (scen, gpu, two, lora, passes, hires)
            wf, _ = build_workflow(job, tpl, nm, size)
            check_graph(wf, ctx); count += 1
            types = [n["class_type"] for n in wf.values()]
            assert ("ImageStitch" in types) == two and ("191" in wf) == two, ctx
            assert ("LoraLoaderModelOnly" in types) == (lora > 0), ctx
            ks = wf["192:31"]["inputs"]
            assert ks["seed"] == 7 and ks["steps"] == GPU_PROFILES[gpu]["steps"]["flux"], ctx
            assert wf["192:6"]["inputs"]["text"] == "edit", ctx
            if scen.startswith("claude"):
                assert ("30" in wf) == (passes > 0), ctx
                assert ("72" in wf) == (hires is None), ctx
    # unchanged legacy scenario still substitutes placeholders
    tpl = json.loads((ROOT / "workflows" / WORKFLOWS["kontext-subject-scene"]).read_text())
    wf, info = build_workflow({"id": "t", "scenario": "kontext-subject-scene", "prompt": "x",
                               "seed": 3}, tpl, names, size)
    assert not info["managed"] and "{{" not in json.dumps(wf)
    # helpers
    assert bucket(3000, 2000, 0.39) == (768, 512) and bucket(2000, 3000, 0.39) == (512, 768)
    assert resolve_crop({"scenario": "sd15-florence-inpaint"}) is False
    assert resolve_crop({"scenario": "juggernaut-florence-inpaint"}) is True
    assert resolve_crop({"scenario": "juggernaut-florence-inpaint", "full_mask": True, "crop": True}) is False
    assert resolve_detail_passes({"gpu": "5060"}) == 1 and resolve_detail_passes({"gpu": "5080"}) == 2
    assert resolve_steps({"scenario": "juggernaut-florence-inpaint", "gpu": "5080"}) == 32
    assert resolve_steps({"scenario": "juggernaut-florence-inpaint", "steps": 40}) == 40
    for bad in ({"gpu": "4090"}, {"detail_passes": 3}):
        try:
            resolve_profile(bad); resolve_detail_passes(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(bad)
    return count

def selftest():
    """Mock ComfyUI server + temp folders; no GPU/server needed."""
    import tempfile, threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    png = bytes.fromhex("89504e470d0a1a0a0000000d494844520000000100000001"
                        "08060000001f15c4890000000a49444154789c636000000002"
                        "0001e221bc330000000049454e44ae426082")
    seen = {}
    class Mock(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _json(self, obj):
            body = json.dumps(obj).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body)
        def do_POST(self):
            length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(length)
            if self.path == "/upload/image":
                self._json({"name": "mock_input.png", "subfolder": "", "type": "input"})
            elif self.path == "/prompt":
                seen.setdefault("workflows", []).append(json.loads(body)["prompt"])
                self._json({"prompt_id": "mock-1"})
            else:
                self.send_response(404); self.end_headers()
        def do_GET(self):
            if self.path.startswith("/history/"):
                self._json({"mock-1": {"status": {"status_str": "success"},
                    "outputs": {"9": {"images": [
                        {"filename": "mock_out.png", "subfolder": "", "type": "output"}]}}}})
            elif self.path.startswith("/view"):
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(png)))
                self.end_headers(); self.wfile.write(png)
            else:
                self.send_response(404); self.end_headers()
    server = HTTPServer(("127.0.0.1", 0), Mock)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    jobs = {
        "job1": {"id": "selftest-001", "scenario": "kontext-subject-scene", "input": "photo.png",
                 "prompt": "empty table", "seed": 7, "strength": 0.8},
        "bad": {"id": "selftest-bad", "scenario": "nope", "input": "photo.png"},
        "zfull": {"id": "selftest-fullmask", "scenario": "sd15-florence-inpaint", "input": "photo.png",
                  "prompt": "flat solid blue color", "seed": 43, "full_mask": True, "gpu": "5080"},
        "zjugg": {"id": "selftest-claude-jugg", "scenario": "claude-juggernaut-florence-inpaint",
                  "input": "photo.png", "prompt": "red dress", "mask_prompt": "the dress",
                  "controlnet": "depth"},
        "zkontext": {"id": "selftest-kontext", "scenario": "flux-kontext-q6", "input": "photo.png",
                     "prompt": "make the sky orange"},
    }
    with tempfile.TemporaryDirectory() as td:
        inbox, outbox = Path(td) / "inbox", Path(td) / "outbox"
        inbox.mkdir(); outbox.mkdir()
        (inbox / "photo.png").write_bytes(png)
        for name, job in jobs.items():
            (inbox / f"{name}.json").write_text(json.dumps(job))
        results = scan_once(inbox, outbox, base)
        ok = [r for r in results if r["ok"]]
        bad = [r for r in results if not r["ok"]]
        assert len(ok) == 4 and len(bad) == 1, results
        assert (inbox / "failed" / "bad.json").exists() and (inbox / "done" / "job1.json").exists()
        for job in jobs.values():
            if job["scenario"] != "nope":
                assert (outbox / f"{job['id']}_result.png").exists(), job["id"]
        wfs = seen["workflows"]
        full = next(w for w in wfs if "selftest-fullmask" in json.dumps(w))
        assert "Florence2Run" not in json.dumps(full) and "SolidMask" in json.dumps(full)
        assert "flat solid blue" in json.dumps(full)
        cj = next(w for w in wfs if "selftest-claude-jugg" in json.dumps(w))
        assert "the dress" in json.dumps(cj) and "SetUnionControlNetType" in json.dumps(cj)
        for w in wfs:
            assert "{{" not in json.dumps(w)
        status = json.loads((outbox / "selftest-001.status.json").read_text())
        assert status["ok"] and status["seed"] == 7
        hb = json.loads((outbox / "heartbeat.json").read_text()); assert hb["state"] == "idle"
    server.shutdown()
    n = selftest_graphs()
    print(f"SELFTEST PASS: mock ComfyUI jobs (legacy, SD1.5 full-mask, claude Juggernaut, Kontext), "
          f"failure handling, {n} switch combinations validated across 6 managed workflows")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--inbox", default=str(ROOT / "inbox"))
    ap.add_argument("--outbox", default=str(ROOT / "outbox"))
    ap.add_argument("--comfy", default="http://127.0.0.1:8188")
    ap.add_argument("--once", action="store_true", help="scan once and exit")
    ap.add_argument("--interval", type=float, default=3.0)
    ap.add_argument("--max-attempts", type=int, default=1)
    ap.add_argument("--gpu", choices=sorted(GPU_PROFILES), default=None,
                    help="GPU profile for jobs without a 'gpu' field (default: MUSE_GPU env or 5060)")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        selftest(); return
    global DEFAULT_GPU
    if args.gpu:
        DEFAULT_GPU = args.gpu
    resolve_profile({})  # fail fast on a bad MUSE_GPU
    inbox, outbox = Path(args.inbox), Path(args.outbox)
    log(f"watching {inbox} -> {outbox} via {args.comfy} (default GPU profile {DEFAULT_GPU}: "
        f"{GPU_PROFILES[DEFAULT_GPU]['label']})")
    while True:
        scan_once(inbox, outbox, args.comfy, args.max_attempts)
        if args.once:
            break
        time.sleep(args.interval)

if __name__ == "__main__":
    main()
