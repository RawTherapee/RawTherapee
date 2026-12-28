# RawTherapee Batch Editor as a Muse Space — install guide for another Muse

Written for Noor (and any other Muse) installing this on a different Muse
account, using the same Muse Cloud Drive environment design. Everything here
was built and verified on Jeng's account on 2026-12-27; timings and limits are
measured, not estimated.

## What you are building

Two private, owner-only Muse Spaces that work together:

1. **Muse Cloud Drive** — storage/DAM: originals, PP3 sidecars, exports.
   Real backend (app-private blob storage + SQLite), chunked upload, folders,
   search, trash, previews, ZIP. Private only: no unauthenticated public URL,
   no files to third-party services, no simulated features.
2. **RawTherapee Batch Editor** — a web UI modeled on desktop RawTherapee
   5.12 (dark-grey layout, File Browser / Queue / Editor tabs, Processing
   Profiles panel, Exposure tools, History, filmstrip) whose backend runs the
   real RawTherapee engine headlessly via `rawtherapee-cli` compiled from this
   fork (`dev` branch).

The GTK desktop GUI cannot run inside a Space web view. The engine can: the
Space backend runs on the same Ubuntu VM, so a compiled `rawtherapee-cli`
invoked by a privileged handler is "RawTherapee in a Space" minus the GTK
window. Do not attempt VNC/noVNC embedding; the iPhone UX is poor.

## Engine: compile and bundle

- Clone this fork, `dev` branch. Verified at commit
  `ed85e6628fdc7a7ef305cb8c32c7075f70111abf` (reports
  `RawTherapee, version ed85e66`).
- There is no GUI-off CMake option; GTKmm dev packages are required at
  configure time, but building only the `rth-cli` target compiles rtengine +
  the CLI sources + bundled LibRaw/fmt/klt and skips ~200 GUI sources.
  Measured: configure ~11 s once deps exist, compile ~8.3 min at `-j2`,
  no OOM on a 4-core / ~8 GiB VM. `cmake --install` fails expecting the GUI
  binary; assemble the install tree manually: `bin/rawtherapee-cli`
  (~11.5 MB) + `share/rawtherapee/` data.
- **Bundle the engine inside the Space** (e.g. `rt-engine/`, ~119 MB,
  relocatable BUILD_BUNDLE). Critical lesson: the Space privileged filesystem
  cannot see `~/workspace/...` paths — a first version pointing at a workspace
  binary failed in production with "Engine binary not found" while the binary
  ran fine on the VM. The Space directory is read-only to the handler; work
  files go to temp storage, originals stay durable in blobs/DB.
- Engine `HOME` must be a writable temp dir.
- Home directory persists across VM replacement; system libraries and
  symlinks do not. Bundle libs or keep a reproducible rebuild pinned to the
  fork commit. Compile DATADIR into the bundle prefix so no
  `/usr/share/rawtherapee` symlink is needed.
- GPL-3.0: invoke the unmodified separate binary; do not copy/link rtengine
  into other distributed code. Keep this fork separate from private app repos.

## The transport lessons (do not relearn these)

1. **Never ship a whole original through one privileged engine call.**
   A 9.2 MB JPEG as ~12.2 MB base64 reset the connection
   (`read ECONNRESET`) on every preview, while health checks and small smoke
   renders passed. Fix: only photo/reference IDs and PP3 layers cross the
   transport; the engine handler materializes the original plus referenced
   DCP/ICC/HaldCLUT files directly from their durable DB chunks (read-only
   `node:sqlite` access to the app DB works from the handler), path-remaps
   layer copies, and returns only the bounded output.
2. **Each privileged call runs in an isolated filesystem sandbox.** Split
   transfers (stage chunks in one call, assemble in the next) always see an
   empty work dir — this caused "Expected 1 chunks, found 0" for reference
   uploads. Every engine operation must be self-contained in one call.
3. **Render outputs over ~4 MB cannot return through the transport**
   (full-res TIFF 16-bit exports). Fail with an explicit size message, never
   a connection reset. Previews and smaller JPEG exports are unaffected.
   Large-TIFF export needs a chunked/ZIP path — known open item.
