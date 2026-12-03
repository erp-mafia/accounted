-- One run at a time per mailbox (src/lib/digital-mailboxes/connections.ts,
-- claimReceiveSync).
--
-- A run of a Kivra or Billo mailbox lists what the mailbox received, skips a
-- document an arrival already records, files the rest into the Inkorg, and
-- records each document's arrival after filing it. Two runs side by side (the
-- connect moment's fetch beside a "Kolla igen", two clicks on "Hämta nu", a
-- click during the cron) both found no arrival for the same documents and
-- each filed them, so the Inkorg showed one Kivra document two or three times.
--
-- The claim is one conditional UPDATE: set receive_sync_lease_until to now
-- plus the lease WHERE it is at or before now. Postgres row locking
-- serialises concurrent claimers, so exactly one wins; the others leave the
-- mailbox to it. The run gives the lease back when it ends; a run that dies
-- keeps the mailbox until the lease runs out.
--
-- NOT NULL with an epoch default, as bank_connections.sync_lease_until: "never
-- claimed" is "expired long ago", and the claim is a single literal `<=`
-- filter. Adding a column with a constant default rewrites nothing, and code
-- that does not know the column is unaffected.
ALTER TABLE public.digital_mailbox_connections
  ADD COLUMN IF NOT EXISTS receive_sync_lease_until timestamptz NOT NULL DEFAULT 'epoch';

COMMENT ON COLUMN public.digital_mailbox_connections.receive_sync_lease_until IS
  'A run of this mailbox holds it until this instant: no other run reads it before then. Claimed atomically by src/lib/digital-mailboxes/connections.ts (claimReceiveSync); epoch means free.';
