# Source export — RawTherapee Batch Editor (Muse Space)

Complete application source of the `rawtherapee-batch-editor` Muse Space,
exported 2026-12-28 for commit to `firebird1919/rawtherapee` (branch `dev`)
under `muse-space/app/`. Earlier checkpoints committed only the README,
setup guide, profiles, and calibration TIFF — no app code. This export
closes that gap: every code file introduced or fixed through the AI-mode /
compare-slider / avatar-dining checkpoint is here.

## Included (tree preserved)

- `client/` — React client: `build.mjs`, `index.html`, `tsconfig.json`,
  `src/` (App, AI mode, Cloud Drive picker, compare slider, drive listing,
  edit history, optimal edit, theme).
- `server/` — `tsconfig.json`, `src/` (actions, AI scenarios, DCP catalogue,
  privileged engine handler, Drizzle schema, seed profiles).
- `drizzle/` — SQL migrations `0001`–`0006` + `meta/_journal.json`.
- Root config: `package.json`, `bun.lock`, `bunfig.toml`,
  `tsconfig.base.json`, `space.json`.
- `BUILD-ENGINE.md` — how to compile and bundle the RawTherapee engine
  (copied from `rt-engine/BUILD-ENGINE.md` in the Space).

There is no `shared/` directory and no `client/src/assets/` in the Space;
nothing imports them.

## Excluded

- `rt-engine/` binary bundle (~119 MB: `rawtherapee-cli`, runtime libs,
  DCP/ICC profiles, lensfun db, languages) — rebuilt from this fork, see
  `BUILD-ENGINE.md`. Only its build doc is included.
- `node_modules/`, `client/dist/`, `server/dist/`, `.space-build*/`,
  `audits/`, `.harness/`, tsbuildinfo — build output / tooling state.
- `app.db`, `app.db-wal`, `app.db-shm`, `blobs/` — the owner's live data:
  photos, exports, staging chunks, bridge jobs. Never commit these.
- `DATA-PLAN.md`, `AGENTS.md`, `icon.webp` — Space-local metadata.
- No secrets, tokens, or credentials exist in the source (see scan below).

## Rebuild notes

1. Engine: follow `BUILD-ENGINE.md` — relocatable `BUILD_BUNDLE` build of
   this fork's `dev` branch, assembled as `rt-engine/` beside the app
   (`rawtherapee-cli` + share data + `lib/` + `lensfun/`). The Space's
   privileged handler invokes that CLI as a separate tool; no rtengine
   code is linked into the app. Desktop RawTherapee 5.12 uses the same
   PP3 profiles interchangeably.
2. App: a TypeScript Muse Space (React client + typed server actions +
   Drizzle/SQLite). `package.json` scripts typecheck and build client and
   server with Bun; `@hatch/space-sdk` comes from the Muse runtime, so a
   standalone build outside Muse needs that SDK supplied.
3. Data: a fresh install starts empty; migrations in `drizzle/` create the
   schema. Photos, PP3 profiles, and DCP/ICC/HaldCLUT reference files are
   user uploads stored as blobs, not source.

## Leak scan (2026-12-28)

Scanned the exported tree for credential patterns (GitHub/OpenAI/AWS
tokens, private keys, bearer tokens, password/api-key/token assignments),
email addresses, and health/financial data: **none found**.

Known intentional references (functional, already documented in the
README/guide): Muse avatar reference paths (`~/workspace/avatars/`,
`~/workspace/muse-avatar-refs/*.jpg` — files themselves not included),
Muse names in the avatar-dining scenario prompts, and the owner's Windows
profile paths embedded in the seed PP3 profiles in
`server/src/seedProfiles.ts` (same profiles as `muse-space/profiles/`;
render-time copies are path-remapped to uploaded reference files).
