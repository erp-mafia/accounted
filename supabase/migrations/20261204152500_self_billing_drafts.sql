-- Self-billing drafts (#4105): a självfaktura prepared without a number,
-- numbered when it is issued.
-- pg-test: tests/pg/self-billing-drafts.pg.test.ts
--
-- A buyer whose billing system prepares its self-billing invoices (the SF
-- series, 20261022130000) wants a person to review each one before it is
-- issued. An issued self-billing invoice carries "ett löpnummer baserat på en
-- eller flera serier, som unikt identifierar fakturan" (ML 2023:200 17 kap
-- 24 § p.2), drawn inside the INSERT by assign_self_billing_number; so a
-- draft cannot be a supplier_invoices row (every payable reader would have to
-- learn to skip it: payment files, attest, bank matching, the reskontra).
--
-- A draft lives here instead, holding the registration exactly as
-- POST /supplier-invoices takes it (payload). Nothing in it is numbered,
-- posted or archived, so deleting one leaves no gap. Issuing runs the same
-- registration path, which draws the number, posts the verifikat and archives
-- the document, then removes the draft.
--
-- issuing_since is the compare-and-set claim of an issue in progress: a
-- second click finds it taken. supplier_invoices.self_billing_draft_id names
-- the draft an invoice was issued from, unique, so a draft is issued at most
-- once even when a claim is retried after a crash (the retry finds the
-- invoice instead of making a second one).
--
-- RLS follows supplier_invoices: members read their companies' drafts; a
-- writer of the active company creates, claims and deletes them.

SELECT set_config('lock_timeout', '5s', true);

-- ── 1. The drafts ─────────────────────────────────────────────────────
CREATE TABLE public.self_billing_drafts (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  supplier_id                 uuid NOT NULL REFERENCES public.suppliers(id) ON DELETE CASCADE,
  -- The registration as POST /supplier-invoices takes it (is_self_billed true).
  payload                     jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  -- What the registration came to when the draft was saved, for the list.
  invoice_date                date NOT NULL,
  due_date                    date NOT NULL,
  currency                    text NOT NULL,
  subtotal                    numeric(15,2) NOT NULL,
  vat_amount                  numeric(15,2) NOT NULL,
  total                       numeric(15,2) NOT NULL,
  self_billing_agreement_ref  text NOT NULL CHECK (self_billing_agreement_ref ~ '\S' AND char_length(self_billing_agreement_ref) <= 128),
  created_by                  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  -- Set while an issue runs; a claim older than five minutes is a crashed one.
  issuing_since               timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.self_billing_drafts IS
  'Self-billing invoices (självfakturor, ML 2023:200 17 kap 15 §) prepared but not issued: no number, no verifikat, no document. Issuing registers the payload as a supplier invoice and removes the draft (#4105).';
COMMENT ON COLUMN public.self_billing_drafts.payload IS
  'The registration body (CreateSupplierInvoiceSchema, is_self_billed true) that issuing passes to the supplier-invoice registration.';
COMMENT ON COLUMN public.self_billing_drafts.issuing_since IS
  'Compare-and-set claim of an issue in progress; NULL when none runs. A claim older than five minutes may be taken again: supplier_invoices.self_billing_draft_id keeps a second invoice from being made.';

CREATE INDEX self_billing_drafts_company_created
  ON public.self_billing_drafts (company_id, created_at DESC);
CREATE INDEX self_billing_drafts_supplier
  ON public.self_billing_drafts (supplier_id);
CREATE INDEX self_billing_drafts_created_by
  ON public.self_billing_drafts (created_by);

CREATE TRIGGER set_updated_at_self_billing_drafts
  BEFORE UPDATE ON public.self_billing_drafts
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.self_billing_drafts ENABLE ROW LEVEL SECURITY;

CREATE POLICY self_billing_drafts_select ON public.self_billing_drafts
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY self_billing_drafts_insert ON public.self_billing_drafts
  FOR INSERT TO authenticated
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());

CREATE POLICY self_billing_drafts_update ON public.self_billing_drafts
  FOR UPDATE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write())
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());

CREATE POLICY self_billing_drafts_delete ON public.self_billing_drafts
  FOR DELETE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.self_billing_drafts TO authenticated, service_role;
-- no-grant: anon on public.self_billing_drafts (company data: signed-in members and the service role only)

-- ── 2. The invoice a draft was issued from ───────────────────────────
ALTER TABLE public.supplier_invoices
  ADD COLUMN IF NOT EXISTS self_billing_draft_id uuid;

COMMENT ON COLUMN public.supplier_invoices.self_billing_draft_id IS
  'The self-billing draft (self_billing_drafts.id) this invoice was issued from; the draft is removed once issued. Unique: a draft is issued at most once.';

CREATE UNIQUE INDEX IF NOT EXISTS idx_supplier_invoices_self_billing_draft
  ON public.supplier_invoices (self_billing_draft_id)
  WHERE self_billing_draft_id IS NOT NULL;
