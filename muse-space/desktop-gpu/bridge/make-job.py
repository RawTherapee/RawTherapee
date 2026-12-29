#!/usr/bin/env python3
"""Create a bridge job: make-job.py <photo> "<prompt>" [seed] [--scenario NAME] [--seed N] [--steps N]"""
import argparse, json, shutil, time
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("photo"); p.add_argument("prompt")
    p.add_argument("seed_pos", nargs="?", type=int, default=None)
    p.add_argument("--scenario", default="flux-kontext")
    p.add_argument("--seed", type=int, default=None)
    p.add_argument("--steps", type=int, default=None, help="KSampler steps (default 20)")
    p.add_argument("--photo2", default=None)
    p.add_argument("--mask-prompt", default=None)
    p.add_argument("--negative", default=None)
    p.add_argument("--controlnet", choices=["depth","canny","openpose","off"], default="off", help="Florence inpaint only: structure lock via ControlNet preprocessor+model")
    p.add_argument("--controlnet-strength", type=float, default=None, help="default 0.6; 0.5 for juggernaut full-mask")
    p.add_argument("--detail-passes", type=int, choices=[0,1,2], default=None, help="FaceDetailer passes (default 1 with --full-mask/--controlnet, else 2)")
    p.add_argument("--full-mask", action="store_true", help="bypass Florence: entire image is the mask (white); --mask-prompt ignored; defaults --no-crop unless --crop given")
    g=p.add_mutually_exclusive_group()
    g.add_argument("--crop", dest="crop", action="store_true", default=None, help="crop mask region, sample, stitch back (default: on for juggernaut-florence-inpaint, off for sd15-florence-inpaint)")
    g.add_argument("--no-crop", dest="crop", action="store_false", help="sample full frame, bypass crop/stitch")
    a = p.parse_args()
    photo, prompt = Path(a.photo), a.prompt
    seed = a.seed if a.seed is not None else (a.seed_pos if a.seed_pos is not None else 42)
    job_id = "job-" + time.strftime("%Y%m%d-%H%M%S")
    inbox = ROOT / "inbox"; inbox.mkdir(exist_ok=True)
    dest = inbox / (job_id + photo.suffix.lower())
    shutil.copy2(photo, dest)
    steps = a.steps if a.steps is not None else 20
    detail = a.detail_passes if a.detail_passes is not None else (1 if (a.full_mask or a.controlnet != "off") else 2)
    job = {"id": job_id, "scenario": a.scenario, "input": dest.name,
           "prompt": prompt, "seed": seed, "steps": steps,
           "output": job_id + "_result.png"}
    if a.mask_prompt: job["mask_prompt"] = a.mask_prompt
    if a.negative: job["negative_prompt"] = a.negative
    if a.full_mask: job["full_mask"] = True
    job["controlnet"] = a.controlnet
    if a.controlnet_strength is not None: job["controlnet_strength"] = a.controlnet_strength
    job["detail_passes"] = detail
    crop = a.crop if a.crop is not None else (False if a.full_mask else a.scenario == "juggernaut-florence-inpaint")
    job["crop"] = crop
    if a.photo2:
        p2 = Path(a.photo2); dest2 = inbox / (job_id + "_2" + p2.suffix.lower())
        shutil.copy2(p2, dest2); job["input2"] = dest2.name
    (inbox / (job_id + ".json")).write_text(json.dumps(job, indent=2))
    fm = " full-mask" if a.full_mask else ""
    print(f"queued {job_id} [{a.scenario}]{fm} crop={'on' if crop else 'off'} controlnet={a.controlnet} detail={detail} steps={steps}: {dest.name} -> outbox/{job['output']}")
    if a.full_mask and a.mask_prompt:
        print("note: --full-mask bypasses Florence, --mask-prompt ignored")
    return 0
if __name__ == "__main__":
    raise SystemExit(main())
