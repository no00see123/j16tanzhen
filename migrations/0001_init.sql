CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE ingest_tokens (
  machine_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (machine_id) REFERENCES machines (id)
);

CREATE TABLE targets (
  id TEXT PRIMARY KEY,
  isp TEXT NOT NULL CHECK (isp IN ('telecom', 'unicom', 'mobile')),
  label TEXT NOT NULL,
  host TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (isp)
);

CREATE TABLE measurements (
  machine_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  isp TEXT NOT NULL CHECK (isp IN ('telecom', 'unicom', 'mobile')),
  bucket_start TEXT NOT NULL,
  total_count INTEGER NOT NULL,
  fail_count INTEGER NOT NULL,
  latency_min_ms REAL,
  latency_max_ms REAL,
  latency_sum_ms REAL,
  probed_ip TEXT,
  PRIMARY KEY (machine_id, target_id, bucket_start),
  FOREIGN KEY (machine_id) REFERENCES machines (id)
);

CREATE INDEX measurements_machine_time ON measurements (machine_id, bucket_start);

CREATE INDEX measurements_bucket_start ON measurements (bucket_start);
