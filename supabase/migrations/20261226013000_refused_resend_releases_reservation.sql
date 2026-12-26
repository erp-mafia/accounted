-- A send that was refused gives its reservation back.
--
-- An issued document that is emailed again, and a credit note from its draft,
-- is held for one sender at a time while its email is made. The hold was a
-- 'preparing' row in invoice_deliveries, and that table is evidence: its
-- trigger refuses to delete such a row for 15 minutes. So when the email was
-- refused before it left (the file could not be stored, the credit note could
-- not be booked), every colleague was told for up to 15 minutes that a
-- delivery is being prepared, with nothing under way.
--
-- The hold is no evidence of a delivery, so it moves to a table of its own.
-- invoice_deliveries and its trigger are untouched, and its row is written when
-- the email is captured, as it already is for a draft invoice.
--
--   * reserve: as before, one sender at a time, free to others after 15 minutes.
--   * capture: records the email and ends the hold in one transaction. Every
--     send captures before it hands the email to the provider.
--   * release (new): ends a hold that was never captured. After capture there is
--     no hold to find, so a send whose mail may have left releases nothing.
--
-- Two attempts by one person share the hold and its delivery id, as before, so
-- only one of them can be captured. The hold counts them: the attempt that was
-- refused does not release the one still under way.
--
-- A 'preparing' row that the functions replaced here have written keeps its
-- meaning until it is captured or 15 minutes old.
--
-- reserve_invoice_delivery and capture_invoice_delivery_payload are restated
-- from 20261224036000_refused_send_leaves_no_reservation.sql. CREATE OR REPLACE
-- keeps their grants: service_role only.
--
-- pg-test: src/lib/invoices/__tests__/invoice-deliveries.pg.test.ts

