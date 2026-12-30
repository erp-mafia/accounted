-- The mail provider's report on a payslip email (delivered, bounced, marked
-- as spam) reaches the payslip's own row.
--
-- salary_payslip_deliveries has carried the columns for it since it was
-- created (delivered_at, bounced_at, complained_at, provider_event), but the
-- report was only ever matched against invoices and invoice reminders. A
-- payslip that bounced stayed "sent", and the employer had no way to know
-- that the employee never got it.
--
-- Same rule as invoice deliveries and reminders: a report never replaces a
-- worse one, so a late "delivered" cannot hide a bounce
-- (invoice_delivery_provider_status_rank). A suppressed address is one the
-- provider refuses because it bounced before: the row reads bounced. A
-- delayed email is still on its way: noted, and the row stays sent.
CREATE FUNCTION public.apply_payslip_delivery_provider_status(
  p_provider text,
  p_provider_message_id text,
  p_status text,
  p_occurred_at timestamptz,
  p_detail text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  target public.salary_payslip_deliveries%ROWTYPE;
  new_rank integer;
  held_rank integer;
  held_at timestamptz;
  observed_at timestamptz := COALESCE(p_occurred_at, now());
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'payslip delivery provider status requires a server-controlled service role'
      USING ERRCODE = '42501';
  END IF;

  new_rank := public.invoice_delivery_provider_status_rank(p_status);
  IF new_rank = 0 THEN
    RAISE EXCEPTION 'unsupported payslip delivery provider status: %', p_status
      USING ERRCODE = '22023';
  END IF;

  IF p_provider IS NULL OR p_provider_message_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO target
  FROM public.salary_payslip_deliveries d
  WHERE d.provider = p_provider
    AND d.provider_message_id = p_provider_message_id
  ORDER BY d.created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF target.id IS NULL OR target.status = 'skipped' THEN
    RETURN NULL;
  END IF;

  held_rank := public.invoice_delivery_provider_status_rank(target.provider_event->>'status');
  held_at := (target.provider_event->>'occurred_at')::timestamptz;
  IF new_rank < held_rank OR (new_rank = held_rank AND held_at IS NOT NULL AND observed_at <= held_at) THEN
    RETURN target.id;
  END IF;

  UPDATE public.salary_payslip_deliveries
  SET status = CASE p_status
        WHEN 'delayed' THEN status
        WHEN 'suppressed' THEN 'bounced'
        ELSE p_status
      END,
      provider_event = jsonb_build_object('status', p_status, 'occurred_at', observed_at),
      delivered_at = CASE WHEN p_status = 'delivered' THEN observed_at ELSE delivered_at END,
      complained_at = CASE WHEN p_status = 'complained' THEN observed_at ELSE complained_at END,
      bounced_at = CASE WHEN p_status IN ('bounced', 'suppressed') THEN observed_at ELSE bounced_at END,
      error_message = CASE
        WHEN p_status IN ('bounced', 'suppressed', 'failed')
          THEN NULLIF(left(regexp_replace(COALESCE(p_detail, ''), '\s+', ' ', 'g'), 500), '')
        ELSE error_message
      END
  WHERE id = target.id;

  RETURN target.id;
END;
$$;

COMMENT ON FUNCTION public.apply_payslip_delivery_provider_status(text, text, text, timestamptz, text) IS
  'Records a mail provider''s report on the payslip email that carries the message id. Service role only; never replaces a worse report.';

REVOKE ALL ON FUNCTION public.apply_payslip_delivery_provider_status(text, text, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_payslip_delivery_provider_status(text, text, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
