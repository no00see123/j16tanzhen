-- Per-machine ISP toggle (2026-12-09): which ISPs a direct machine measures.
-- NULL = all ISPs (backward compatible). Stored as a JSON array, e.g. '["unicom"]'.
-- The probe only receives the enabled targets, so a disabled ISP is never
-- measured and never written. Applied manually by the user in the D1 console.
ALTER TABLE machines ADD COLUMN enabled_isps TEXT;
