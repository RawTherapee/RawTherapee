# Windows build from this fork

Goal: offline desktop RawTherapee from `firebird1919/rawtherapee` dev,
PP3 interchange with Muse Space optimal-edit exports and desktop 5.12.
Muse provides the initial PP3; batch apply + ComfyUI effects stay local.

## Get a build

1. GitHub repo -> **Actions** -> **Windows Build (fork)**.
2. **Run workflow** on `dev` (or push a tag `win-YYYYMMDD`).
   Ordinary `muse-space/**` commits do not trigger a build.
3. When green, open the run -> **Artifacts**:
   - `RawTherapee_dev_..._win64_x86_64_release` — portable folder zip.
     Unzip anywhere, run `rawtherapee.exe`. No install, easy rollback.
   - `...-installer` — Inno Setup `.exe` installer.
4. Artifacts expire after 30 days; re-run workflow for a fresh build.

## Verify PP3 interchange vs 5.12 (do once per build)

1. Pick one ARW + one Brighten PP3 (e.g.
   `Brighten_More_Plus_Shadow_HaldClut_Vignete_Lab_Leica_Profile.pp3`;
   Sony files: layer Sony ZV-E10 DCP, Leica DCP renders B/W on Sony).
2. Export JPEG in 5.12 and in fork build, same PP3, same queue settings
   (template `%p1/converted/%f`, TIFF 16-bit or JPEG q92).
3. Compare visually + dimensions; note any parameter that renders
   differently (version skew) instead of silently re-tuning.
4. Load a Space-exported `*_muse-optimal.pp3` in the fork build;
   confirm tools populate and preview matches Space fast preview.

## Caveats

- **Unsigned binary:** Windows SmartScreen will warn on first run
  ("More info" -> "Run anyway"). Expected for fork CI builds; only
  download artifacts from your own repo's Actions runs.
- **dev vs 5.12:** fork tracks upstream dev (newer than 5.12).
  New tools/parameters may not round-trip to 5.12; PP3s authored in
  dev can lose unknown keys in 5.12. Keep 5.12 installed side by side
  until a build passes the PP3 check above.
- Upstream also ships `.github/workflows/windows.yml` (full matrix +
  nightly release publishing). This fork workflow is the trimmed
  x86_64 Release artifact build; do not enable both on dev pushes
  unless duplicate builds are acceptable — consider disabling the
  upstream workflow in Actions settings if it triggers on fork pushes.
- Build time is a full C++/GTK compile on a Windows runner; expect
  tens of minutes, not the ~8 min Linux CLI-only spike.
