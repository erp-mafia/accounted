-- The Nyehandel order feed joins the paid plan and the trial as the capability
-- 'nyehandel_sync' (src/lib/entitlements/keys.ts PAID_CAPABILITIES, so the
-- Stripe subscription sync writes it on the next subscription event), like
-- the WooCommerce and Shopify feeds before it.
--
-- 1. seed_trial_capability_grants() from its latest body (20261028130000)
--    with the key added to the VALUES list; nothing else changed.
-- 2. create_byra_account() from its latest body (20261207181500) with the key
--    added to the ARRAY; nothing else changed. CREATE OR REPLACE keeps its
--    grants.
-- 3. Backfill: every active grant of shopify_sync (the nearest sibling: the
--    trial, the Stripe sync, operator grants and byra team agreements all
--    write it) gets a nyehandel_sync grant with the SAME source, scope
--    (company or team) and expiry, so it ends with the rest of the plan or
--    trial. Connector rows are skipped, and an expired grant gives nothing.
--
-- A grant switches nothing on by itself: the feed also needs a store that a
-- person connects, on an installation that has the extension's key.
--
-- pg-test: covered-by tests/pg/capability-nyehandel-seed.pg.test.ts

CREATE OR REPLACE FUNCTION public.seed_trial_capability_grants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Byrå-team companies are covered by the team's agreement (WL-10):
  -- no company-scoped trial, so no trial-expiry noise toward byrå clients.
  IF NEW.team_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.teams t
    WHERE t.id = NEW.team_id
      AND t.kind = 'byra'
  ) THEN
    RETURN NEW;
  END IF;
  -- Full PAID set as of 20261216193300; keep this VALUES list in step with
  -- lib/entitlements/keys.ts TRIAL_CAPABILITIES whenever a key is added.
  INSERT INTO public.capability_grants (company_id, capability_key, source, expires_at)
  SELECT NEW.id, k.key, 'trial', NEW.created_at + interval '30 days'
  FROM (VALUES
    ('ai'),
    ('bank_sync'),
    ('skatteverket'),
    ('email_send'),
    ('stripe_payments'),
    ('woocommerce_sync'),
    ('shopify_sync'),
    ('nyehandel_sync'),
    ('zettle_sync'),
    ('multi_user'),
    ('collections'),
    ('signing')
  ) AS k(key)
  ON CONFLICT (company_id, team_id, capability_key, source) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_byra_account(p_owner_email text, p_name text)
RETURNS TABLE (byra_team_id uuid, owner_user_id uuid, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_name  text := btrim(coalesce(p_name, ''));
  v_email text := lower(btrim(coalesce(p_owner_email, '')));
  v_owner uuid;
  v_found integer;
  v_team  uuid;
BEGIN
  IF auth.uid() IS NOT NULL OR coalesce(auth.role(), '') IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'byrå accounts are created by Accounted; a user session cannot create one'
      USING ERRCODE = '42501';
  END IF;

  IF v_name = '' THEN
    RAISE EXCEPTION 'a byrå account needs a name' USING ERRCODE = '22023';
  END IF;

  SELECT min(u.id::text)::uuid, count(*) INTO v_owner, v_found
    FROM auth.users u
   WHERE lower(u.email) = v_email;

  IF v_found = 0 THEN
    RAISE EXCEPTION 'no user signs in with that address' USING ERRCODE = 'P0002';
  END IF;
  IF v_found > 1 THEN
    RAISE EXCEPTION 'more than one user signs in with that address' USING ERRCODE = 'P0003';
  END IF;

  -- One call per owner at a time: a second call waits here and then finds
  -- the team the first one made.
  PERFORM pg_advisory_xact_lock(hashtext('create_byra_account'), hashtext(v_owner::text));

  SELECT t.id INTO v_team
    FROM public.teams t
    JOIN public.team_members m ON m.team_id = t.id
   WHERE m.user_id = v_owner
     AND m.role = 'owner'
     AND t.kind = 'byra'
   ORDER BY t.created_at, t.id
   LIMIT 1;

  IF v_team IS NOT NULL THEN
    RETURN QUERY SELECT v_team, v_owner, false;
    RETURN;
  END IF;

  INSERT INTO public.teams (name, created_by, kind)
  VALUES (v_name, v_owner, 'byra')
  RETURNING id INTO v_team;

  INSERT INTO public.team_members (team_id, user_id, role, all_companies)
  VALUES (v_team, v_owner, 'owner', true);

  INSERT INTO public.capability_grants (team_id, company_id, capability_key, source, expires_at, metadata)
  SELECT v_team, NULL, k, 'manual', NULL, jsonb_build_object('reason', 'byra_setup')
    FROM unnest(ARRAY[
      'ai',
      'bank_sync',
      'skatteverket',
      'email_send',
      'stripe_payments',
      'woocommerce_sync',
      'shopify_sync',
      'nyehandel_sync',
      'zettle_sync',
      'multi_user',
      'collections',
      'signing',
      'custom_sender_domain'
    ]) AS k
  ON CONFLICT (company_id, team_id, capability_key, source) DO NOTHING;

  RETURN QUERY SELECT v_team, v_owner, true;
END;
$$;

INSERT INTO public.capability_grants
  (company_id, team_id, capability_key, source, granted_at, expires_at, metadata)
SELECT
  g.company_id,
  g.team_id,
  'nyehandel_sync',
  g.source,
  now(),
  g.expires_at,
  jsonb_build_object(
    'backfilled_from', 'shopify_sync',
    'backfill_migration', '20261216193300'
  )
FROM public.capability_grants g
WHERE g.capability_key = 'shopify_sync'
  AND g.source IN ('trial', 'stripe', 'manual', 'comp')
  AND (g.expires_at IS NULL OR g.expires_at > now())
ON CONFLICT (company_id, team_id, capability_key, source) DO NOTHING;

NOTIFY pgrst, 'reload schema';
