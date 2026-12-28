# Security

- **Localhost only.** ComfyUI (8188) and IOPaint (8080) bind to
  127.0.0.1 by default. Keep it that way. Never port-forward them,
  never launch ComfyUI with `--listen 0.0.0.0` on a shared network:
  ComfyUI has no authentication and custom nodes execute arbitrary
  code — anyone who can reach the port owns the machine.
- **Custom nodes are code.** Install only from sources you trust
  (ComfyUI-GGUF by city96 here). Review before adding more.
- **Models are data, mostly.** Prefer `.safetensors`/`.gguf` over
  `.ckpt`/pickle formats, which can carry executable payloads.
- **Bridge folder** contains your photos and prompts. Keep inbox/outbox
  on a local disk, not a public share. Job JSON has no secrets; don't
  put API keys in it.
- **Later, if remote access is wanted:** Tailscale (private tailnet,
  ACLs) to reach the desktop from Muse/phone — never a public tunnel
  or router port-forward. Revisit auth before enabling.
- FLUX dev weights: non-commercial license terms; personal use here.
