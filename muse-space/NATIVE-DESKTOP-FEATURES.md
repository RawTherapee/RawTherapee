# Native desktop features — compare slider + Local GPU panel

Plan for adding two Muse Space features natively to desktop RawTherapee
(fork `firebird1919/rawtherapee`, dev `ed85e66`): (1) before/after compare
slider over the editor preview, (2) Local GPU panel submitting to the
ComfyUI watcher inbox. Verified against the local clone
`~/workspace/rawtherapee-spike/rawtherapee-fork/` (rtgui/) and
`muse-space/desktop-gpu/bridge/{watcher,make-job}.py`. No C++ changed yet.

## What already exists (verified in code)

### Before/after: side-by-side, not a slider
- Toolbar toggle `beforeAfter` created in `rtgui/editorpanel.cc:771`
  (icon `beforeafter`, tooltip `MAIN_TOOLTIP_TOGGLE`, shortcut Shift-b),
  wired at `editorpanel.cc:1082` to `EditorPanel::beforeAfterToggled()`
  (`editorpanel.cc:2516`).
- Toggling builds a **second full pipeline**: reloads the source file via
  `rtengine::InitialImage::load`, creates `beforeIarea` (new
  `ImageAreaPanel`), `beforePreviewHandler`, and a second
  `rtengine::StagedImageProcessor` (`beforeIpc`, preview scale 10), then
  packs before/after side by side in `beforeAfterBox`
  (`editorpanel.cc:865`, `2590`). "Before" params come from History's
  before-line (`history->getBeforeLineParams`, lockable via `tbBeforeLock`).
- Views stay in sync: `ImageArea::iLinkedImageArea` (`rtgui/imagearea.h`),
  `ImageArea::syncBeforeAfterViews()` (`imagearea.cc:733`),
  `ImageAreaPanel::setBeforeAfterViews/syncBeforeAfterViews`
  (`rtgui/imageareapanel.cc:47,59`); `CropWindow` calls sync on pan/zoom
  (`cropwindow.cc:2850`).
- So both rendered images already exist in-process when before/after is on.
  A wipe slider is a compositing change, not a new render pipeline.

### Editor preview canvas
- `rtgui/imagearea.h`: `ImageArea : Gtk::DrawingArea` owns
  `mainCropWindow` + `cropWins` list, `PreviewHandler*`, `ipc`
  (StagedImageProcessor). `ImageArea::on_draw` (`imagearea.cc:252`) calls
  `mainCropWindow->expose(cr)` then draws detail windows.
- `rtgui/cropwindow.h`: `CropWindow` (CropDisplayHandler/EditCoordSystem)
  does actual image painting, pan/zoom, crop guides, color pickers.
- `rtgui/previewhandler.h`: `PreviewHandler : rtengine::PreviewImageListener`
  holds the current `IImage8*` preview + crop params; the before pipeline
  has its own handler, so before/after pixels are separately accessible.
- Mouse: `ImageArea::on_motion_notify_event/on_button_press_event`
  route to crop windows / tool modes (`rtgui/toolenum.h` ToolMode:
  hand, spot WB, crop, straighten, picker, perspective). A slider handle
  must claim drags only near the divider, else fall through.

### Tool panels / tabs
- `rtgui/toolpanelcoord.h`: `ToolPanelCoordinator` owns every tool
  (`tools/*.h`, ~60 panels), the tab `ToolVBox`s (favorite/exposure/
  details/color/transform/raw/advanced/locallab), `toolPanels` vector,
  `expanderToToolPanelMap`. Panels derive from `ToolPanel` /
  `FoldableToolPanel` (`rtgui/toolpanel.h:76,165`); construction and
  tab assignment happen in `toolpanelcoord.cc`. Adding a panel = new
  class in `rtgui/tools/`, member + construction + pack into a tab
  (or new tab `ToolVBox` + icon), CMake source entry
  (`rtgui/CMakeLists.txt` lists sources explicitly, e.g. line 138),
  language keys in `rtdata/languages/default`.
