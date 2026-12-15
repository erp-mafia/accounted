-- Payouts a payment feed stores (lib/webshop-orders/payment-feeds) carry the
-- provider's slug as their platform. webshop_payouts_platform_check lists the
-- platforms (20261128091537, 20261212170000), so without this every such
-- insert is refused at the database.
--
-- The list is the constraint's current one plus 'klarna', 'svea', 'nexi',
-- 'sumup', 'walley' and 'qliro'. Only webshop_payouts changes: a payout of one of
-- these platforms needs no row in webshop_store_settings (its clearing
-- account is resolved without one, lib/webshop-orders/payout-proposals.ts)
-- and none of them writes orders.
--
-- Added NOT VALID, so this migration reads no row under its ACCESS EXCLUSIVE
-- lock and binds every new and changed row at once; 20261214205700 validates
-- it in a transaction of its own.
--
-- pg-test: tests/pg/payment-feed-connections.pg.test.ts

-- webshop_payouts is read by the bank rows' proposals: fail the migration job
-- instead of queueing them behind a long lock. Set in the same block as the
-- change, so it holds however the runner groups the statements.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE public.webshop_payouts
    DROP CONSTRAINT IF EXISTS webshop_payouts_platform_check;
  ALTER TABLE public.webshop_payouts
    ADD CONSTRAINT webshop_payouts_platform_check
    CHECK (platform IN ('kustom', 'shopify', 'api', 'klarna', 'svea', 'nexi', 'sumup', 'walley', 'qliro'))
    NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
