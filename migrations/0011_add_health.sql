-- Health (attack detection, 2026-12-07): snapshot on the machines row
-- (piggybacked on the existing last_seen_at UPDATE, 0 extra rows) and
-- abnormal events only, kept 24 h. Apply manually in the D1 console
-- after merging (same as 0008); do not add to the deploy command.
ALTER TABLE machines ADD COLUMN health_status TEXT;
ALTER TABLE machines ADD COLUMN health_json TEXT;
ALTER TABLE machines ADD COLUMN health_updated_at TEXT;

CREATE TABLE health_events (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  peak_json TEXT,
  FOREIGN KEY (machine_id) REFERENCES machines (id)
);

CREATE INDEX health_events_machine_time ON health_events (machine_id, started_at);
