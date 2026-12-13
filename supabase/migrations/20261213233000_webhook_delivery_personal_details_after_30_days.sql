-- Webhook deliveries are kept; what can name a person leaves a delivery 30
-- days after it was queued, as it leaves the event it carries.
--
-- A delivery holds the event it sends: webhook_deliveries.payload is the
-- event's payload as emitted (minimisePayload in lib/webhooks/handler.ts takes
-- out only personnummer and user ids), so a customer with name and e-mail
-- address, an invoice with its customer and lines, a bank transaction with its
-- text. The event itself keeps those for 30 days
-- (20261124000000_event_personal_details_after_30_days); the delivery log,
-- which keeps every delivery for as long as its company exists, now follows
-- the same rule. What was sent, to which webhook, when, and how it went stays.
--
-- 1. personal_details_removed_at on webhook_deliveries: when the removal ran;
--    NULL until then. Indexed, for the rows still to do, by 20261213233100
--    (built CONCURRENTLY).
--
-- 2. enforce_webhook_delivery_immutability allows one change on any row, the
--    delivered and dead ones included: setting personal_details_removed_at
--    once, with every other column unchanged. The trigger then writes what
--    stays itself, so no caller can put anything else there:
--      - payload and previous_attributes become
--        event_data_without_personal_details of what was stored, the one
--        definition of what stays of an event;
--      - response_body, the receiver's own text, becomes NULL: free text,
--        which that definition never keeps. response_status, the allowlisted
--        response_headers and error (the dispatcher's own words) stay.
--    Every other update of a delivered or dead row is refused as before;
--    DELETE is unchanged (block_webhook_delivery_terminal_delete). A live row
--    that has been through the removal (one whose webhook was deleted) keeps
--    its reduced payload and a NULL response_body through any later write,
--    such as an attempt that was in flight when the webhook went. Body
--    otherwise identical to 20260515170000.
--
--    The removal leaves updated_at as it was: webhook_deliveries_updated_at
--    (20260515200000) now skips the update that sets the marker. For a dead
--    row updated_at is the time it died, which the dispatcher reads (the
--    dead-streak disable and the given-up report); a removal stamping it
--    would make a delivery that died 30 days ago look as if it died that
--    night.
--
-- 3. remove_event_personal_details(p_limit), which the events cleanup cron
--    runs each night, does one batch of webhook_deliveries as well: deliveries
--    queued more than 30 days ago that are delivered or dead, or whose webhook
--    was deleted (webhook_id NULL: the dispatcher never claims those). A
--    delivery the dispatcher may still send keeps its payload until it is
--    delivered or dead. The 30 days stay defined here, not by the caller. Body
--    otherwise identical to 20261124000000.
--
-- pg-test: tests/pg/webhook-delivery-personal-details.pg.test.ts

-- webhook_deliveries is written by every webhook fan-out: fail the migration
-- job instead of queueing writes behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.webhook_deliveries ADD COLUMN IF NOT EXISTS personal_details_removed_at timestamptz;

-- 2. Delivered and dead rows: immutable, apart from the removal.
CREATE OR REPLACE FUNCTION public.enforce_webhook_delivery_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.personal_details_removed_at IS DISTINCT FROM OLD.personal_details_removed_at THEN
    IF OLD.personal_details_removed_at IS NULL
       AND (to_jsonb(NEW) - 'personal_details_removed_at') = (to_jsonb(OLD) - 'personal_details_removed_at')
    THEN
      NEW.payload := public.event_data_without_personal_details(OLD.payload);
      NEW.previous_attributes := public.event_data_without_personal_details(OLD.previous_attributes);
      NEW.response_body := NULL;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'webhook_deliveries.personal_details_removed_at is set once, with no other change'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status IN ('delivered', 'dead') THEN
    RAISE EXCEPTION 'webhook_deliveries row in terminal status (%) is immutable', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  -- A live row whose personal details are out keeps them out: an attempt
  -- that ends after the removal (its webhook deleted while it was in flight)
  -- writes its outcome, never the receiver's text or another payload.
  IF OLD.personal_details_removed_at IS NOT NULL THEN
    NEW.payload := OLD.payload;
    NEW.previous_attributes := OLD.previous_attributes;
    NEW.response_body := NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- updated_at records the last write of the delivery itself; the removal is
-- not one.
CREATE OR REPLACE TRIGGER webhook_deliveries_updated_at
  BEFORE UPDATE ON public.webhook_deliveries
  FOR EACH ROW
  WHEN (OLD.personal_details_removed_at IS NOT DISTINCT FROM NEW.personal_details_removed_at)
  EXECUTE FUNCTION public.update_updated_at_column();

-- 3. One batch of the removal, now of three tables.
CREATE OR REPLACE FUNCTION public.remove_event_personal_details(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_before timestamptz := now() - interval '30 days';
  v_log integer;
  v_outbox integer;
  v_deliveries integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 10000' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The trigger writes data (event_log_append_only).
  UPDATE public.event_log e
     SET personal_details_removed_at = now()
   WHERE e.sequence IN (
     SELECT x.sequence
       FROM public.event_log x
      WHERE x.personal_details_removed_at IS NULL
        AND x.event_type NOT LIKE 'mcp.%'
        AND x.event_type NOT LIKE 'agent.%'
        AND x.created_at < v_before
      ORDER BY x.created_at
      LIMIT p_limit
        FOR UPDATE SKIP LOCKED
   );
  GET DIAGNOSTICS v_log = ROW_COUNT;

  UPDATE public.event_outbox o
     SET payload = public.event_data_without_personal_details(o.payload),
         personal_details_removed_at = now()
   WHERE o.id IN (
     SELECT x.id
       FROM public.event_outbox x
      WHERE x.personal_details_removed_at IS NULL
        AND x.created_at < v_before
        AND NOT EXISTS (
          SELECT 1 FROM public.event_deliveries d
           WHERE d.outbox_id = x.id
             AND d.status IN ('pending', 'claimed')
        )
      ORDER BY x.created_at
      LIMIT p_limit
        FOR UPDATE SKIP LOCKED
   );
  GET DIAGNOSTICS v_outbox = ROW_COUNT;

  -- The trigger writes payload, previous_attributes and response_body
  -- (enforce_webhook_delivery_immutability).
  UPDATE public.webhook_deliveries w
     SET personal_details_removed_at = now()
   WHERE w.id IN (
     SELECT x.id
       FROM public.webhook_deliveries x
      WHERE x.personal_details_removed_at IS NULL
        AND x.created_at < v_before
        AND (x.status IN ('delivered', 'dead') OR x.webhook_id IS NULL)
      ORDER BY x.created_at
      LIMIT p_limit
        FOR UPDATE SKIP LOCKED
   );
  GET DIAGNOSTICS v_deliveries = ROW_COUNT;

  RETURN v_log + v_outbox + v_deliveries;
END;
$$;

COMMENT ON FUNCTION public.remove_event_personal_details(integer) IS
  'One batch: up to p_limit event_log business events, p_limit event_outbox rows and p_limit webhook_deliveries rows older than 30 days lose their personal details (event_data_without_personal_details). Returns the rows changed; 0 when none is left. Called by the events cleanup cron.';

REVOKE ALL ON FUNCTION public.remove_event_personal_details(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remove_event_personal_details(integer) TO service_role;

COMMENT ON COLUMN public.webhook_deliveries.payload IS
  'The event payload as sent (minimisePayload), with personal data, until 30 days after the delivery was queued; then event_data_without_personal_details(payload), written by enforce_webhook_delivery_immutability when remove_event_personal_details sets personal_details_removed_at.';
COMMENT ON COLUMN public.webhook_deliveries.response_body IS
  'The receiver''s answer to the last attempt (text/plain or JSON, at most 4 KB); NULL once personal_details_removed_at is set.';
COMMENT ON COLUMN public.webhook_deliveries.personal_details_removed_at IS
  'When remove_event_personal_details took the personal details out of payload, previous_attributes and response_body; NULL until then. The one change a delivered or dead row allows (enforce_webhook_delivery_immutability); it leaves updated_at as it was.';

NOTIFY pgrst, 'reload schema';
