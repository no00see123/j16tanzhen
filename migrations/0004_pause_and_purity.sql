ALTER TABLE machines ADD COLUMN probe_paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE machines ADD COLUMN purity_json TEXT;
ALTER TABLE machines ADD COLUMN route_status TEXT;
