-- A partner OAuth client may give the keys it mints for users who work in a
-- byrå team a per-minute limit of their own (api_keys.rate_limit_rpm), set by
-- the token endpoint when the key is created. Rotation keeps the same key row,
-- so the limit holds for the life of the grant. NULL, the default, leaves every
-- key at the column default. The bound matches PARTNER_RATE_LIMIT_MAX in
-- src/lib/auth/oauth-partner-clients.ts.
--
-- Hot-ish table (read on every partner exchange): fail fast rather than queue.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.oauth_partner_clients
  ADD COLUMN byra_rate_limit_rpm integer,
  ADD CONSTRAINT oauth_partner_clients_byra_rate_limit_rpm_range
    CHECK (byra_rate_limit_rpm IS NULL OR byra_rate_limit_rpm BETWEEN 100 AND 1000);

COMMENT ON COLUMN public.oauth_partner_clients.byra_rate_limit_rpm IS
  'Per-minute limit for keys minted through this client for users in a byrå team (api_keys.rate_limit_rpm). NULL keeps the column default.';

NOTIFY pgrst, 'reload schema';
