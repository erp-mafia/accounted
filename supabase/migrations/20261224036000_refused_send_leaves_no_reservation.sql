-- A send of a draft invoice that is refused leaves nothing behind.
--
-- Every email send asks for its reservation first, before it numbers, renders,
-- books and emails the draft. The reservation was a row, and nothing took the
-- row back when one of those steps refused. For 15 minutes it refused every
-- colleague's send of the draft, and a draft that had got no number could no
-- longer be deleted (invoice_deliveries.invoice_id is ON DELETE RESTRICT).
--
-- A draft needs no row. The change from draft to sent, which every send makes
-- before it emails, is one statement that only one of two senders can win.
-- So for a draft the reservation is the check it always was (who sends, whose
-- invoice) and the id the delivery will have. The row is written under that id
-- when the email is captured, and only for an invoice that has left draft.
--
-- The row stays the lock, for one sender at a time and free to others after 15
-- minutes, where that change does not keep a second send out:
--   * an issued document that is emailed again changes no status;
--   * a draft credit note is emailed again by the same send once it is issued,
--     so a second send could start while the first is still under way.
--
-- Both functions are restated from their newest definition,
-- 20260723003000_restrict_invoice_delivery_payload_select.sql. CREATE OR
-- REPLACE keeps the grants: service_role only.
--
-- pg-test: src/lib/invoices/__tests__/invoice-deliveries.pg.test.ts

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
  delivery_id uuid;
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

  LOOP
    BEGIN
      INSERT INTO public.invoice_deliveries (
        company_id, user_id, invoice_id, channel, status
      ) VALUES (
        p_company_id, actor_id, p_invoice_id, 'email', 'preparing'
      )
      RETURNING id INTO delivery_id;
      RETURN delivery_id;
    EXCEPTION WHEN unique_violation THEN
      SELECT d.id, d.user_id, d.created_at
        INTO delivery_id, existing_actor_id, existing_created_at
      FROM public.invoice_deliveries d
      WHERE d.company_id = p_company_id
        AND d.invoice_id = p_invoice_id
        AND d.status = 'preparing'
      FOR UPDATE;

      IF delivery_id IS NULL THEN
        CONTINUE;
      END IF;
      IF existing_actor_id = actor_id THEN
        RETURN delivery_id;
      END IF;
      IF existing_created_at > now() - interval '15 minutes' THEN
        RAISE EXCEPTION 'invoice delivery is already being prepared'
          USING ERRCODE = '55P03';
      END IF;

      DELETE FROM public.invoice_deliveries d WHERE d.id = delivery_id;
      delivery_id := NULL;
    END;
  END LOOP;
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
BEGIN
  actor_id := public.authorize_invoice_delivery_service_actor(
    p_company_id,
    p_actor_user_id
  );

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

  -- Reserved as a draft: there is no row yet, and the invoice is issued by now.
  -- An id that has a row is captured above, once, and never here. A sender whose
  -- row was taken over after 15 minutes has none left and is recorded here too.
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
      AND i.status <> 'draft'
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

COMMENT ON FUNCTION public.reserve_invoice_delivery(uuid, uuid, uuid) IS
  'Service-only first step of an invoice email: checks the sender and gives the id of the delivery. Writes nothing for a draft invoice. For a credit note, and for an issued document that is emailed again, the row holds other senders out until it is captured, for 15 minutes at most.';

NOTIFY pgrst, 'reload schema';
