-- Tjänster utomlands on the customer card (ML 2023:200 6 kap. 58-59 §§).
-- pg-test: tests/pg/customer-services-supplied-abroad.pg.test.ts
--
-- customers.services_supplied_abroad: the seller's statement that this
-- private customer lives outside the EU and buys services that 6 kap. 59 §
-- lists (rights and licences, advertising, advice and consulting, legal and
-- audit work, data processing and information, and the rest) and that are not
-- used in Sweden. 6 kap. 58 § makes them supplied abroad, so the customer's
-- invoices default to 0 % without Swedish VAT, book on 3305 and land in
-- ruta 40, with the notice "Tjänst tillhandahållen utomlands, ej svensk moms,
-- ML 6 kap. 58-59 §§" (lib/invoices/vat-rules.ts).
--
-- Only a private person can hold it: the CHECK refuses it on every other
-- customer_type. That the country is outside the EU is read by the
-- application on every use (lib/vat/services-supplied-abroad.ts), so a card
-- whose country moves into the EU gets Swedish VAT again; the customer
-- commands also clear the statement on such a change.
--
-- false for every existing customer and nothing is backfilled: no invoice
-- changes treatment until someone ticks the choice.
--
-- A column on an existing table: the table's RLS policies and grants cover it.
--
-- customers is read on every invoice page: fail the migration job instead of
-- queueing those reads behind it. A boolean with a constant default is a
-- catalogue change only, and the CHECK is added NOT VALID, so nothing here
-- reads the table; 20261204141100 validates it under the weaker lock.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS services_supplied_abroad boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'customers_services_supplied_abroad_check'
      AND conrelid = 'public.customers'::regclass
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_services_supplied_abroad_check
      CHECK (NOT services_supplied_abroad OR customer_type = 'individual')
      NOT VALID;
  END IF;
END
$$;

COMMENT ON COLUMN public.customers.services_supplied_abroad IS
  'Tjänster utomlands (ML 6 kap. 58-59 §§): this private customer lives outside the EU and buys services 6 kap. 59 § lists, not used in Sweden. Its invoices default to 0 % without Swedish VAT (ruta 40). Only for customer_type individual.';

NOTIFY pgrst, 'reload schema';
