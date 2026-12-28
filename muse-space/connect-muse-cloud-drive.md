# Connect Muse Cloud Drive to the RawTherapee Batch Editor

These instructions connect this RawTherapee Batch Editor to a Muse
Cloud Drive so you can import photos from it and save edited exports
back into it. They are written for you and for your Muse: you can
paste this whole file into chat and ask Muse to follow it.

## How the connection works (read this first)

- The Cloud Drive and this editor are **separate Muse Spaces**. No
  Space can browse or call another Space's storage directly, so there
  is no live folder picker.
- Instead, transfers run **through your Muse**: when you tap
  "Upload from Muse Cloud Drive" or "Save to Muse Cloud Drive" here,
  the editor asks your Muse to carry the files between the two
  Spaces, chunk by chunk, and report back. Progress and the final
  result (how many files, any skipped files or errors) appear in this
  editor next to the import/export controls.
- **Originals are never modified or deleted** in either direction.
  Imports copy files into the editor; exports write new edited copies
  (plus their .pp3 sidecars) into the Drive. If an export name already
  exists in the destination folder, Muse keeps both by adding a
  suffix and notes the rename.
- The Drive's **name is flexible**. It can be called "Muse Cloud
  Drive", "My Photos Drive", or anything else — what matters is that
  the name you enter in this editor matches the Space's display name
  exactly, so Muse can find it.

## Step 1 — Check whether you already have a Cloud Drive Space

Look through your Spaces for a private file-storage / cloud-drive
Space (any name). If you find one, note its exact display name and go
to Step 3. If you are not sure, ask Muse in chat:

> Do I already have a Muse Cloud Drive Space (a private file storage
> Space, under any name)? If yes, tell me its exact name.

## Step 2 — If you don't have one, ask Muse to create it

Ask Muse in chat (rename it if you like — the name is flexible):

> Please create a private Muse Cloud Drive Space for me, named
> "Muse Cloud Drive". It must be private and owner-only, with a real
> backend (its own database and blob storage), chunked upload,
> folders, search, trash, and file previews. No unauthenticated
> public URL, and no sending my files to third parties.

Wait until the Space exists and you can open it and upload a test
file. Then create two folders in it (names are flexible too, these
are the defaults this editor suggests):

- `RawTherapee Test` — originals you want to edit, with an optional
  `Profiles` subfolder for .pp3 processing profiles.
- `Edited` — where edited copies will be saved. (Muse
  creates the destination folder on export if it is missing.)

## Step 3 — Enter the connection in this editor

1. In the File Browser tab, tap **Add photos** and choose
   **Upload from Muse Cloud Drive** (the fourth option), or open
   **Connect Muse Cloud Drive** for these instructions.
2. Enter the Drive's exact display name (default: "Muse Cloud Drive"),
   the source folder to import from (default: "RawTherapee Test"),
   and confirm. The editor remembers these for next time.
3. For exports, the Queue tab's **Save to Muse Cloud Drive** controls
   take the same Drive name plus a destination folder (default:
   "Edited"; the queue template `%p1/converted` also works
   as a folder path).

## Step 4 — Import photos from the Drive

1. Put originals in the import folder in your Cloud Drive
   (RAW such as ARW/DNG, JPEG, TIFF, or PNG; .pp3 profiles go in the
   folder or its `Profiles` subfolder; DCP/ICC/HaldCLUT reference
   files are imported too).
2. Here: **Add photos → Upload from Muse Cloud Drive → Start
   import**. Muse lists the folder, carries each file over in ~1 MB
   chunks, and the photos appear in the File Browser grid when it
   finishes. The job status line shows pending → done/failed with a
   detail note (counts, skipped files, errors).
3. HEIC/HEIF files are skipped and noted: RawTherapee cannot develop
   them. Convert to JPEG/TIFF first, or import the RAW file.

## Step 5 — Save edited exports into the Drive

1. Approve photos, queue exports in the Queue tab, and wait for them
   to finish. JPEG exports are the reliable path.
2. In the Exports list, tap **Save to Muse Cloud Drive** on one
   export, or **Save all exports to Muse Cloud Drive** for the whole
   list. Check the Drive name and destination folder, then confirm.
   Edited copies and their merged .pp3 sidecars are staged here and
   Muse writes them into the destination folder, creating it if
   needed and never overwriting originals.
3. Size limit: each file sent through the bridge must be **4 MB or
   smaller** (the transport limit; full-res 16-bit TIFF exports
   usually exceed it and are refused with an explicit message). For
   the Drive, export JPEG; keep TIFF masters via ZIP download.

## Privacy boundaries

- Both Spaces are private and owner-only; the bridge only runs when
  you start an import/export here, and each job uses a one-time token
  that stops working when the job completes.
- Files move only between your two Spaces, carried by your Muse.
  Nothing is uploaded to a third party and no public link is created.
- Deleting a photo or export in this editor never deletes anything in
  the Cloud Drive, and vice versa.

## Troubleshooting

- **"No Cloud Drive Space found" / import fails immediately** — the
  Drive name entered here does not match any of your Spaces. Check
  the exact display name (Step 1), fix it in the import dialog, and
  retry. If you truly have no Drive yet, do Step 2 first.
- **Import finishes with 0 files** — the source folder (and its
  `Profiles` subfolder) was empty, or the folder name differs from
  what you entered. Open the Drive, confirm the folder name and that
  the files are really in it, then retry.
- **A file was skipped** — the detail note says why: HEIC/HEIF and
  other unsupported types are skipped, as are files whose transfer
  was incomplete. Convert HEIC to JPEG/TIFF or use the RAW original.
- **Export refused as too large** — that file is over the 4 MB bridge
  limit (typical for 16-bit TIFF). Re-export as JPEG for the Drive,
  or use ZIP download for the TIFF master.
- **Job stuck on pending** — Muse is still carrying files (large
  RAW files take a while at ~1 MB per chunk). Leave it; the status
  updates here automatically. If it ends as failed, the detail note
  gives the reason — fix that and start the import/export again.
- **Name mismatch after renaming the Drive** — update the Drive name
  in the import dialog (and the Queue tab export controls); the
  editor remembers the new name from then on.
