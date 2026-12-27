-- Per-machine anomaly threshold (2026-12-28): each machine is judged
-- against its own normal latency. NULL means the 600 ms default. An
-- ordinary-route machine averaging above 600 ms sets a higher value
-- instead of sitting in "abnormal" half the day.
ALTER TABLE machines ADD COLUMN anomaly_threshold_ms INTEGER;
