-- Migration: a byrå chooses which client companies keep full access, and who pays
--
-- A byrå's licence is team-scoped manual grants (lib/entitlements/team-agreement.ts).
-- While they hold, every client company has full access; once they expire (the end
-- of a byrå's test), every client falls back to the free plan and nothing lets the
-- byrå turn one back on. This adds what the byrå chooses with:
--
--   1. team_subscriptions: the byrå's own Stripe customer and its one subscription
--      for client companies, whose quantity is the number of companies the byrå
--      pays for. A mirror the Stripe webhook writes, as company_subscriptions is
--      for a company's own subscription.
--   2. byra_company_payers: one row per client company the byrå has chosen for.
--      'byra': the byrå pays, counted in its subscription. 'company': the byrå
--      asked the company to start its own subscription; requested_at is when the
--      last mail went. No row: nothing chosen yet.
--      A migration reset moves the row to the replacement company with the
--      company's grants (byra_company_payers_follow_migration_reset).
--   3. capability_grants.source 'byra': the full access a byrå-paid company holds,
--      company-scoped, written from the byrå's subscription state
--      (lib/stripe/team-subscription.ts), as source 'stripe' is from a company's own.
--
-- Service role only: the byrå routes authorize the caller (the byrå's owner or
-- admin), and every read goes through them.
--
-- capability_grants is read on every request: the two CHECKs are added NOT
-- VALID here and validated in 20261203190100 under the weaker lock, and the
-- lock is waited for at most 5 s, so the job fails rather than queue reads.
--
-- pg-test: tests/pg/byra-company-payers.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. team_subscriptions
-- =============================================================================

CREATE TABLE public.team_subscriptions (
  team_id                 uuid PRIMARY KEY REFERENCES public.teams(id) ON DELETE CASCADE,
  stripe_customer_id      text,
  stripe_subscription_id  text,
  -- The price the byrå's subscription is on: it keeps it when the byrå price
  -- changes, as a company's subscription keeps its own.
  stripe_price_id         text,
  status                  text,
  current_period_end      timestamptz,
  quantity                integer CHECK (quantity IS NULL OR quantity >= 0),
  -- A byrå manager's change to the subscription holds this for its few
  -- seconds, so two changes never count the companies past each other.
  locked_until            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.team_subscriptions IS
  'A byrå team''s Stripe customer and its one subscription for client companies '
  '(quantity = companies the byrå pays for, byra_company_payers). Written by the '
  'Stripe webhook and the byrå routes on the service role.';

CREATE UNIQUE INDEX team_subscriptions_subscription
  ON public.team_subscriptions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

CREATE INDEX team_subscriptions_customer
  ON public.team_subscriptions (stripe_customer_id);

ALTER TABLE public.team_subscriptions ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER set_updated_at_team_subscriptions
  BEFORE UPDATE ON public.team_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.team_subscriptions TO service_role;
-- no-grant: authenticated on public.team_subscriptions (service role only: the byrå routes authorize the caller)

-- =============================================================================
-- 2. byra_company_payers
-- =============================================================================

CREATE TABLE public.byra_company_payers (
  company_id    uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  team_id       uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  payer         text NOT NULL CHECK (payer IN ('byra', 'company')),
  chosen_by     uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  chosen_at     timestamptz NOT NULL DEFAULT now(),
  requested_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- Only an ask to the company is mailed.
  CHECK (payer = 'company' OR requested_at IS NULL)
);

COMMENT ON TABLE public.byra_company_payers IS
  'Who pays for a client company''s full access, as its byrå chose: byra (the '
  'byrå''s subscription, team_subscriptions) or company (asked to start its own; '
  'requested_at is the last mail). Service role only.';

CREATE INDEX byra_company_payers_team
  ON public.byra_company_payers (team_id, payer);

ALTER TABLE public.byra_company_payers ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER set_updated_at_byra_company_payers
  BEFORE UPDATE ON public.byra_company_payers
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_company_payers TO service_role;
-- no-grant: authenticated on public.byra_company_payers (service role only: the byrå routes authorize the caller)

-- A migration reset (reset_company_for_migration, from the owner's route or
-- support's SQL) moves the company's grants, its byrå grants among them, to
-- the replacement company and records the reset in company_migration_resets
-- in the same transaction. The byrå's choice moves with them here, or the
-- replacement would lose that access at the byrå's next subscription event.
CREATE OR REPLACE FUNCTION public.byra_company_payers_follow_migration_reset()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE public.byra_company_payers
     SET company_id = NEW.replacement_company_id
   WHERE company_id = NEW.source_company_id;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.byra_company_payers_follow_migration_reset() IS
  'AFTER INSERT on company_migration_resets: the byrå''s choice of who pays for the company moves to the replacement company, as its grants do.';

CREATE TRIGGER byra_company_payers_follow_migration_reset
  AFTER INSERT ON public.company_migration_resets
  FOR EACH ROW
  EXECUTE FUNCTION public.byra_company_payers_follow_migration_reset();

-- =============================================================================
-- 3. capability_grants.source 'byra'
-- =============================================================================

ALTER TABLE public.capability_grants DROP CONSTRAINT capability_grants_source_check;

ALTER TABLE public.capability_grants
  ADD CONSTRAINT capability_grants_source_check
  CHECK (source IN ('trial', 'stripe', 'manual', 'comp', 'connector', 'byra')) NOT VALID;

-- A byrå pays for one company at a time: its grants sit on the company, never on
-- the team (a team grant would cover every client).
ALTER TABLE public.capability_grants
  ADD CONSTRAINT capability_grants_byra_on_company
  CHECK (source <> 'byra' OR company_id IS NOT NULL) NOT VALID;

COMMENT ON COLUMN public.capability_grants.source IS
  'trial | stripe | manual | comp | connector | byra. connector = written by a self-hosted instance''s connector sync from its hosted connector key; expiry doubles as the offline grace. byra = a client company its byrå pays for (byra_company_payers), written from the byrå''s subscription (team_subscriptions).';

NOTIFY pgrst, 'reload schema';
