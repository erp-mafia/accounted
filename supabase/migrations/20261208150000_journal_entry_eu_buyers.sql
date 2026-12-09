-- journal_entry_eu_buyers: the buyer of an EU sale booked without a customer
-- invoice in the register, named on the verifikat so the periodisk
-- sammanställning can file it.
--
-- The PS lists EU sales per buyer VAT number (SFL 35 kap). It finds the buyer
-- through the invoice register only: the engine's own entries, a linked
-- invoice or invoice payment, and the storno/rättelse chain of either. A sale
-- booked by hand, imported with SIE or migrated from another system has no
-- register invoice, so it was reported as UNATTRIBUTED_EU_SALE with no way to
-- name the buyer in Accounted; the one link the warning pointed at, register
-- a booked invoice, refuses every kontantmetod company.
--
-- One row per sale: keyed on the original verifikat of a rättelse chain (the
-- application writes the chain root), so its storno and its correction are
-- filed under the same buyer, the way an invoice link is inherited. The
-- verifikat itself is never changed (BFL 5 kap 5 §): this is a sidecar beside
-- it, like journal_entry_no_doc_required, and the audit_log trigger records
-- who set, changed or removed it.
--
-- A customer named as a buyer is kept, like a customer on an invoice: the
-- customer card is where the buyer's VAT number of a filed list lives. The
-- FK is NO ACTION (checked at the end of the statement, so deleting a whole
-- company still cascades), and the delete guard
-- (lib/customers/delete-guard.ts) refuses with CUSTOMER_IS_EU_SALE_BUYER
-- before the database has to. A merge archives the duplicate and leaves the
-- row on it; the PS files it under the surviving card.
--
-- pg-test: covered-by tests/pg/journal-entry-eu-buyers.pg.test.ts

CREATE TABLE public.journal_entry_eu_buyers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_entry_id uuid NOT NULL UNIQUE REFERENCES public.journal_entries(id) ON DELETE CASCADE,
  company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  customer_id      uuid NOT NULL REFERENCES public.customers(id),
  user_id          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.journal_entry_eu_buyers IS
  'The buyer (a customer of the same company) of an EU sale booked without a register invoice, keyed on the original verifikat of its rättelse chain. Read by the periodisk sammanställning; never changes the verifikat.';

CREATE INDEX idx_journal_entry_eu_buyers_company ON public.journal_entry_eu_buyers(company_id);
CREATE INDEX idx_journal_entry_eu_buyers_customer ON public.journal_entry_eu_buyers(customer_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.journal_entry_eu_buyers TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.journal_entry_eu_buyers TO authenticated;

-- The verifikat and the customer belong to the row's company. Checked here
-- and not only in the policies, because the v1 and MCP doors write with the
-- service role, which RLS does not see. Runs as the caller: a member reads
-- only their own companies' verifikat and customers, so another company's
-- row fails the same way a missing one does. An update changes the buyer
-- only: a row is never moved to another company or another verifikat, so
-- each company's audit_log holds the whole history of its own rows.
CREATE OR REPLACE FUNCTION public.journal_entry_eu_buyers_same_company()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.company_id IS DISTINCT FROM OLD.company_id
          OR NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id) THEN
    RAISE EXCEPTION 'journal_entry_eu_buyers: a buyer row stays on its verifikat and company; name the buyer on the other verifikat instead'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.journal_entries je
    WHERE je.id = NEW.journal_entry_id AND je.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'journal_entry_eu_buyers: verifikat % is not a verifikat of company %', NEW.journal_entry_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.customers c
    WHERE c.id = NEW.customer_id AND c.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'journal_entry_eu_buyers: customer % is not a customer of company %', NEW.customer_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER journal_entry_eu_buyers_same_company
  BEFORE INSERT OR UPDATE ON public.journal_entry_eu_buyers
  FOR EACH ROW EXECUTE FUNCTION public.journal_entry_eu_buyers_same_company();

ALTER TABLE public.journal_entry_eu_buyers ENABLE ROW LEVEL SECURITY;

CREATE POLICY journal_entry_eu_buyers_select ON public.journal_entry_eu_buyers
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY journal_entry_eu_buyers_insert ON public.journal_entry_eu_buyers
  FOR INSERT WITH CHECK (public.caller_can_write_company(company_id) AND user_id = auth.uid());

CREATE POLICY journal_entry_eu_buyers_update ON public.journal_entry_eu_buyers
  FOR UPDATE USING (public.caller_can_write_company(company_id))
  WITH CHECK (public.caller_can_write_company(company_id) AND user_id = auth.uid());

CREATE POLICY journal_entry_eu_buyers_delete ON public.journal_entry_eu_buyers
  FOR DELETE USING (public.caller_can_write_company(company_id));

CREATE TRIGGER journal_entry_eu_buyers_updated_at
  BEFORE UPDATE ON public.journal_entry_eu_buyers
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_journal_entry_eu_buyers
  AFTER INSERT OR UPDATE OR DELETE ON public.journal_entry_eu_buyers
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

NOTIFY pgrst, 'reload schema';
