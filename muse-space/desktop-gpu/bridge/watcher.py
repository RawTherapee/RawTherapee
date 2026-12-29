import pathlib
#!/usr/bin/env python3
"""Watched-folder bridge: RawTherapee derivatives -> local ComfyUI -> outbox.

Python standard library only. No network exposure: talks only to a local
ComfyUI at http://127.0.0.1:8188 by default.

Job JSON (place in inbox/, with input/mask files beside it):
{
  "id": "restaurant-align-001",
  "scenario": "flux-kontext" | "sdxl-inpaint" | "lama-removal",
  "input": "IMG_8477.jpg",
  "mask": "IMG_8477_mask.png",        // optional; white = edit area
  "prompt": "align the two tables into one straight line",
  "strength": 0.85,                    // denoise 0..1 (inpaint)
  "seed": 42,
  "output": "IMG_8477_local-align.jpg", // optional; default <id>_result.png
  "crop": true,                        // Florence inpaint only; default on
                                       // for juggernaut, off for sd15/full-mask
  "full_mask": true,                   // Florence scenarios only; bypass
                                       // Florence, entire image = white mask
  "controlnet": "depth"|"canny"|"openpose"|"off", // Florence only; structure lock
  "controlnet_strength": 0.6,
  "detail_passes": 2                   // FaceDetailer 0|1|2; default 1 when
                                       // full_mask or controlnet on, else 2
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


FLORENCE_SCENARIOS = {"juggernaut-florence-inpaint", "sd15-florence-inpaint"}
def resolve_crop(job):
    """Crop default: on for Juggernaut (detail), off for SD1.5 (crop damaged
    synthetic/blank fills; no-crop proven solid) and for full-mask (crop of
    the whole frame only resizes/distorts). Explicit job field wins."""
    if "crop" in job:
        return bool(job["crop"])
    if job.get("full_mask"):
        return False
    return job.get("scenario") == "juggernaut-florence-inpaint"

def resolve_cap(job, crop):
    """Input long-edge cap. Juggernaut full-mask samples whole frame with
    SDXL+ControlNet on 8GB: cap 832 (was 1024, VAE OOM/thrash). SD1.5
    full-mask 1024. Florence crop 2048 (stitch restores), no-crop 1536,
    other scenarios 1280."""
    if job.get("scenario") not in FLORENCE_SCENARIOS:
        return 1280
    if job.get("full_mask"):
        return 832 if job["scenario"] == "juggernaut-florence-inpaint" else 1024
    return 2048 if crop else 1536

def resolve_detail_passes(job):
    """Default 1 FaceDetailer pass when full-mask or ControlNet on (each
    pass reloads detector+checkpoint, big VRAM/time on 8GB), else 2.
    Explicit job field wins."""
    if "detail_passes" in job:
        return int(job["detail_passes"])
    if job.get("full_mask") or job.get("controlnet", "off") != "off":
        return 1
    return 2

def resolve_steps(job):
    """Default 20 steps (Juggernaut template was 35; 20 dpmpp_2m/karras
    is the speed/quality sweet spot on 8GB). Explicit wins."""
    return int(job.get("steps", 20))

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

def make_full_mask_file(input_path, cap):
    """White PNG sized exactly like the capped upload of input_path, so the
    mask covers the entire frame. Caller deletes the temp file."""
    w, h = _image_size(input_path)
    try:
        from PIL import Image
        im = Image.new("RGB", (w, h), (255, 255, 255))
        im.thumbnail((cap, cap))  # same sizing as upload_image
        fd, name = tempfile.mkstemp(suffix=".png", prefix="fullmask-")
        os.close(fd); im.save(name, "PNG"); return Path(name)
    except ImportError:
        pass
    if max(w, h) > cap:
        scale = cap / max(w, h); w, h = max(1, int(w * scale)), max(1, int(h * scale))
    def chunk(tag, payload):
        c = struct.pack(">I", len(payload)) + tag + payload
        return c + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
    raw = (b"\x00" + b"\xff\xff\xff" * w) * h
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
    fd, name = tempfile.mkstemp(suffix=".png", prefix="fullmask-")
    with os.fdopen(fd, "wb") as f: f.write(png)
    return Path(name)

def apply_full_mask(workflow, mask_name):
    """Bypass Florence entirely: drop DownloadAndLoadFlorence2Model +
    Florence2Run, inject LoadImageMask (node 99, red channel of an
    all-white image = mask 1.0 everywhere), wire every mask consumer
    (InpaintCropImproved / VAEEncodeForInpaint / SetLatentNoiseMask)
    and any Florence mask output reference to it."""
    remap = {}
    drop = []
    for nid, node in list(workflow.items()):
        if not isinstance(node, dict):
            continue
        ct = node.get("class_type")
        if ct == "Florence2Run":
            remap[(nid, 1)] = ["99", 0]               # mask output
            src = node.get("inputs", {}).get("image")
            if isinstance(src, list):
                remap[(nid, 0)] = src                 # annotated image -> source
            drop.append(nid)
        elif ct == "DownloadAndLoadFlorence2Model":
            drop.append(nid)
    workflow["99"] = {"class_type": "LoadImageMask",
                      "inputs": {"image": mask_name, "channel": "red"}}
    for nid, node in workflow.items():
        if nid == "99" or not isinstance(node, dict):
            continue
        for k, v in node.get("inputs", {}).items():
            if isinstance(v, list) and len(v) == 2 and (str(v[0]), v[1]) in remap:
                node["inputs"][k] = remap[(str(v[0]), v[1])]
        if node.get("class_type") in ("InpaintCropImproved", "VAEEncodeForInpaint",
                                      "SetLatentNoiseMask") and "mask" in node.get("inputs", {}):
            node["inputs"]["mask"] = ["99", 0]
    for nid in drop:
        workflow.pop(nid, None)
    return workflow

def apply_crop_switch(workflow, crop):
    """Bypass InpaintCrop/Stitch when crop off: encode gets LoadImage pixels
    + Florence mask directly; SaveImage gets VAEDecode directly."""
    if crop:
        return workflow
    remap = {}
    for nid, node in list(workflow.items()):
        if not isinstance(node, dict):
            continue
        ct = node.get("class_type")
        if ct == "InpaintCropImproved":
            remap[(nid, 1)] = node["inputs"]["image"]   # cropped image -> original
            remap[(nid, 2)] = node["inputs"]["mask"]    # cropped mask -> Florence mask
        elif ct == "InpaintStitchImproved":
            remap[(nid, 0)] = node["inputs"]["inpainted_image"]  # stitched -> decoded
    if not remap:
        return workflow
    for node in workflow.values():
        if isinstance(node, dict):
            for k, v in node.get("inputs", {}).items():
                if isinstance(v, list) and len(v) == 2 and (str(v[0]), v[1]) in remap:
                    node["inputs"][k] = remap[(str(v[0]), v[1])]
    for nid in {nid for nid, _ in remap}:
        workflow.pop(nid, None)
    return workflow

CONTROLNET_MODELS = {
    ("sd15-florence-inpaint", "depth"): "control_v11f1p_sd15_depth.pth",
    ("sd15-florence-inpaint", "canny"): "control_v11p_sd15_canny.pth",
    ("sd15-florence-inpaint", "openpose"): "control_v11p_sd15_openpose.pth",
    ("juggernaut-florence-inpaint", "depth"): "controlnet-depth-sdxl.safetensors",
    ("juggernaut-florence-inpaint", "canny"): "controlnet-canny-sdxl.safetensors",
    ("juggernaut-florence-inpaint", "openpose"): "controlnet-openpose-sdxl.safetensors",
}
def apply_controlnet(workflow, mode, scenario, strength=0.6, resolution=1024, end_percent=0.7):
    """Inject ControlNet (nodes 40-42) into main KSampler conditioning.
    Preprocessor (controlnet_aux) reads the same pixels the encoder gets
    (crop when crop on, full frame when off), so structure matches the
    sampled region. FaceDetailer passes keep plain conditioning."""
    if not mode or mode == "off":
        return workflow
    if mode not in ("depth", "canny", "openpose"):
        raise ValueError(f"controlnet must be depth|canny|openpose|off, not {mode!r}")
    if scenario not in FLORENCE_SCENARIOS:
        raise ValueError(f"controlnet only for {sorted(FLORENCE_SCENARIOS)}, not {scenario!r}")
    ks = next(n for n in workflow.values() if isinstance(n, dict) and n.get("class_type") == "KSampler")
    enc = next(n for n in workflow.values() if isinstance(n, dict)
               and n.get("class_type") in ("VAEEncodeForInpaint", "VAEEncode", "VAEEncodeTiled"))
    image = enc["inputs"]["pixels"]
    if mode == "depth":
        pre = {"class_type": "DepthAnythingV2Preprocessor",
               "inputs": {"image": image, "ckpt_name": "depth_anything_v2_vitl.pth",
                          "resolution": resolution}}
    elif mode == "openpose":
        pre = {"class_type": "DWPreprocessor",
               "inputs": {"image": image, "detect_hand": "enable",
                          "detect_body": "enable", "detect_face": "enable",
                          "resolution": resolution, "bbox_detector": "yolox_l.onnx",
                          "pose_estimator": "dw-ll_ucoco_384_bs5.torchscript.pt",
                          "scale_stick_for_xinsr_cn": "disable"}}
    else:
        pre = {"class_type": "CannyEdgePreprocessor",
               "inputs": {"image": image, "low_threshold": 100,
                          "high_threshold": 200, "resolution": resolution}}
    workflow["40"] = {"class_type": "ControlNetLoader",
                      "inputs": {"control_net_name": CONTROLNET_MODELS[(scenario, mode)]}}
    workflow["41"] = pre
    workflow["42"] = {"class_type": "ControlNetApplyAdvanced",
                      "inputs": {"positive": ks["inputs"]["positive"],
                                 "negative": ks["inputs"]["negative"],
                                 "control_net": ["40", 0], "image": ["41", 0],
                                 "vae": ["1", 2], "strength": float(strength),
                                 "start_percent": 0.0, "end_percent": float(end_percent)}}
    ks["inputs"]["positive"] = ["42", 0]; ks["inputs"]["negative"] = ["42", 1]
    return workflow

def apply_detail_passes(workflow, passes):
    """FaceDetailer chain is nodes 30 (pass1) -> 31 (pass2) -> Save.
    passes 0/1 bypass by rewiring Save (and dropping unused nodes)."""
    passes = int(passes)
    if passes not in (0, 1, 2):
        raise ValueError(f"detail_passes must be 0|1|2, not {passes}")
    if passes == 2 or "30" not in workflow:
        return workflow
    src = workflow["30"]["inputs"]["image"]
    for node in workflow.values():
        if isinstance(node, dict) and node.get("class_type") == "SaveImage":
            node["inputs"]["images"] = ["30", 0] if passes == 1 else src
    workflow.pop("31", None)
    if passes == 0:
        workflow.pop("30", None); workflow.pop("7", None)
    return workflow

def run_comfy_job(base, job, inbox: Path, outbox: Path, timeout_s=1800):
    wf_file = WORKFLOWS[job["scenario"]]
    template = json.loads((ROOT / "workflows" / wf_file).read_text())
    template.pop("_comment", None)
    crop = resolve_crop(job)
    full_mask = bool(job.get("full_mask"))
    if full_mask and job["scenario"] not in FLORENCE_SCENARIOS:
        raise ValueError(f"full_mask only for {sorted(FLORENCE_SCENARIOS)}, not {job['scenario']!r}")
    if full_mask and job.get("input2"):
        raise ValueError("full_mask cannot combine with input2 (mask is sized to first image)")
    # ~4MB PNG target: detailed photo at 2048 long edge is typically
    # 4-7MB PNG. Crop mode samples only the crop, stitch restores full
    # 2048 frame. No-crop samples full frame, so cap 1536 to bound
    # VRAM/time (still ~2-4MB PNG). Other scenarios keep 1280 cap
    # (full-res SDXL/Kontext thrashes 8GB VRAM). Solid/blank images
    # compress far smaller regardless of resolution.
    cap = resolve_cap(job, crop)
    input_name = upload_image(base, inbox / job["input"], unique_prefix=job["id"] + "-" + uuid.uuid4().hex[:8] + "-", cap=cap)
    input2_name = upload_image(base, (inbox / job["input2"]) if not pathlib.Path(job["input2"]).is_absolute() else pathlib.Path(job["input2"]), unique_prefix=job["id"] + "-2-", cap=cap) if job.get("input2") else input_name
    mask_name = upload_image(base, inbox / job["mask"], unique_prefix=job["id"] + "-mask-", cap=cap) if job.get("mask") else input_name
    values = {
        "INPUT_IMAGE": input_name,
        "MASK_IMAGE": mask_name,
        "INPUT_IMAGE_2": input2_name,
        "PROMPT": job.get("prompt", ""),
        "MASK_PROMPT": job.get("mask_prompt", "the main subject"),
        "NEGATIVE_PROMPT": job.get("negative_prompt", "blurry, distorted, watermark"),
        "SEED": int(job.get("seed", 42)),
        "STRENGTH": float(job.get("strength", 0.85)),
        "STEPS": resolve_steps(job),
        "OUTPUT_PREFIX": job["id"],
    }
    workflow = patch_by_class(substitute(template, values), values)
    if job.get("input2") and not any(isinstance(n, dict) and n.get("class_type") == "ImageStitch" for n in workflow.values()):
        workflow["98"] = {"class_type": "LoadImage", "inputs": {"image": input2_name}}
        workflow["97"] = {"class_type": "ImageStitch", "inputs": {"image1": None, "image2": ["98", 0], "direction": "right", "match_image_size": True, "spacing_width": 0, "spacing_color": "white"}}
        for nid, node in workflow.items():
            if isinstance(node, dict) and node.get("class_type") in ("FluxKontextImageScale", "VAEEncodeForInpaint", "Florence2Run"):
                key = "pixels" if node["class_type"] != "Florence2Run" else "image"
                if workflow["97"]["inputs"]["image1"] is None:
                    workflow["97"]["inputs"]["image1"] = node["inputs"][key]
                node["inputs"][key] = ["97", 0]
    if job.get("mask") and not full_mask:
        mask_up = upload_image(base, pathlib.Path(job["mask"]), unique_prefix=job["id"] + "-mask-", cap=cap)
        workflow["99"] = {"class_type": "LoadImageMask", "inputs": {"image": mask_up, "channel": "red"}}
        for node in workflow.values():
            if isinstance(node, dict) and node.get("class_type") in ("VAEEncodeForInpaint", "SetLatentNoiseMask"):
                node["inputs"]["mask"] = ["99", 0]
    if not job.get("input2"):
        # bypass ImageStitch + second LoadImage: feed first image directly
        for nid, node in list(workflow.items()):
            if isinstance(node, dict) and node.get("class_type") == "ImageStitch":
                src = node["inputs"]["image1"]
                for n2 in workflow.values():
                    if isinstance(n2, dict):
                        for k, v in n2.get("inputs", {}).items():
                            if v == [nid, 0]: n2["inputs"][k] = src
                del workflow[nid]
            elif isinstance(node, dict) and nid == "191":  # second LoadImage only
                del workflow[nid]
    workflow = apply_crop_switch(workflow, crop)
    if full_mask:
        if job.get("mask"): log("full_mask set: drawn mask ignored")
        mask_path = make_full_mask_file(inbox / job["input"], cap)
        try:
            full_mask_name = upload_image(base, mask_path, unique_prefix=job["id"] + "-fullmask-", cap=cap)
        finally:
            mask_path.unlink(missing_ok=True)
        workflow = apply_full_mask(workflow, full_mask_name)
    controlnet = job.get("controlnet", "off")
    # Juggernaut full-mask+ControlNet is the VRAM worst case (SDXL 4.9GB
    # + ControlNet 2.4GB staged): preprocessor at 512, strength default
    # 0.5, end 0.7 so late steps run ControlNet-free.
    cn_res = 512 if (full_mask and job["scenario"] == "juggernaut-florence-inpaint") else 1024
    cn_strength = job.get("controlnet_strength", 0.5 if cn_res == 512 else 0.6)
    workflow = apply_controlnet(workflow, controlnet, job["scenario"],
                                cn_strength, resolution=cn_res)
    detail_passes = resolve_detail_passes(job)
    workflow = apply_detail_passes(workflow, detail_passes)
    log(f"crop={'on' if crop else 'off'} full_mask={'on' if full_mask else 'off'} controlnet={controlnet} detail_passes={detail_passes} cap={cap} steps={resolve_steps(job)} for {job['id']} [{job['scenario']}]")
    resp = http_json(base + "/prompt",
                     {"prompt": workflow, "client_id": "rt-bridge"})
    prompt_id = resp["prompt_id"]
    log(f"queued {job['id']} [{job['scenario']} -> workflows/{wf_file}] seed={values['SEED']} as {prompt_id}")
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
        raise RuntimeError("iopaint not on PATH; install per README or use sdxl-inpaint")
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
                seen["workflow"] = json.loads(body)["prompt"]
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
    with tempfile.TemporaryDirectory() as td:
        inbox, outbox = Path(td) / "inbox", Path(td) / "outbox"
        inbox.mkdir(); outbox.mkdir()
        (inbox / "photo.png").write_bytes(png)
        (inbox / "job1.json").write_text(json.dumps({
            "id": "selftest-001", "scenario": "kontext-subject-scene",
            "input": "photo.png", "prompt": "empty table",
            "seed": 7, "strength": 0.8}))
        (inbox / "bad.json").write_text(json.dumps({
            "id": "selftest-bad", "scenario": "nope", "input": "photo.png"}))
        (inbox / "zfull.json").write_text(json.dumps({
            "id": "selftest-fullmask", "scenario": "sd15-florence-inpaint",
            "input": "photo.png", "prompt": "flat solid blue color",
            "seed": 43, "full_mask": True}))
        results = scan_once(inbox, outbox, base)
        ok = [r for r in results if r["ok"]]
        bad = [r for r in results if not r["ok"]]
        assert len(ok) == 2 and (outbox / "selftest-001_result.png").exists(), results
        assert (outbox / "selftest-fullmask_result.png").exists(), results
        assert len(bad) == 1 and (inbox / "failed" / "bad.json").exists(), results
        assert (inbox / "done" / "job1.json").exists()
        wf = json.dumps(seen["workflow"])
        assert "flat solid blue" in wf and "{{" not in wf, wf[:400]  # last job = full-mask
        assert "Florence2Run" not in wf and "LoadImageMask" in wf, wf[:400]
        status = json.loads((outbox / "selftest-001.status.json").read_text())
        assert status["ok"] and status["seed"] == 7
        hb = json.loads((outbox / "heartbeat.json").read_text()); assert hb["state"] == "idle"
    # crop switch wiring on both Florence templates
    for scen, default in (("sd15-florence-inpaint", False),
                          ("juggernaut-florence-inpaint", True)):
        assert resolve_crop({"scenario": scen}) is default
        assert resolve_crop({"scenario": scen, "crop": not default}) is (not default)
        tpl = json.loads((ROOT / "workflows" / WORKFLOWS[scen]).read_text())
        off = apply_crop_switch(json.loads(json.dumps(tpl)), False)
        types = [n.get("class_type") for n in off.values() if isinstance(n, dict)]
        assert "InpaintCropImproved" not in types and "InpaintStitchImproved" not in types, scen
        refs = [v for n in off.values() if isinstance(n, dict)
                for v in n.get("inputs", {}).values() if isinstance(v, list)]
        assert all(str(r[0]) in off for r in refs), scen
        save = [n for n in off.values() if n.get("class_type") == "SaveImage"][0]
        assert off[str(save["inputs"]["images"][0])]["class_type"] == "FaceDetailer", scen
        face=[n for n in off.values() if n.get("class_type")=="FaceDetailer"][0]
        assert off[str(face["inputs"]["image"][0])]["class_type"]=="VAEDecodeTiled", scen
        on = apply_crop_switch(json.loads(json.dumps(tpl)), True)
        assert any(n.get("class_type") == "InpaintCropImproved" for n in on.values()), scen
        # full-mask: Florence gone, mask consumers on node 99, refs valid
        assert resolve_crop({"scenario": scen, "full_mask": True}) is False
        for crop_on in (True, False):
            fm = apply_full_mask(apply_crop_switch(json.loads(json.dumps(tpl)), crop_on), "white.png")
            ftypes = [n.get("class_type") for n in fm.values() if isinstance(n, dict)]
            assert "Florence2Run" not in ftypes and "DownloadAndLoadFlorence2Model" not in ftypes, scen
            assert fm["99"]["class_type"] == "LoadImageMask" and fm["99"]["inputs"]["image"] == "white.png"
            for n in fm.values():
                if isinstance(n, dict) and n.get("class_type") in ("InpaintCropImproved", "VAEEncodeForInpaint", "SetLatentNoiseMask"):
                    assert n["inputs"]["mask"] == ["99", 0], (scen, n)
            frefs = [v for n in fm.values() if isinstance(n, dict) for v in n.get("inputs", {}).values() if isinstance(v, list)]
            assert all(str(r[0]) in fm for r in frefs), scen
        # controlnet injection + detail passes, crop on/off
        for crop_on in (True, False):
            for mode in ("depth", "canny", "openpose"):
                cn = apply_controlnet(apply_crop_switch(json.loads(json.dumps(tpl)), crop_on),
                                      mode, scen, 0.6)
                assert cn["40"]["inputs"]["control_net_name"] == CONTROLNET_MODELS[(scen, mode)]
                assert cn["41"]["class_type"] in ("DepthAnythingV2Preprocessor", "CannyEdgePreprocessor", "DWPreprocessor")
                ks = [n for n in cn.values() if n.get("class_type") == "KSampler"][0]
                assert ks["inputs"]["positive"] == ["42", 0] and ks["inputs"]["negative"] == ["42", 1]
                crefs = [v for n in cn.values() if isinstance(n, dict) for v in n.get("inputs", {}).values() if isinstance(v, list)]
                assert all(str(r[0]) in cn for r in crefs), (scen, mode)
            assert "40" not in apply_controlnet(json.loads(json.dumps(tpl)), "off", scen)
        for passes, faces in ((2, 2), (1, 1), (0, 0)):
            dp = apply_detail_passes(json.loads(json.dumps(tpl)), passes)
            assert sum(1 for n in dp.values() if isinstance(n, dict) and n.get("class_type") == "FaceDetailer") == faces, (scen, passes)
            drefs = [v for n in dp.values() if isinstance(n, dict) for v in n.get("inputs", {}).values() if isinstance(v, list)]
            assert all(str(r[0]) in dp for r in drefs), (scen, passes)
    # speed/VRAM defaults
    assert resolve_cap({"scenario": "juggernaut-florence-inpaint", "full_mask": True}, False) == 832
    assert resolve_cap({"scenario": "sd15-florence-inpaint", "full_mask": True}, False) == 1024
    assert resolve_cap({"scenario": "juggernaut-florence-inpaint"}, True) == 2048
    assert resolve_detail_passes({"full_mask": True}) == 1
    assert resolve_detail_passes({"controlnet": "openpose"}) == 1
    assert resolve_detail_passes({}) == 2
    assert resolve_detail_passes({"full_mask": True, "detail_passes": 2}) == 2
    assert resolve_steps({}) == 20 and resolve_steps({"steps": 35}) == 35
    for scen in FLORENCE_SCENARIOS:
        tpl = json.loads((ROOT / "workflows" / WORKFLOWS[scen]).read_text())
        types = [n.get("class_type") for n in tpl.values() if isinstance(n, dict)]
        assert "VAEDecodeTiled" in types and "VAEDecode" not in types, scen
        cn = apply_controlnet(apply_crop_switch(json.loads(json.dumps(tpl)), False),
                              "openpose", scen, 0.5, resolution=512)
        assert cn["41"]["inputs"]["resolution"] == 512
        assert cn["42"]["inputs"]["end_percent"] == 0.7 and cn["42"]["inputs"]["strength"] == 0.5
    server.shutdown()
    # white full-mask file: PNG, sized to capped input
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "in.png"; src.write_bytes(png)
        mf = make_full_mask_file(src, 1536)
        assert mf.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n" and _image_size(mf) == (1, 1)
        mf.unlink()
    print("SELFTEST PASS: crop switch, full-mask, controlnet, detail passes,  mock ComfyUI job, failure handling, placeholder substitution")

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--inbox", default=str(ROOT / "inbox"))
    ap.add_argument("--outbox", default=str(ROOT / "outbox"))
    ap.add_argument("--comfy", default="http://127.0.0.1:8188")
    ap.add_argument("--once", action="store_true", help="scan once and exit")
    ap.add_argument("--interval", type=float, default=3.0)
    ap.add_argument("--max-attempts", type=int, default=1)
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        selftest(); return
    inbox, outbox = Path(args.inbox), Path(args.outbox)
    log(f"watching {inbox} -> {outbox} via {args.comfy}")
    while True:
        scan_once(inbox, outbox, args.comfy, args.max_attempts)
        if args.once:
            break
        time.sleep(args.interval)

if __name__ == "__main__":
    main()