4. **Fast previews:** cache a 1280 px working copy per photo (neutral develop,
   fast demosaic for RAW, ~173 KB for a 24 MP JPEG), generated once and
   reused for every profile/slider preview. Measured on a 24 MP photo with a
   heavy profile: 8–10 s full-res preview → ~1.8 s cached working-copy
   render, mean luma 0.300 vs 0.298 full-quality. Exports and cropped
   recipes still render full-res exact. Label fast previews approximate for
   sharpening / noise reduction / wavelet detail, as desktop does.
5. **UI stability:** status text, rendering indicators, buttons, History
   rows, and tab badges must occupy fixed-height/fixed-width slots, panels
   reserve a stable scrollbar gutter, and the canvas image must not remount
   between renders — otherwise the Processing Profiles panel jumps up and
   down while dragging Exposure compensation.
6. Selecting a Processing Profile must immediately save the recipe and queue
   a preview render (desktop behavior), with a rendering indicator; slider
   changes save and re-render after a short debounce. Undo/redo buttons
   (Ctrl+Z / Ctrl+Shift+Z) step through recipe states — one step per profile
   change or slider drag — so edits can be compared.

## Cloud Drive integration

A separate Space **cannot browse Muse Cloud Drive directly**; there is no
cross-Space file access. The working design is a bridge: Muse carries files
between the two apps through token-authorized staging actions
(import from a Cloud Drive folder such as `RawTherapee Test`, with a
`Profiles` subfolder for PP3s; export edited copies back to an `Edited`
subfolder). State this limit honestly in the UI. Originals are never
modified; edited versions are separate copies with merged PP3 sidecars
(`-O` output) for provenance.

## Profiles and calibration files in this folder

`profiles/` — Jeng's five Brighten profiles, byte-exact originals
(SHA-256 in `SHA256SUMS`):

- `Brighten.pp3` — partial profile (AppVersion 4.2.1174): exposure curve,
  HLRecovery Blend, Wavelet.
- `Brighten_HaldClut_Vignete_Lab.pp3` — full profile (5.9), embedded input
  profile, ProPhoto working, RTv4_sRGB output.
- `Brighten_HaldClut_Vignete_Lab_Leica_Profile.pp3` — adds Leica D-Lux 7 DCP
  input profile + HaldCLUT.
- `Brighten_More_HaldClut_Vignete_Lab_Leica_Profile.pp3` — Exposure
  Compensation +0.82.
- `Brighten_More_Plus_Shadow_HaldClut_Vignete_Lab_Leica_Profile.pp3` —
  Exposure Compensation +1.86, shadow lift.

`calibration/Hald_CLUT_Identity_12.tif` — identity HaldCLUT level 12
(1728×1728) referenced by the Leica profiles as `ClutFilename`.

Import rules that worked: profiles are **immutable originals**; edits create
versioned copies; external references (DCP/ICC/HaldCLUT) are detected,
stored in a reference library, and path-remapped only on layer copies at
render time, never in the original. Renders report "References applied: …"
or name missing references — fallback is never silent.

**DCP camera profiles are not in this repo** (Adobe-licensed; bring your
own). The Leica profiles reference
`Leica D-Lux 7 Adobe_Standard.dcp` by a Windows path
(`C:\Users\fireb\Documents_QNAS\Camera_Profiles\...`) — that path is part of
the original PP3; the app remaps it to the stored reference at render time.
Upload the DCP matching the camera into the reference library.

**Camera-matching warning, verified:** applying a Leica-DCP profile to a
Sony ZV-E10 ARW produced a bright black-and-white image (DCP mismatch, not
the B&W tool). For Sony files, layer a Sony ZV-E10 DCP `InputProfile` over
the Brighten profile; color is then correct. Always match the DCP to the
camera that shot the file.

## Queue defaults (match Jeng's desktop)

- Output template `%p1/converted/%f`
- TIFF 16-bit uncompressed (mind the 4 MB transport limit above; JPEG for
  large exports until chunked export exists)
- Save processing parameters with image; Auto-start on
- One render at a time, async queue with cancellation. Full-res ARW renders
  measured 9–46 s depending on profile; previews use the working copy.

## Verification checklist before calling it installed

1. Engine health action returns ok, version `ed85e66`, from the in-Space
   bundle path — through the published action, not a direct handler test.
   (Testing the handler directly missed the production path failure twice.)
