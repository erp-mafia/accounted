-- webhook_deliveries: the deliveries whose payload may still hold personal
-- details.
--
-- remove_event_personal_details (20261213233000) takes them oldest first,
-- each night those queued more than 30 days ago. The delivery log keeps every
-- delivery, so without this index the batch would read past every delivery
-- already done, a number that only grows. The index holds the rows still to
-- do: about the last 30 days. The batch's other conditions (delivered or dead,
-- or no webhook) leave out only a delivery the dispatcher is still retrying,
-- for a few days at most.
--
-- Built CONCURRENTLY so the webhook fan-out keeps writing during the build;
-- the CLI that applies migrations runs it outside the migration's transaction,
-- and a half-built index left by a cancelled run is dropped first (on a normal
-- run the drop finds nothing). As in
-- 20261124000200_event_outbox_personal_details_pending_index, the timeout is
-- lifted for the build and restored after, and the drop gives up within
-- seconds instead of holding the table behind a long transaction.
--
-- pg-test: skip an index only; no trigger, RPC, policy or constraint changes.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_webhook_deliveries_personal_details_pending;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_webhook_deliveries_personal_details_pending
  ON public.webhook_deliveries (created_at)
  WHERE personal_details_removed_at IS NULL;

RESET statement_timeout;
