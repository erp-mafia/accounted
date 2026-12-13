-- Whether every line of a webshop order ships, as the store stated it
-- (Shopify: every line's requiresShipping is true): the order holds goods
-- only. The order row and its refund rows carry it.
--
-- The OSS underlag splits a country's sales into goods and services (ML 22
-- kap. 37 §). ships_nothing (20261119091742) answers for services alone: its
-- false also covers a row stored before that column, an order that holds both
-- goods and services, a line the store did not flag, and a platform that does
-- not say. So false is no statement of goods. Goods gets a statement of its
-- own here, and an order with neither is "not stated"
-- (src/lib/webshop-orders/country-routing.ts: orderSupplyOf).
--
-- Every row stored before this reads false until the sync reads its order
-- again: not stated, unless ships_nothing already says services. A booked row
-- gets it filled in then, once, and a sync never changes or clears it after
-- that. No account choice reads this column.
--
-- Not a financial field: the freeze trigger does not cover it. A column with a
-- constant default rewrites no row, and code that does not know the column
-- keeps writing rows, stored as not stated.
--
-- webshop_orders is written by every store sync and read by the Orders page:
-- fail the migration job instead of queueing them behind a long lock.
--
-- pg-test: tests/pg/webshop-orders.pg.test.ts

SET lock_timeout = '5s';

alter table public.webshop_orders
  add column ships_everything boolean not null default false;

comment on column public.webshop_orders.ships_everything is
  'Shopify: every line of the order needs shipping (goods only); refund rows take their order''s. False when a line does not ship, when unknown, and for platforms that do not say.';

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
