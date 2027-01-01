-- invoice_designs: the looks a company can give its invoices and quotes
-- besides the one in its settings.
-- pg-test: tests/pg/invoice-designs.pg.test.ts
--
-- WHY
-- ---
-- company_settings holds one look: logo, colours, font, layout, header and
-- footer line. A company that runs two businesses under one organisation
-- number (a carpentry firm with a web shop) sends both from the same books,
-- and had to change the settings back and forth between invoices.
--
-- WHAT
-- ----
-- 1. invoice_designs: one row per further look, with a name. The look in
--    company_settings stays the standard one and has no row here.
-- 2. invoices, sales_orders and recurring_invoice_schedules take
--    invoice_design_id. NULL is the standard look, as every row was before.
--
-- Only the look: the company name, organisation number, address, VAT number
-- and payment details are the company's on every document, so what an invoice
-- must state (ML 17 kap 24 paragraph) does not depend on the design.
--
-- A design is archived, never deleted: sent invoices keep naming it.
--
-- ROLLING DEPLOY: the code that runs before this one names no new column, and
-- a NULL reads as the standard look.
--
-- The keys are added NOT VALID and validated in 20261229160520, and the index
-- on invoices is built in 20261229160530, so nothing here reads a whole table
-- under the lock that stops reads. The job fails after three seconds instead
-- of queueing every invoice read behind a long transaction.
SELECT set_config('lock_timeout', '3s', true);

CREATE TABLE public.invoice_designs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  -- What the company calls it ("Snickeriet"); never printed.
  name          text NOT NULL
                CONSTRAINT invoice_designs_name_check
                CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 60),
  -- NULL: the company's logo (company_settings.logo_url).
  logo_url      text,
  -- false: the company name stands where the logo would.
  show_logo     boolean NOT NULL DEFAULT true,
  logo_size     text NOT NULL DEFAULT 'standard'
                CONSTRAINT invoice_designs_logo_size_check
                CHECK (logo_size IN ('small', 'standard', 'large')),
  primary_color text NOT NULL DEFAULT '#1a1a1a'
                CONSTRAINT invoice_designs_primary_color_check
                CHECK (primary_color ~ '^#[0-9A-Fa-f]{6}$'),
  accent_color  text NOT NULL DEFAULT '#666666'
                CONSTRAINT invoice_designs_accent_color_check
                CHECK (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
  -- 'Custom' is the font the company uploaded (company_settings.invoice_custom_font_path).
  font_family   text NOT NULL DEFAULT 'Helvetica'
                CONSTRAINT invoice_designs_font_family_check
                CHECK (font_family IN ('Helvetica', 'Times-Roman', 'Courier', 'Source Sans 3', 'Source Serif 4', 'Custom')),
  layout        text NOT NULL DEFAULT 'standard'
                CONSTRAINT invoice_designs_layout_check
                CHECK (layout IN ('standard', 'letter', 'centered')),
  header_text   text
                CONSTRAINT invoice_designs_header_text_check
                CHECK (header_text IS NULL OR char_length(header_text) <= 200),
  footer_text   text
                CONSTRAINT invoice_designs_footer_text_check
                CHECK (footer_text IS NULL OR char_length(footer_text) <= 500),
  -- No longer offered on new documents.
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- Target of the composite keys: a document never points at another company's design.
  CONSTRAINT invoice_designs_id_company_key UNIQUE (id, company_id)
);

COMMENT ON TABLE public.invoice_designs IS
  'Further looks for a company''s invoice PDFs (logo, colours, font, layout, header and footer line). The standard look is company_settings. Archived, never deleted.';

CREATE UNIQUE INDEX invoice_designs_one_live_per_name
  ON public.invoice_designs (company_id, lower(name))
  WHERE archived_at IS NULL;

ALTER TABLE public.invoice_designs ENABLE ROW LEVEL SECURITY;

CREATE POLICY invoice_designs_select ON public.invoice_designs
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- The invoicing role chooses a design and prints it (20261027130000).
CREATE POLICY invoice_designs_select_invoicer ON public.invoice_designs
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.invoicer_company_ids()));

-- Owners and admins, like the look in company_settings.
CREATE POLICY invoice_designs_insert ON public.invoice_designs
  FOR INSERT TO authenticated
  WITH CHECK (public.user_is_company_admin(company_id));

CREATE POLICY invoice_designs_update ON public.invoice_designs
  FOR UPDATE TO authenticated
  USING (public.user_is_company_admin(company_id))
  WITH CHECK (public.user_is_company_admin(company_id));

REVOKE ALL ON TABLE public.invoice_designs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.invoice_designs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.invoice_designs TO service_role;
-- no-grant: anon on public.invoice_designs (company data: signed-in members and the service role only)

CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_designs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

-- Archived migration-reset source companies are static (20260818084050).
CREATE TRIGGER invoice_designs_block_migration_reset_source_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_designs
  FOR EACH ROW EXECUTE FUNCTION public.block_migration_reset_source_mutation();

CREATE TRIGGER set_updated_at_invoice_designs
  BEFORE UPDATE ON public.invoice_designs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_invoice_designs
  AFTER INSERT OR UPDATE OR DELETE ON public.invoice_designs
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- A design is archived, never deleted; it goes only with its company. An
-- invoice or a schedule that names one stops that (NO ACTION; the sandbox
-- teardown removes both first). Orders go in the same DELETE FROM companies as
-- the designs, in no order one can rely on, so an order lets go of its design.
ALTER TABLE public.invoices
  ADD COLUMN invoice_design_id uuid,
  ADD CONSTRAINT invoices_invoice_design_fkey
    FOREIGN KEY (invoice_design_id, company_id)
    REFERENCES public.invoice_designs (id, company_id) NOT VALID;

ALTER TABLE public.sales_orders
  ADD COLUMN invoice_design_id uuid,
  ADD CONSTRAINT sales_orders_invoice_design_fkey
    FOREIGN KEY (invoice_design_id, company_id)
    REFERENCES public.invoice_designs (id, company_id)
    ON DELETE SET NULL (invoice_design_id) NOT VALID;

ALTER TABLE public.recurring_invoice_schedules
  ADD COLUMN invoice_design_id uuid,
  ADD CONSTRAINT recurring_invoice_schedules_invoice_design_fkey
    FOREIGN KEY (invoice_design_id, company_id)
    REFERENCES public.invoice_designs (id, company_id) NOT VALID;

COMMENT ON COLUMN public.invoices.invoice_design_id IS
  'The look this document prints in (invoice_designs). NULL: the standard look in company_settings.';
COMMENT ON COLUMN public.sales_orders.invoice_design_id IS
  'The look the order confirmation prints in and the order''s invoices are created with. NULL: the standard look.';
COMMENT ON COLUMN public.recurring_invoice_schedules.invoice_design_id IS
  'The look the schedule''s invoices are created with. NULL: the standard look.';

NOTIFY pgrst, 'reload schema';
