-- Multi-store Shopify: a company may connect several Shopify stores.
--
-- Same step WooCommerce took in 20260811073422: the one-active-connection-
-- per-company limit falls. Everything downstream is already per store: order
-- rows carry store_scope (the shop's myshopify.com domain), store settings and
-- day vouchers are keyed by (platform, store_scope), and the sync, backfill,
-- nightly toggle and disconnect routes take a connection_id.
--
-- The other uniqueness stays: a store may still be actively connected to at
-- most ONE company (shopify_connections_shop_active_uniq), since two
-- companies importing the same order stream would double-book it, and the
-- (company_id, external_id) unique index on webshop_orders keeps per-company
-- dedup intact regardless of connection count.

drop index if exists public.shopify_connections_one_active_per_company;
