DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE photos (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  blob_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'upload',
  series TEXT NOT NULL DEFAULT '',
  approved INTEGER NOT NULL DEFAULT 1,
  tweak_exposure REAL NOT NULL DEFAULT 0,
  tweak_temp INTEGER,
  mean_luma REAL,
  before_blob_key TEXT,
  after_blob_key TEXT,
  after_recipe_hash TEXT NOT NULL DEFAULT '',
  input_ready INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pp3 TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'upload',
  parent_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  is_original INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE renders (
  id TEXT PRIMARY KEY,
  photo_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'jpeg',
  quality INTEGER NOT NULL DEFAULT 92,
  status TEXT NOT NULL DEFAULT 'queued',
  layers_json TEXT NOT NULL DEFAULT '[]',
  sidecar_pp3 TEXT,
  recipe_hash TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ms INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE TABLE exports (
  id TEXT PRIMARY KEY,
  photo_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  blob_key TEXT NOT NULL,
  sidecar_pp3 TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE staging_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  idx INTEGER NOT NULL,
  total INTEGER NOT NULL,
  data TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE bridge_jobs (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  folder TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
