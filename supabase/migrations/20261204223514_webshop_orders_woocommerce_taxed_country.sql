-- WooCommerce order rows carry the country the sale is taxed in, like Shopify
-- rows: customer_country becomes the shipping (destination) country, or the
-- billing country of an order without a shipping line
-- (src/lib/webshop-orders/country-routing.ts: taxedCountryOf). The country
-- rules (webshop_store_settings.country_account_rules) and the OSS underlag
-- key on it.
--
-- customer_country_taxed says which reading a WooCommerce row holds. Rows
-- synced before this change hold the BILLING country, which does not say
-- where the goods went, so they read false: the country rules never route
-- them, and in a store with rules for abroad their destination reads as
-- unknown until the sync reads the order again and stores the shipping
-- country with true. A booked row keeps the country it was booked with. The
-- other platforms' rows read false and do not use it: a Shopify row always
-- holds the taxed country.
--
-- customer_address_country completes the billing address on WooCommerce
-- order rows (customer_address_line1, line2, postal code, city): a customer
-- that Skapa faktura creates from the order keeps getting the billing
-- country now that customer_country is the destination. Existing rows read
-- null until the sync reads their order again; the route then falls back to
-- customer_country, which on those rows is the billing country.
--
-- Not financial fields: the freeze trigger does not cover them.

alter table public.webshop_orders
  add column customer_country_taxed boolean not null default false,
  add column customer_address_country text;

comment on column public.webshop_orders.customer_country_taxed is
  'WooCommerce: customer_country is the country the sale is taxed in (shipping country, or billing country of an order without a shipping line). False on rows synced before the sync read the shipping address (billing country) and on other platforms.';
comment on column public.webshop_orders.customer_address_country is
  'Billing country from the store (WooCommerce billing.country), beside the billing address lines; a customer created from the order gets it.';

NOTIFY pgrst, 'reload schema';