2. Upload a real ~9 MB JPEG; before/after previews render (no ECONNRESET).
3. Select `Brighten_More_Plus_Shadow...`; image visibly brightens, tools show
   Exposure +1.86 / Lightness −3 / Black −7500 / Shadows 24, references
   applied (Leica DCP + HaldCLUT), none missing.
4. Second profile/slider preview ≈1–2 s from cached working copy.
5. Drag Exposure compensation: panel does not jump.
6. Undo/redo steps back and forth through edits with re-render.
7. Real ARW (e.g. Sony ZV-E10, 6016×4016) renders full-res with
   camera-matched DCP; EXIF partially retained (Make/Model/DateTime/ISO/
   focal/lens/exposure; Software rewritten to RawTherapee).
8. Bridge round-trip: import from Cloud Drive folder, export edited copy +
   sidecar back, originals untouched.
9. Owner-only gate verified; nothing public, no third-party file transfer.

## Privacy boundaries

Private owner-only Spaces; photos and profiles never leave the account
except what the owner explicitly commits (like this folder). No simulated
features, no fake data; environment limits disclosed in the UI, not faked
around.

## Connecting Muse Cloud Drive (import + export)

The editor now surfaces Cloud Drive as a first-class source and destination:

- **Add photos** is one tap to the native iOS sheet (Photo Library /
  Take Photo / Choose Files). The fourth source is set aside as a separate
  **Muse Cloud Drive** button beside it, opening a simplified Browse popup: Muse lists the Drive tree,
  check files/folders, Import selected; export destination browsable too.
- **Queue tab → Save to Muse Cloud Drive** saves edited exports plus merged
  PP3 sidecars into a chosen Drive folder (default `Edited`); files over the
  4 MB bridge limit (full-res TIFF 16-bit) are refused explicitly — export
  JPEG for the Drive, ZIP for TIFF masters.
- The Drive Space **name is flexible**; enter its exact display name in the
  import/export dialogs. If no Cloud Drive Space exists yet, the setup guide
  prompts the user to ask their Muse to create a private owner-only one.

Full step-by-step instructions for other users and their Muse:
[`connect-muse-cloud-drive.md`](connect-muse-cloud-drive.md) — also available
in-app via **Connect Muse Cloud Drive** (Copy Markdown / Download .md) and
from the editor's `getCloudDriveSetupGuide` action.

## Progress checkpoint — 2026-12-27 late evening

Verified with the owner on iPhone:

- Muse: Optimal edit (heuristic analysis, shown reasoning, one undoable
  History step) + Export PP3 for Windows (merged profile, bare DCP/HaldCLUT
  filenames, no Linux paths).
- Muse Cloud Drive browse mimics the iOS photo picker: 3-column thumbnail
  grid, tap/drag multiple selection with check badges, segmented
  Import|Export, X/✓ chrome, breadcrumb navigation, thumbnails in listing.
- Delete obvious everywhere (card trash, Editor Delete photo, multi-select
  delete); duplicate imports (same name+size) skipped and reported.
- Wordy explanatory text removed; one-line status, History collapsed.
- Editor Navigator panel removed; compact histogram in Processing Profiles.

## Progress checkpoint — 2026-12-28 early morning

- AI mode under Muse: Optimal edit: 15 scenarios (beauty portrait,
  remove anonymous people, add text/context, food hero, wine label,
  restaurant ambience, landmark cleanup, sky, low-light, architecture,
  Instagram ready, vintage, B&W, Muse avatars dining, custom), strength
  selector, agent job, diff verification with retry + honest no-change
  failure, compact status banner with Retry/View result.
- Muse avatars dining uses avatar reference files (owner mosaic +
  ~/workspace/muse-avatar-refs/ xiaoxiao/minnie/jenglee-muse cropped from
  Muse Network page); no invented strangers, Minnie is a poodle.
- Compare slider in Editor (Before/After wipe, AI pair vs source,
  hold-to-peek), white-screen hardened with error boundary.
- Next: local desktop GPU processing design — same RawTherapee build on
  Muse VM and Windows desktop, local diffusion/inpainting model on
  NVIDIA GPU instead of cloud tokens.
