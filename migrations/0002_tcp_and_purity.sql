ALTER TABLE machines ADD COLUMN public_ipv4 TEXT;
ALTER TABLE machines ADD COLUMN check_port INTEGER NOT NULL DEFAULT 443;
ALTER TABLE machines ADD COLUMN purity_fraud_score REAL;
ALTER TABLE machines ADD COLUMN purity_is_residential INTEGER;
ALTER TABLE machines ADD COLUMN purity_is_broadcast INTEGER;
ALTER TABLE machines ADD COLUMN purity_ip TEXT;
ALTER TABLE machines ADD COLUMN purity_asn TEXT;
ALTER TABLE machines ADD COLUMN purity_as_organization TEXT;
ALTER TABLE machines ADD COLUMN purity_reported_at TEXT;

ALTER TABLE targets ADD COLUMN port INTEGER NOT NULL DEFAULT 80;
