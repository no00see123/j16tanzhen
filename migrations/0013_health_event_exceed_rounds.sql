-- Exceedance-round counting (2026-12-26): each 10 s probe round whose
-- worst ISP latency is over the 600 ms threshold (or failed) counts +1
-- on the open health event. The 24 h sum is the line-stability number:
-- discrete samples over threshold, no continuity assumption. Sustained
-- congestion counts more than a brief spike, in proportion to duration.
ALTER TABLE health_events ADD COLUMN exceed_rounds INTEGER NOT NULL DEFAULT 0;
