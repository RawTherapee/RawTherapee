#!/usr/bin/env python3
"""Create a bridge job: make-job.py <photo> "<prompt>" [seed] [--scenario NAME] [--gpu 5060|5080] ...

Only options you pass are written to the job; everything else (steps, crop,
detailer passes, hires, sizes) comes from the watcher's GPU profile."""
import argparse, json, re, shutil, sys, time
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import watcher  # scenario table + resolve_* defaults (no side effects on import)

def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("photo"); p.add_argument("prompt")
    p.add_argument("seed_pos", nargs="?", type=int, default=None)
    p.add_argument("--scenario", default="flux-kontext-q6", choices=sorted(watcher.WORKFLOWS))
    p.add_argument("--gpu", choices=sorted(watcher.GPU_PROFILES), default=None,
                   help="GPU profile (default: watcher --gpu / MUSE_GPU / 5060)")
    p.add_argument("--seed", type=int, default=None)
    p.add_argument("--tag", default=None, help="label added to the job id and output name, e.g. A2-hires-off")
    p.add_argument("--steps", type=int, default=None, help="main-pass steps (default per GPU profile)")
    p.add_argument("--photo2", default=None, help="Kontext only: second image (subject/reference)")
    p.add_argument("--mask", default=None, help="drawn mask image (white = edit); replaces Florence")
    p.add_argument("--mask-prompt", default=None, help="Florence target, e.g. \"the dress\"")
    p.add_argument("--negative", default=None, help="negative prompt (default per model; Kontext ignores it)")
    p.add_argument("--strength", type=float, default=None,
                   help="main-pass denoise; with --full-mask switches text-to-image to image-to-image")
    p.add_argument("--face-prompt", default=None,
                   help='FaceDetailer prompt (default: generic realistic face); "same" = reuse the main prompt')
    p.add_argument("--no-hands", action="store_true", help="claude-* inpaint: skip the hand detailer pass")
    p.add_argument("--hires", type=float, default=None,
                   help="hires refine factor (claude Kontext: final upscale); 1 = off; default per GPU profile")
    p.add_argument("--lora-strength", type=float, default=None, help="Kontext LoRA strength (default 0 = off)")
    p.add_argument("--controlnet", choices=["depth","canny","openpose","off"], default=None,
                   help="Florence inpaint only: structure lock via ControlNet preprocessor+model")
    p.add_argument("--controlnet-strength", type=float, default=None, help="default 0.6 (0.5 Juggernaut full-mask on 5060)")
    p.add_argument("--detail-passes", type=int, choices=[0,1,2], default=None, help="FaceDetailer passes (default per GPU profile: 5060 1, 5080 2)")
    p.add_argument("--full-mask", action="store_true", help="bypass Florence: whole frame is the canvas (text-to-image at the photo's aspect; image-to-image with --strength); always no-crop")
    g = p.add_mutually_exclusive_group()
    g.add_argument("--crop", dest="crop", action="store_true", default=None, help="crop mask region, sample, stitch back (default: on for Juggernaut, off for SD1.5)")
    g.add_argument("--no-crop", dest="crop", action="store_false", help="sample full frame at model-native size, hires, composite back")
    a = p.parse_args()
    photo, prompt = Path(a.photo), a.prompt
    seed = a.seed if a.seed is not None else (a.seed_pos if a.seed_pos is not None else 42)
    inbox = ROOT / "inbox"; inbox.mkdir(exist_ok=True)
    base_id = "job-" + time.strftime("%Y%m%d-%H%M%S")
    if a.tag:
        base_id += "-" + re.sub(r"[^A-Za-z0-9_.-]+", "-", a.tag).strip("-")
    job_id, n = base_id, 2
    # unique even when several jobs are queued within the same second
    while any((d / (job_id + ext)).exists() for d in (inbox, inbox / "done", inbox / "failed")
              for ext in (".json", ".json.processing")):
        job_id, n = f"{base_id}-{n}", n + 1
    dest = inbox / (job_id + photo.suffix.lower())
    shutil.copy2(photo, dest)
    job = {"id": job_id, "scenario": a.scenario, "input": dest.name,
           "prompt": prompt, "seed": seed, "output": job_id + "_result.png"}
    optional = {"gpu": a.gpu, "steps": a.steps, "mask_prompt": a.mask_prompt,
                "negative_prompt": a.negative, "strength": a.strength, "face_prompt": a.face_prompt,
                "hires": a.hires, "lora_strength": a.lora_strength, "controlnet": a.controlnet,
                "controlnet_strength": a.controlnet_strength, "detail_passes": a.detail_passes,
                "crop": a.crop}
    job.update({k: v for k, v in optional.items() if v is not None})
    if a.face_prompt is not None and a.face_prompt.strip().lower() in ("same", ""):
        job["face_prompt"] = ""   # empty FaceDetailer wildcard = use the main positive prompt
    if a.full_mask: job["full_mask"] = True
    if a.no_hands: job["hand_pass"] = False
    if a.photo2:
        p2 = Path(a.photo2); dest2 = inbox / (job_id + "_2" + p2.suffix.lower())
        shutil.copy2(p2, dest2); job["input2"] = dest2.name
    if a.mask:
        pm = Path(a.mask); destm = inbox / (job_id + "_mask" + pm.suffix.lower())
        shutil.copy2(pm, destm); job["mask"] = destm.name
    (inbox / (job_id + ".json")).write_text(json.dumps(job, indent=2))
    gpu, prof = watcher.resolve_profile(job)
    desc = [f"gpu={gpu}", f"steps={watcher.resolve_steps(job, prof)}",
            f"detail={watcher.resolve_detail_passes(job, prof)}", f"hires={watcher.resolve_hires(job, prof)}"]
    if a.scenario in watcher.FLORENCE_SCENARIOS:
        desc += [f"crop={'on' if watcher.resolve_crop(job) else 'off'}", f"controlnet={job.get('controlnet', 'off')}"]
        if a.full_mask:
            desc.append("full-mask " + ("img2img" if a.strength is not None else "txt2img"))
    print(f"queued {job_id} [{a.scenario}] {' '.join(desc)}: {dest.name} -> outbox/{job['output']}")
    if a.full_mask and (a.mask_prompt or a.mask):
        print("note: --full-mask bypasses Florence; --mask-prompt / --mask ignored")
    if a.full_mask and a.crop:
        print("note: --full-mask always samples the whole frame; --crop ignored")
    if a.negative and "kontext" in a.scenario:
        print("note: Kontext runs at CFG 1 and ignores negatives (claude Kontext uses it for the face pass only)")
    return 0
if __name__ == "__main__":
    raise SystemExit(main())
