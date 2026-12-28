ALTER TABLE photos ADD COLUMN rank INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE photos ADD COLUMN color_label TEXT NOT NULL DEFAULT '';
