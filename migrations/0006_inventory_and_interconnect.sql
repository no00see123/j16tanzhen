ALTER TABLE machines ADD COLUMN plan_name TEXT;
ALTER TABLE machines ADD COLUMN cpu_label TEXT;
ALTER TABLE machines ADD COLUMN memory_label TEXT;
ALTER TABLE machines ADD COLUMN traffic_label TEXT;
ALTER TABLE machines ADD COLUMN expires_on TEXT;
ALTER TABLE machines ADD COLUMN fee_cents INTEGER;
ALTER TABLE machines ADD COLUMN fee_period TEXT;

CREATE TABLE interconnect_targets (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 443,
  created_at TEXT NOT NULL
);

INSERT INTO interconnect_targets (id, label, host, port, created_at) VALUES
  ('sg', '新加坡', 'sgp-ping.vultr.com', 443, '2026-11-29T00:00:00.000Z'),
  ('jp', '日本', 'hnd-jp-ping.vultr.com', 443, '2026-11-29T00:00:00.000Z'),
  ('usw', '美西', 'lax-ca-us-ping.vultr.com', 443, '2026-11-29T00:00:00.000Z'),
  ('use', '美东', 'nj-us-ping.vultr.com', 443, '2026-11-29T00:00:00.000Z'),
  ('eu', '欧洲', 'fra-de-ping.vultr.com', 443, '2026-11-29T00:00:00.000Z');

CREATE TABLE interconnect_samples (
  machine_id TEXT NOT NULL,
  region TEXT NOT NULL,
  daypart TEXT NOT NULL,
  week_key TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  avg_ms REAL,
  success_count INTEGER NOT NULL,
  fail_count INTEGER NOT NULL,
  host TEXT,
  PRIMARY KEY (machine_id, region, daypart, week_key),
  FOREIGN KEY (machine_id) REFERENCES machines (id)
);

CREATE INDEX interconnect_samples_machine_time ON interconnect_samples (machine_id, sampled_at);
