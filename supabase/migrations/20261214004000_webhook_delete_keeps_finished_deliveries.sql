-- Deleting a webhook keeps its deliveries, the delivered and dead ones too.
--
-- webhook_deliveries.webhook_id references webhooks ON DELETE SET NULL
-- (20260515170000) so that a webhook's delivery history outlives it. The SET
-- NULL is an UPDATE of each of the webhook's deliveries, and
-- enforce_webhook_delivery_immutability refuses every UPDATE of a delivered
-- or dead row. So the DELETE failed, and the webhook stayed, as soon as one
-- delivery to it had finished: DELETE /v1/companies/{companyId}/webhooks/{id}
-- answered 400 for any webhook with a delivered or dead delivery.
--
-- 1. enforce_webhook_delivery_immutability allows one more change on a
--    delivered or dead row: webhook_id becoming NULL, with every other column
--    unchanged, once the webhook it names is gone. That is the foreign key's
--    own action when the webhook is deleted. A finished delivery is still
--    never detached from a webhook that exists, and the detach never carries
--    another change. Body otherwise identical to 20261213233000.
--
-- 2. webhook_deliveries_updated_at no longer stamps a delivered or dead row.
--    The trigger above lets two updates of such a row through, the
--    personal-details removal (which this trigger already skipped,
--    20261213233000) and the detach, and neither is a write of the delivery:
--    for a dead row updated_at stays the time it died.
--
-- pg-test: tests/pg/webhook-delete-keeps-deliveries.pg.test.ts

-- webhook_deliveries is written by every webhook fan-out: fail the migration
-- job instead of queueing writes behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

-- 1. Delivered and dead rows: immutable, apart from the removal and the detach.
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
    -- The webhook was deleted: webhook_deliveries_webhook_id_fkey (ON DELETE
    -- SET NULL) detaches the delivery, which stays as it was.
    IF OLD.webhook_id IS NOT NULL
       AND NEW.webhook_id IS NULL
       AND (to_jsonb(NEW) - 'webhook_id') = (to_jsonb(OLD) - 'webhook_id')
       AND NOT EXISTS (SELECT 1 FROM public.webhooks w WHERE w.id = OLD.webhook_id)
    THEN
      RETURN NEW;
    END IF;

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

-- 2. updated_at records the last write of the delivery itself, which for a
-- delivered or dead row is the one that finished it.
CREATE OR REPLACE TRIGGER webhook_deliveries_updated_at
  BEFORE UPDATE ON public.webhook_deliveries
  FOR EACH ROW
  WHEN (OLD.status NOT IN ('delivered', 'dead')
        AND OLD.personal_details_removed_at IS NOT DISTINCT FROM NEW.personal_details_removed_at)
  EXECUTE FUNCTION public.update_updated_at_column();

COMMENT ON COLUMN public.webhook_deliveries.webhook_id IS
  'The webhook the delivery was queued for; NULL once that webhook is deleted (ON DELETE SET NULL), on delivered and dead rows too. On those it is one of the two changes enforce_webhook_delivery_immutability allows, and it leaves updated_at as it was.';
COMMENT ON COLUMN public.webhook_deliveries.personal_details_removed_at IS
  'When remove_event_personal_details took the personal details out of payload, previous_attributes and response_body; NULL until then. On a delivered or dead row it is one of the two changes enforce_webhook_delivery_immutability allows, with webhook_id becoming NULL when the webhook is deleted; it leaves updated_at as it was.';

NOTIFY pgrst, 'reload schema';