CREATE TABLE public.invoice_delivery_reservations (
  invoice_id uuid PRIMARY KEY REFERENCES public.invoices(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The id the row in invoice_deliveries gets when the email is captured.
  delivery_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  -- Attempts by this person that have neither been captured nor refused.
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts > 0),
  reserved_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_invoice_delivery_reservations_company_id
  ON public.invoice_delivery_reservations (company_id);
CREATE INDEX idx_invoice_delivery_reservations_user_id
  ON public.invoice_delivery_reservations (user_id);

ALTER TABLE public.invoice_delivery_reservations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.invoice_delivery_reservations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.invoice_delivery_reservations TO service_role;
-- no-grant: authenticated on public.invoice_delivery_reservations (service-role only: the reservation functions read and write it)
-- no-grant: anon on public.invoice_delivery_reservations (service-role only: the reservation functions read and write it)

COMMENT ON TABLE public.invoice_delivery_reservations IS
  'Who is making an email of an issued document or a credit note right now. One row per invoice, gone when the email is captured in invoice_deliveries or refused before that.';

CREATE OR REPLACE FUNCTION public.reserve_invoice_delivery(
  p_company_id uuid,
  p_invoice_id uuid,
  p_actor_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id uuid;
  issue_is_the_lock boolean;
  reserved_id uuid;
  existing_actor_id uuid;
  existing_created_at timestamptz;
BEGIN
  actor_id := public.authorize_invoice_delivery_service_actor(
    p_company_id,
    p_actor_user_id
  );

  SELECT i.status = 'draft' AND i.credited_invoice_id IS NULL
    INTO issue_is_the_lock
  FROM public.invoices i
  WHERE i.id = p_invoice_id AND i.company_id = p_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found for delivery reservation'
      USING ERRCODE = 'P0002';
  END IF;

  IF issue_is_the_lock THEN
    RETURN gen_random_uuid();
  END IF;

  -- A row from before the hold had a table of its own.
  SELECT d.id, d.user_id, d.created_at
    INTO reserved_id, existing_actor_id, existing_created_at
  FROM public.invoice_deliveries d
  WHERE d.company_id = p_company_id
    AND d.invoice_id = p_invoice_id
    AND d.status = 'preparing'
  FOR UPDATE;
  IF FOUND THEN
    IF existing_actor_id = actor_id THEN
      RETURN reserved_id;
    END IF;
    IF existing_created_at > now() - interval '15 minutes' THEN
      RAISE EXCEPTION 'invoice delivery is already being prepared'
        USING ERRCODE = '55P03';
    END IF;
    DELETE FROM public.invoice_deliveries d WHERE d.id = reserved_id;
  END IF;

  -- One statement, so two senders at the same moment take turns on the row: the
  -- second sees the first one's hold. Mine is joined, a stale one is replaced
  -- under a new id (a late release of the old one then finds nothing), and a
  -- colleague's fresh one matches nothing.
  INSERT INTO public.invoice_delivery_reservations AS r (invoice_id, company_id, user_id)
  VALUES (p_invoice_id, p_company_id, actor_id)
  ON CONFLICT (invoice_id) DO UPDATE
    SET user_id = excluded.user_id,
        delivery_id = CASE WHEN r.reserved_at > now() - interval '15 minutes' THEN r.delivery_id ELSE excluded.delivery_id END,
        attempts = CASE WHEN r.reserved_at > now() - interval '15 minutes' THEN r.attempts + 1 ELSE 1 END,
        reserved_at = CASE WHEN r.reserved_at > now() - interval '15 minutes' THEN r.reserved_at ELSE now() END
    WHERE r.user_id = excluded.user_id
       OR r.reserved_at <= now() - interval '15 minutes'
  RETURNING r.delivery_id INTO reserved_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice delivery is already being prepared'
      USING ERRCODE = '55P03';
  END IF;
  RETURN reserved_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.capture_invoice_delivery_payload(
  p_delivery_id uuid,
  p_company_id uuid,
  p_invoice_id uuid,
  p_actor_user_id uuid,
  p_to_addresses text[],
  p_cc_addresses text[],
  p_bcc_addresses text[],
  p_reply_to text,
  p_from_name text,
  p_subject text,
  p_body_text text,
  p_body_html text,
  p_document_attachment_id uuid,
  p_attachment_filename text,
  p_attachment_content_type text,
  p_attachment_sha256 text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id uuid;
  captured_id uuid;
  was_held boolean;
BEGIN
  actor_id := public.authorize_invoice_delivery_service_actor(
    p_company_id,
    p_actor_user_id
  );

  -- The hold ends here, in the transaction that records the email.
  DELETE FROM public.invoice_delivery_reservations r
  WHERE r.delivery_id = p_delivery_id
    AND r.company_id = p_company_id
    AND r.invoice_id = p_invoice_id
    AND r.user_id = actor_id;
  was_held := FOUND;

  UPDATE public.invoice_deliveries
  SET status = 'pending',
      to_addresses = p_to_addresses,
      cc_addresses = p_cc_addresses,
      bcc_addresses = p_bcc_addresses,
      reply_to = p_reply_to,
      from_name = p_from_name,
      subject = p_subject,
      body_text = p_body_text,
      body_html = p_body_html,
      document_attachment_id = p_document_attachment_id,
      attachment_filename = p_attachment_filename,
      attachment_content_type = p_attachment_content_type,
      attachment_sha256 = p_attachment_sha256
  WHERE id = p_delivery_id
    AND company_id = p_company_id
    AND invoice_id = p_invoice_id
    AND user_id = actor_id
    AND status = 'preparing'
  RETURNING id INTO captured_id;

  -- Reserved without a row in invoice_deliveries: it is written here. A draft
  -- invoice is issued by now. An id that has a row is captured above, once, and
  -- never here. A sender whose hold was taken over after 15 minutes has none
  -- left and is recorded here too.
  IF captured_id IS NULL THEN
    INSERT INTO public.invoice_deliveries (
      id, company_id, user_id, invoice_id, channel, status,
      to_addresses, cc_addresses, bcc_addresses,
      reply_to, from_name, subject, body_text, body_html,
      document_attachment_id, attachment_filename,
      attachment_content_type, attachment_sha256
    )
    SELECT
      p_delivery_id, i.company_id, actor_id, i.id, 'email', 'pending',
      p_to_addresses, p_cc_addresses, p_bcc_addresses,
      p_reply_to, p_from_name, p_subject, p_body_text, p_body_html,
      p_document_attachment_id, p_attachment_filename,
      p_attachment_content_type, p_attachment_sha256
    FROM public.invoices i
    WHERE i.id = p_invoice_id
      AND i.company_id = p_company_id
      AND (was_held OR i.status <> 'draft')
    ON CONFLICT (id) DO NOTHING
    RETURNING id INTO captured_id;
  END IF;

  IF captured_id IS NULL THEN
    RAISE EXCEPTION 'invoice delivery reservation cannot capture payload'
      USING ERRCODE = '23514';
  END IF;
  RETURN captured_id;
END;
$$;

CREATE FUNCTION public.release_invoice_delivery(
  p_company_id uuid,
  p_delivery_id uuid,
  p_actor_user_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  attempts_left integer;
BEGIN
  -- Locked first: the count is read after any other attempt has finished with it.
  SELECT r.attempts - 1
    INTO attempts_left
  FROM public.invoice_delivery_reservations r
  WHERE r.delivery_id = p_delivery_id
    AND r.company_id = p_company_id
    AND r.user_id = p_actor_user_id
  FOR UPDATE;

  -- Captured, taken over by a colleague, or a draft invoice that held nothing.
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF attempts_left > 0 THEN
    UPDATE public.invoice_delivery_reservations r
       SET attempts = attempts_left
     WHERE r.delivery_id = p_delivery_id;
  ELSE
    DELETE FROM public.invoice_delivery_reservations r
     WHERE r.delivery_id = p_delivery_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.release_invoice_delivery(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_invoice_delivery(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.reserve_invoice_delivery(uuid, uuid, uuid) IS
  'Service-only first step of an invoice email: checks the sender and gives the id of the delivery. Holds nothing for a draft invoice. A credit note, and an issued document that is emailed again, is held for this sender until the email is captured or released, for 15 minutes at most.';
COMMENT ON FUNCTION public.release_invoice_delivery(uuid, uuid, uuid) IS
  'Service-only: gives back a reservation whose email was refused before it was captured. Does nothing once it is captured, so it never frees a send whose mail may have left.';

NOTIFY pgrst, 'reload schema';
