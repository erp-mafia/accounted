SELECT set_config('lock_timeout', '5s', true);

-- Whether a byrå's client company is a year-end client (årskund).
-- pg-test: tests/pg/byra-annual-client.pg.test.ts
--
-- A byrå has two kinds of client: the ones whose books it keeps through the
-- year, and the ones it only closes the year for. The client list could not
-- tell them apart, so the byrå kept that in another system.
--
--   byra_annual_client
--     TRUE for a year-end client, FALSE (the default) for every other. A label
--     the byrå sets: nothing reads it to decide access, features or price.
--
-- On companies next to byra_client_number, and under the same rules: it
-- belongs to the company's current team. When the company moves to another team
-- (or leaves its byrå) the trigger below clears it, so a new byrå never sees
-- the previous one's label. Writable under the existing companies_update policy
-- (company admins, which team sync makes every byrå owner/admin in each
-- client); the cockpit's write door, PUT /api/clients/:companyId/annual-client,
-- narrows that to the byrå's owners and admins for the byrå's own clients.
--
-- A constant default is stored in the catalogue, so the ALTER rewrites nothing.

ALTER TABLE public.companies
  ADD COLUMN byra_annual_client boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.companies.byra_annual_client IS
  'The byrå marks this client company as a year-end client (årskund). A label only: it decides no access, feature or price. Cleared when team_id changes.';

CREATE OR REPLACE FUNCTION public.companies_byra_annual_client_follows_team()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.byra_annual_client := false;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.companies_byra_annual_client_follows_team() IS
  'BEFORE UPDATE OF team_id on companies: clears the previous team''s byra_annual_client when the company changes team.';

CREATE TRIGGER companies_byra_annual_client_follows_team
  BEFORE UPDATE OF team_id ON public.companies
  FOR EACH ROW
  WHEN (OLD.team_id IS DISTINCT FROM NEW.team_id)
  EXECUTE FUNCTION public.companies_byra_annual_client_follows_team();

NOTIFY pgrst, 'reload schema';
