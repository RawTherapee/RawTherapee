import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const photos = sqliteTable("photos", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  size: integer("size").notNull().default(0),
  blobKey: text("blob_key").notNull(),
  source: text("source").notNull().default("upload"),
  series: text("series").notNull().default(""),
  approved: integer("approved").notNull().default(1),
  tweakExposure: real("tweak_exposure").notNull().default(0),
  tweakTemp: integer("tweak_temp"),
  meanLuma: real("mean_luma"),
  beforeBlobKey: text("before_blob_key"),
  afterBlobKey: text("after_blob_key"),
  afterRecipeHash: text("after_recipe_hash").notNull().default(""),
  inputReady: integer("input_ready").notNull().default(0),
  rank: integer("rank").notNull().default(0),
  colorLabel: text("color_label").notNull().default(""),
  createdAt: integer("created_at").notNull(),
});

export const profiles = sqliteTable("profiles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  pp3: text("pp3").notNull(),
  source: text("source").notNull().default("upload"),
  parentId: text("parent_id"),
  version: integer("version").notNull().default(1),
  isOriginal: integer("is_original").notNull().default(1),
  createdAt: integer("created_at").notNull(),
});

export const renders = sqliteTable("renders", {
  id: text("id").primaryKey(),
  photoId: text("photo_id").notNull(),
  kind: text("kind").notNull(), // preview-before | preview-after | export
  format: text("format").notNull().default("jpeg"),
  quality: integer("quality").notNull().default(92),
  status: text("status").notNull().default("queued"), // queued|running|done|failed|cancelled
  layersJson: text("layers_json").notNull().default("[]"),
  sidecarPp3: text("sidecar_pp3"),
  recipeHash: text("recipe_hash").notNull().default(""),
  detail: text("detail").notNull().default(""),
  ms: integer("ms"),
  createdAt: integer("created_at").notNull(),
  startedAt: integer("started_at"),
  finishedAt: integer("finished_at"),
});

export const exports = sqliteTable("exports", {
  id: text("id").primaryKey(),
  photoId: text("photo_id").notNull(),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  size: integer("size").notNull().default(0),
  blobKey: text("blob_key").notNull(),
  sidecarPp3: text("sidecar_pp3").notNull().default(""),
  createdAt: integer("created_at").notNull(),
});

// Chunked transfer staging: direct uploads, engine-input restores, and the
// Muse bridge to/from Muse Cloud Drive. Rows are deleted once assembled.
export const stagingChunks = sqliteTable("staging_chunks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerKind: text("owner_kind").notNull(),
  ownerId: text("owner_id").notNull(),
  fileName: text("file_name").notNull().default(""),
  mime: text("mime").notNull().default(""),
  idx: integer("idx").notNull(),
  total: integer("total").notNull(),
  data: text("data").notNull(),
});

export const bridgeJobs = sqliteTable("bridge_jobs", {
  id: text("id").primaryKey(),
  token: text("token").notNull(),
  kind: text("kind").notNull(), // import | export | browse
  status: text("status").notNull().default("pending"),
  // Display name of the user's Cloud Drive Space (flexible — any name).
  driveName: text("drive_name").notNull().default("Muse Cloud Drive"),
  folder: text("folder").notNull().default(""),
  detail: text("detail").notNull().default(""),
  // Browse jobs: JSON folder-tree listing Muse wrote back
  // ([{path,name,kind,size,mime}]); empty for import/export jobs.
  listingJson: text("listing_json").notNull().default(""),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// External files PP3 profiles reference by path (camera DCP, ICC, HaldCLUT).
// Uploaded alongside profiles; render-time layer copies are path-remapped to
// these, originals are never rewritten.
export const referenceFiles = sqliteTable("reference_files", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  size: integer("size").notNull().default(0),
  blobKey: text("blob_key").notNull(),
  createdAt: integer("created_at").notNull(),
});
