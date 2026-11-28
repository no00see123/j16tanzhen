ALTER TABLE machines ADD COLUMN role TEXT NOT NULL DEFAULT 'direct';

CREATE TABLE route_samples (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  target_id TEXT,
  isp TEXT,
  sampled_at TEXT NOT NULL,
  hops_json TEXT NOT NULL,
  line_label TEXT,
  FOREIGN KEY (machine_id) REFERENCES machines (id)
);

CREATE INDEX route_samples_machine_time ON route_samples (machine_id, sampled_at);
