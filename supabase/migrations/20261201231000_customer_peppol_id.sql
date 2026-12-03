-- Peppol-id on the customer card.
-- pg-test: tests/pg/customer-peppol-id.pg.test.ts
--
-- customers.peppol_id: the customer's own Peppol participant id, stored as
-- scheme:identifier (0088:7300010000001 for a GLN). An e-invoice to the
-- customer is addressed to it (the buyer's EndpointID, the recipient lookup
-- and the delivery) instead of scheme 0007 and the org number
-- (lib/invoices/peppol-identifiers.ts buyerPeppolParticipant). NULL addresses
-- it to the org number, as before.
--
-- Every writer stores what parseCustomerPeppolId answers. The CHECK is the
-- shape that parser can answer: a four-digit scheme, a colon and an
-- identifier without whitespace of at most 64 characters; under 0007 the ten
-- digits of an organisationsnummer, under 0088 the thirteen digits of a GLN.
--
-- NULL for every existing customer and nothing is backfilled: no invoice
-- changes recipient until someone sets the field.
--
-- A column on an existing table: the table's RLS policies and grants cover it.
--
-- customers is read on every invoice page: fail the migration job instead of
-- queueing those reads behind it. The column is nullable with no default
-- (catalogue only) and the CHECK is added NOT VALID, so nothing here reads
-- the table; 20261201231100 validates it under the weaker lock.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS peppol_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'customers_peppol_id_check'
      AND conrelid = 'public.customers'::regclass
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_peppol_id_check
      CHECK (
        peppol_id ~ '^[0-9]{4}:[^[:space:]]{1,64}$'
        AND (peppol_id !~ '^0007:' OR peppol_id ~ '^0007:[0-9]{10}$')
        AND (peppol_id !~ '^0088:' OR peppol_id ~ '^0088:[0-9]{13}$')
      )
      NOT VALID;
  END IF;
END
$$;

COMMENT ON COLUMN public.customers.peppol_id IS
  'The customer''s own Peppol participant id, scheme:identifier (0088:7300010000001). E-invoices to the customer are addressed to it instead of scheme 0007 and the org number. Null = the org number.';

NOTIFY pgrst, 'reload schema';
