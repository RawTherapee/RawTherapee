# Bridge architecture: RawTherapee Space -> desktop GPU -> compare

Goal: owner interacts only with RawTherapee (Muse Space or desktop
5.12). ComfyUI runs in background on the Alienware RTX 5060 8 GB.
No desktop RawTherapee rebuild is needed (see PP3 contract below).

```
RawTherapee Space (AI mode, Local GPU)
  -> job package: <id>.json + input derivative (+ mask)
  -> transport (watched folder)
  -> desktop bridge/watcher.py  (inbox/ -> claim -> run -> outbox/)
  -> ComfyUI http://127.0.0.1:8188  (localhost only)
  -> outbox/<output> + <id>.status.json + heartbeat.json
  -> transport back
  -> Space ingests result as AI-labelled photo, compare slider vs source
```

## Job package
JSON schema: see bridge/example-job.json. Fields: id, scenario
(flux-kontext|sdxl-inpaint|lama-removal), input filename beside JSON,
optional mask (white=edit), prompt, negative_prompt, strength, seed,
steps, output. Input is a rendered derivative (1024-1536px long edge
recommended), never RAW. Write input/mask first, job JSON last
(atomic rename .tmp -> .json) so watcher never sees a partial package.

## Watcher lifecycle (v2)
- Poll inbox every 3s (--interval). Claim by rename to
  <name>.json.processing; stale claims recovered on next scan.
- Heartbeat: outbox/heartbeat.json each scan + job start/finish:
  ts, state idle|running, current_job, comfy_ok (GET /system_stats), pid.
  Space/desktop can show "GPU online/offline" from heartbeat age.
- Retries: --max-attempts (default 2) for transient errors, 5s backoff;
  validation errors (bad scenario/missing input) fail immediately.
- Status: outbox/<id>.status.json written atomically: ok, output,
  seed, prompt, attempts, seconds, finished_at; or ok=false + error.
- Log: bridge.log beside package + console, timestamped.
- Job file ends in inbox/done/ or inbox/failed/. Failures never kill loop.
- --once single scan; --selftest mock ComfyUI, no GPU needed.

## Transport options (pick one; watcher unchanged)
1. Muse Cloud Drive (manual/semi-auto): Space exports job package to
   Cloud Drive folder "GPU Bridge/inbox"; owner/Muse syncs to desktop
   inbox; results uploaded back from outbox. Private, no new software,
   not real-time.
2. Syncthing / QSync (recommended watched folder): sync desktop
   inbox+outbox with a folder Muse can reach. Near-real-time, LAN/private.
   Exclude *.processing from sync if tool allows; heartbeat syncs too.
3. Tailscale (later): desktop watcher/ComfyUI reachable over tailnet
   only. Still bind ComfyUI localhost and proxy narrowly; never expose
   8188 publicly (no auth, custom nodes = arbitrary code). See SECURITY.md.

## Security
ComfyUI + watcher localhost only; no firewall/port-forward changes;
install-bridge.ps1 needs no admin. Job JSON is data, not code: watcher
only runs fixed workflow templates by scenario name. Treat synced
inbox as trusted-owner-only; anyone who can write inbox can queue GPU jobs.

## PP3 contract: why no desktop RawTherapee rebuild
Desktop RawTherapee 5.12 (Windows) and Space engine (owner fork dev)
interchange PP3 profiles; that is the integration contract. AI bridge
consumes rendered derivatives + prompt/mask and returns derivatives;
it does not link into RawTherapee. Rebuilding desktop RT from fork is
optional version-parity, not required for seamless bridge. If a PP3
parameter renders differently between 5.12 and fork, note version skew.
