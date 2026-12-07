-- A received self-billed invoice's number is registered once per customer.
-- pg-test: covered-by tests/pg/self-billing-invoice.pg.test.ts
--
-- A received självfaktura carries the customer's number in
-- external_invoice_number. Registering the same document twice (an agent
-- retrying, two approvals at once) books the sale twice, so a new
-- registration whose number, trimmed, is already registered for the same
-- company and customer is refused with 23505 and
-- SELF_BILLED_INVOICE_DUPLICATE (lib/invoices/self-billed-sale.ts maps it).
--
-- Why a trigger and not a unique index: a unique index cannot be built where
-- two rows already share a number, and those rows are issued, often posted,
-- invoices that are never renumbered or deleted. The migration would then
-- fail, and with it every migration after it, in production and in every
-- self-hosted upgrade. The trigger leaves existing rows as they are and
-- checks each new or changed one against all rows, old duplicates included.
--
-- "Trimmed" means leading and trailing whitespace of any kind ([[:space:]],
-- tabs and line breaks included), as the API's .trim() does; btrim() would
-- take spaces only and miss an older row stored with a tab.
--
-- Concurrency: the check takes a transaction advisory lock on the key before
-- it reads, so a second registration of the same number waits for the first
-- to commit and then sees it (READ COMMITTED takes a new snapshot per
-- statement).
--
-- A credited registration does not count: when a registration was wrong, it
-- is credited and the same document is registered again under its own
-- number (a credit note is an invoice of our own, not self-billed). An
-- update is checked only when it changes the key or takes a row out of
-- credited, so paying or crediting a row that already shares its number
-- keeps working.

CREATE OR REPLACE FUNCTION public.refuse_duplicate_self_billed_number()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_number text := regexp_replace(NEW.external_invoice_number, '^[[:space:]]+|[[:space:]]+$', '', 'g');
BEGIN
  IF NOT NEW.is_self_billed
     OR v_number IS NULL
     OR NEW.company_id IS NULL
     OR NEW.customer_id IS NULL
     OR NEW.status = 'credited' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.is_self_billed
     AND OLD.company_id IS NOT DISTINCT FROM NEW.company_id
     AND OLD.customer_id IS NOT DISTINCT FROM NEW.customer_id
     AND regexp_replace(OLD.external_invoice_number, '^[[:space:]]+|[[:space:]]+$', '', 'g') IS NOT DISTINCT FROM v_number
     AND OLD.status IS DISTINCT FROM 'credited' THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'self_billed_number:' || NEW.company_id::text || ':' || NEW.customer_id::text || ':' || v_number, 0));

  IF EXISTS (
    SELECT 1
      FROM public.invoices i
     WHERE i.company_id = NEW.company_id
       AND i.customer_id = NEW.customer_id
       AND i.is_self_billed
       AND regexp_replace(i.external_invoice_number, '^[[:space:]]+|[[:space:]]+$', '', 'g') = v_number
       AND i.status <> 'credited'
       AND i.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'SELF_BILLED_INVOICE_DUPLICATE: invoice number % is already registered for this customer', v_number
      USING ERRCODE = 'unique_violation';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.refuse_duplicate_self_billed_number() IS
  'Refuses a received self-billed invoice whose trimmed number is already registered, not credited, for the same company and customer. Existing duplicates stay; see 20261207210000.';

DROP TRIGGER IF EXISTS invoices_self_billed_number_once ON public.invoices;
CREATE TRIGGER invoices_self_billed_number_once
  BEFORE INSERT OR UPDATE OF external_invoice_number, customer_id, company_id, is_self_billed, status
  ON public.invoices
  FOR EACH ROW
  WHEN (NEW.is_self_billed IS TRUE)
  EXECUTE FUNCTION public.refuse_duplicate_self_billed_number();
