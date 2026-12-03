-- The invoicing-only role ('invoicer', shown as "Fakturering") may send an
-- invoice and mark it sent: POST /api/invoices/[id]/send and /mark-sent are
-- in INVOICER_ROUTES (src/lib/auth/invoicer-role.ts). Both record the
-- delivery through the service-only RPCs, which ask
-- authorize_invoice_delivery_service_actor whether the person named as the
-- sender may record a delivery for the company. It admitted owner, admin and
-- member only; 20261027130000_invoicer_company_role added the role without
-- it. So an invoicer's email send stopped at the reservation, before anything
-- was sent, and mark-sent issued the invoice without its delivery history row.
--
-- Restated from its only definition,
-- 20260723003000_restrict_invoice_delivery_payload_select.sql, with one edit:
-- 'invoicer' joins the roles. LANGUAGE, STABLE, SECURITY DEFINER, search_path,
-- the refusals and the grants are as they were: OR REPLACE keeps the owner
-- and the privileges, and the REVOKE is restated as the original states it.
-- Viewer stays out, and a member of another company is refused as before.
--
-- Its callers: reserve_invoice_delivery, capture_invoice_delivery_payload and
-- finalize_invoice_delivery (the email send), record_manual_invoice_delivery
-- (mark-sent, a credit note's issue) and record_imported_invoice_delivery
-- (the archived copy from the previous system, recorded by the import, which
-- the role cannot reach). Each still binds the row to the company it names.
-- The readers already admit any member of the company and are untouched:
-- list_invoice_delivery_summaries (the history, on the role's own session),
-- list_invoice_delivery_summaries_for_service (the archived PDF route) and the
-- sender-only invoice_deliveries_select policy.
--
-- pg-test: tests/pg/invoice-delivery-actor-roles.pg.test.ts

CREATE OR REPLACE FUNCTION public.authorize_invoice_delivery_service_actor(
  p_company_id uuid,
  p_actor_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'invoice delivery writes require a server-controlled service role'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_user_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.company_members cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = p_actor_user_id
      AND cm.role IN ('owner', 'admin', 'member', 'invoicer')
  ) THEN
    RAISE EXCEPTION 'invoice delivery actor is not a writable company member'
      USING ERRCODE = '42501';
  END IF;

  RETURN p_actor_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.authorize_invoice_delivery_service_actor(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
