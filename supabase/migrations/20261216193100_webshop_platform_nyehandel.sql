-- The Nyehandel sync (src/extensions/general/nyehandel) stores its orders and
-- refunds as rows of the Orders page with platform 'nyehandel'. The platform
-- CHECK constraints enumerate the platforms (latest 20261212170000), so
-- without this every such insert is refused at the database, and so is the
-- store's settings row (its payment accounts and its accounts per country).
-- webshop_payouts is left alone: this feed stores no payouts.
--
-- Each list is the constraint's current one plus 'nyehandel'. Added NOT VALID,
-- so this migration reads no row under its ACCESS EXCLUSIVE lock and binds
-- every new and changed row at once; 20261216193200 validates both in a
-- transaction of its own.
--
-- pg-test: tests/pg/nyehandel-connections.pg.test.ts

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
    CHECK (platform IN ('woocommerce', 'shopify', 'nyehandel', 'zettle', 'kustom', 'api'))
    NOT VALID;

  ALTER TABLE public.webshop_store_settings
    DROP CONSTRAINT IF EXISTS webshop_store_settings_platform_check;
  ALTER TABLE public.webshop_store_settings
    ADD CONSTRAINT webshop_store_settings_platform_check
    CHECK (platform IN ('woocommerce', 'shopify', 'nyehandel', 'zettle', 'kustom', 'api'))
    NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
