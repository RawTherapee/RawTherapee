#!/usr/bin/env python3
"""Create a bridge job: make-job.py <photo> "<prompt>" [seed]"""
import json, shutil, sys, time
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
def main():
    if len(sys.argv) < 3:
        print(__doc__); return 2
    photo, prompt = Path(sys.argv[1]), sys.argv[2]
    seed = int(sys.argv[3]) if len(sys.argv) > 3 else 42
    job_id = "job-" + time.strftime("%Y%m%d-%H%M%S")
    inbox = ROOT / "inbox"; inbox.mkdir(exist_ok=True)
    dest = inbox / (job_id + photo.suffix.lower())
    shutil.copy2(photo, dest)
    job = {"id": job_id, "scenario": "flux-kontext", "input": dest.name,
           "prompt": prompt, "seed": seed, "steps": 20,
           "output": job_id + "_result.png"}
    (inbox / (job_id + ".json")).write_text(json.dumps(job, indent=2))
    print(f"queued {job_id}: {dest.name} -> outbox/{job['output']}")
if __name__ == "__main__":
    raise SystemExit(main())