- Most tools are ProcParams editors (listener plumbing). A GPU panel is
  **not** a params editor — it needs none of that; simplest is a plain
  `Gtk::Box` expander packed into an existing tab, avoiding
  ToolPanelListener/paramsedited machinery entirely.

### Preferences / options
- `rtgui/options.h`: `Options` struct persisted to the user options file
  (keyfile); e.g. `externalEditors`/`externalEditorIndex` (line 295)
  with UI in `rtgui/externaleditorpreferences.{cc,h}` — the pattern to
  copy for inbox/outbox folder settings. (No `preferences.cc` in this
  tree — dialog assembly lives elsewhere; locate hook when implementing,
  phase 1 puts folder pickers in the panel itself.)

### Exporting a derivative (GPU input)
- `EditorPanel::idle_saveImage` (`editorpanel.cc:2022`) + async
  `rtengine::processImage(job, …)` via `ProgressConnector`
  (`editorpanel.cc:2189,2246,2291`) is the existing full-res export path
  (also cached-export members in `editorpanel.h:261`). GPU panel reuses
  this to render current params to a JPEG in the inbox — no new engine
  work. Phase 1 may cap long edge (resize params copy) to ~1280–2048px
  to match Space behavior and Kontext working resolution.

### Watcher job format (desktop-gpu/bridge)
- `make-job.py`: copies photo to `inbox/<id><ext>`, writes
  `inbox/<id>.json`:
  `{"id":"job-YYYYMMDD-HHMMSS","scenario":"flux-kontext","input":"<id>.jpg","prompt":"…","seed":42,"steps":20,"output":"<id>_result.png"}`
- `watcher.py`: scenarios `flux-kontext`, `flux-kontext-q6`,
  `flux-kontext-q4`, `sdxl-inpaint`, `lama-removal` (WORKFLOWS, line 27);
  optional `mask`, `negative_prompt`, `strength` (default 0.85);
  claims job (`.processing`), writes `outbox/<output>` +
  `outbox/<id>.status.json` `{id,scenario,ok,output,seed,prompt,finished_at,seconds,attempts}`
  or `{id,ok:false,error}`; `outbox/heartbeat.json`
  `{state:idle|running,current,comfy_ok,…}` (`watcher.py:47`).
- Native panel only needs: write derivative + job JSON to inbox
  (atomic: write `.tmp`, rename), poll `outbox/<id>.status.json` +
  `heartbeat.json` on a Glib timeout, open result image.

## Phase 1 design (minimal patches)

### 1a. Compare slider (wipe) — reuse before pipeline
- Add mode to existing toggle: third state or separate toolbar toggle
  "Compare slider" beside `beforeAfter` (`editorpanel.cc:771` area).
  When on: run same setup as `beforeAfterToggled` (beforeIpc etc.) but
  do **not** pack `beforeBox`; instead set a flag + divider fraction
  (default 0.5) on the main `ImageArea`.
- Painting: in `ImageArea::on_draw` (`imagearea.cc:252`), after
  `mainCropWindow->expose(cr)`, if compare active: clip Cairo context to
  left of divider, paint before image at identical pan/zoom (before
  CropWindow's expose with same transform — views already synced via
  `iLinkedImageArea`), restore, draw divider line + handle + Before/After
  labels. Exact transform reuse is the main fiddly bit: before/after
  CropWindows share scroll/zoom through sync, so painting before surface
  with after geometry should align; verify at 100% and fit-zoom.
- Input: in `on_button_press_event/on_motion_notify_event`, if press
  within ~8px of divider, capture drag → update fraction → queue_draw;
  else existing behavior. Keyboard: `[`/`]` nudge, double-click divider
  recenters. Hold-to-peek optional later.
- Files touched: `rtgui/editorpanel.{cc,h}`, `rtgui/imagearea.{cc,h}`,
  maybe `rtgui/cropwindow.{cc,h}` (expose-to-context helper), language
  keys. No rtengine changes.

