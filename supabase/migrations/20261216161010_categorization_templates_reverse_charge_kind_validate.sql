SELECT set_config('lock_timeout', '5s', true);

-- Validate the CHECK added NOT VALID in 20261216161000.
--
-- A transaction of its own: the ALTER before it held its lock only for the
-- catalogue change, and VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE,
-- which lets reads and writes go on while it scans. Every row from before
-- the column is NULL, so every row passes; nothing is rewritten.

ALTER TABLE public.categorization_templates
  VALIDATE CONSTRAINT categorization_templates_reverse_charge_kind_check;
