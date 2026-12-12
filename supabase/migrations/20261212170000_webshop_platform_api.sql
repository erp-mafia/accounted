-- Orders and refunds a merchant's own system sends over the API
-- (PUT /api/v1/companies/{companyId}/webshop-orders, operation
-- webshop-orders.import) land on the Orders page as rows of their own
-- platform, 'api'. The platform CHECK constraints enumerate the platforms
-- (20261123173800, 20261128091537), so without this every such insert is
-- refused at the database, and so is the store's settings row (its payment
-- accounts and its accounts per country). An api store has no connection
-- table: its rows arrive in requests, so nothing else that enumerates the
-- integrations changes.
--
-- webshop_payouts takes the platform as well, so the three checks change in
-- one step; nothing writes such a payout yet.
--
-- Each list is the constraint's current one plus 'api'. Added NOT VALID, so
-- this migration reads no row under its ACCESS EXCLUSIVE lock and binds every
-- new and changed row at once; 20261212170100 validates the three in a
-- transaction of its own. webshop_payouts_platform_check is the name
-- Postgres gave the inline column check of 20261128091537; the pg test
-- proves all three tables take the new value, so an old list left in force
-- under another name would fail it.
--
-- pg-test: tests/pg/webshop-orders-api-platform.pg.test.ts

-- webshop_orders is written by every store sync and read by the Orders page:
-- fail the migration job instead of queueing them behind a long lock. Set in
-- the same block as the changes, so it holds however the runner groups the
-- statements.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE public.webshop_orders
    DROP CONSTRAINT IF EXISTS webshop_orders_platform_check;
  ALTER TABLE public.webshop_orders
    ADD CONSTRAINT webshop_orders_platform_check
    CHECK (platform IN ('woocommerce', 'shopify', 'zettle', 'kustom', 'api'))
    NOT VALID;

  ALTER TABLE public.webshop_store_settings
    DROP CONSTRAINT IF EXISTS webshop_store_settings_platform_check;
  ALTER TABLE public.webshop_store_settings
    ADD CONSTRAINT webshop_store_settings_platform_check
    CHECK (platform IN ('woocommerce', 'shopify', 'zettle', 'kustom', 'api'))
    NOT VALID;

  ALTER TABLE public.webshop_payouts
    DROP CONSTRAINT IF EXISTS webshop_payouts_platform_check;
  ALTER TABLE public.webshop_payouts
    ADD CONSTRAINT webshop_payouts_platform_check
    CHECK (platform IN ('kustom', 'shopify', 'api'))
    NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
