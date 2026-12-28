# Space integration spec: Local GPU routing in RawTherapee Batch Editor

For artifact builder. Existing AI mode: 15 scenarios, agent cloud jobs,
diff check, compact banner, compare slider. Add Local GPU as routing,
not a new editor.

## UI
- AI mode: segmented control Cloud | Local GPU (persist per user).
  Local GPU disabled with hint when heartbeat stale >2min or comfy_ok
  false: "Desktop GPU offline — start ComfyUI + watcher".
- Scenario routing: flux-kontext scenarios (architecture, custom,
  restaurant, food, wine, sky, low-light, landmark, Instagram, vintage,
  B&W, beauty) -> local when selected; remove-people -> lama/sdxl local;
  add-text stays deterministic in-app; muse-avatars-dining cloud-only
  (disable Local GPU for it, explain identity fidelity).
- Banner states reuse existing: queued (waiting transport), running
  (heartbeat current_job = id), done View result, failed reason+Retry.

## Actions (server)
- startLocalAiEdit(photoId, scenario, strength, text): render/select
  derivative <=1536px, create aiJob {engine:"local-gpu", status:"queued"},
  emit job package {id, scenario mapped, input, mask?, prompt built by
  existing scenario templates, seed, steps, output:"<name>_ai-<scenario>.jpg"}
  to bridge outbox-for-desktop (Cloud Drive GPU Bridge/inbox via existing
  bridge carry, or downloadable package fallback).
- pollLocalAiJobs(): read transported-back outbox status/heartbeat;
  on status ok, ingest output file as new photo (label AI · scenario ·
  Local GPU), run existing diff check, link sourcePhotoId for compare;
  on ok=false, banner with error, no photo added.
- getGpuHeartbeat(): {online, comfyOk, currentJob, ageSeconds} for UI.
- Retry re-emits same job id with seed+1 option; cancel marks job
  cancelled locally (desktop may still finish; ignore late result).

## Transport phase 1 (no Tailscale yet)
Reuse Cloud Drive bridge carry: Space -> Cloud Drive "GPU Bridge/inbox",
Muse/owner syncs desktop inbox; desktop outbox -> Cloud Drive
"GPU Bridge/outbox" -> Space ingest. Heartbeat file synced same way.
Phase 2: Syncthing/QSync folder or Tailscale narrow proxy; actions unchanged.

## Acceptance
- Offline desktop: toggle disabled/hint, no job silently lost.
- Online: align-tables job round-trips, result in compare vs source,
  original untouched, status/banner accurate, diff gate applies.
- Cloud path unchanged when Cloud selected.