### 1b. Local GPU panel
- New `rtgui/tools/localgpu.{cc,h}`: plain expander panel (not a
  ProcParams tool) packed by `ToolPanelCoordinator` into e.g. Advanced
  tab first; promote to own tab in phase 2 if it earns it.
- Widgets (minimal text, per owner UI preference): scenario dropdown
  (Kontext Q6/Q4, SDXL inpaint later), prompt entry, seed + steps
  spinbuttons, strength slider, **Send to Local GPU** button, status
  line (one line: heartbeat state / queued / running elapsed / done /
  error), **Open result** button (enabled on success; opens result in
  editor as new image or external viewer — decide at build time).
- Settings: inbox/outbox paths in `Options` (new fields + load/save in
  `options.cc`), folder pickers in panel itself first (skip Preferences
  dialog in phase 1; add later following externaleditorpreferences).
- Submit: render derivative via existing processImage path to
  `inbox/<id>.jpg` (id `job-YYYYMMDD-HHMMSS`, collision-suffix),
  write job JSON atomically. Never modify source/PP3.
- Poll: `Glib::signal_timeout` 2s while job active: read
  `heartbeat.json` (stale >2min or comfy_ok false → "watcher offline"
  status, disable Send with reason — never silent) and
  `<id>.status.json`; on ok → status done + Open result; on error →
  show error text, offer Retry (seed+1, new id).
- JSON: hand-write the fixed-shape job file (escape prompt string);
  parse status/heartbeat with a tiny tolerant extractor or vendored
  single-header parser — check what rtengine already bundles before
  adding a dependency (no new deps preferred).
- Files touched: new `rtgui/tools/localgpu.{cc,h}`,
  `rtgui/toolpanelcoord.{cc,h}` (member+pack), `rtgui/options.{cc,h}`,
  `rtgui/CMakeLists.txt`, `rtdata/languages/default`.

## Build / test route
- Linux GUI build on this VM is heavy (GTKmm dev deps, ~200 GUI objects;
  CLI-only spike took 8.3 min for rtengine+cli). Possible but slow;
  use only for compile-checking touched files if deps install cleanly.
- Real test = Windows CI artifact (`windows-build.yml`, MSYS2 UCRT64 +
  Inno Setup): push patch to dev (paths-ignore excludes muse-space/**,
  so C++ pushes trigger build), owner downloads portable zip, runs
  side-by-side vs 5.12, tests slider + one GPU job end-to-end with
  watcher running. Iterate per screenshot, one change at a time.
- Keep patches on dev in small commits; upstream merge conflicts are
  owner's call (fork is personal; muse-space/ already diverges).

## Risks
- Divider painting alignment under pan/zoom/HiDPI device scale
  (`backBufferDeviceScale`, cropHandler device scale) — main technical
  risk; mitigate by painting before surface through its own CropWindow
  expose with clipped context rather than manual transform math.
- Drag capture vs hand-tool/crop interactions; claim only near divider.
- Second pipeline memory: already paid by existing before/after.
- Windows path handling (unicode, spaces) for inbox/outbox; use
  Glib::ustring/Gio file APIs, test with owner's QNAS paths.
- Watcher offline/stale heartbeat must be explicit in UI, never a
  silent no-op (owner rule).
- GPL-3.0: native code in fork is fine (same license); keep Muse
  Space code separate as today.

## Effort estimate
- Phase 1a compare slider: ~1 focused session to patch + 1–2 CI
  iterations for alignment/input polish.
- Phase 1b GPU panel: ~1–2 sessions (panel+options+submit+poll),
  +1 CI iteration end-to-end with watcher.
- Phase 2 (own tab, Preferences section, mask painting for
  sdxl-inpaint/lama, result auto-open in compare view, batch queue
  integration): separate estimate after phase 1 proves out.

## Order of work
1. Windows CI green + side-by-side install verified (in flight).
2. Phase 1a slider (self-contained, no watcher dependency).
3. Phase 1b GPU panel.
4. Phase 2 items by owner priority.
