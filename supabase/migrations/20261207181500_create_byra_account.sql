-- create_byra_account: the ops action that sets up a byrå account.
--
-- A byrå account is a team of kind 'byra' with its owner as the one member
-- (all companies) and the byrå's capability grants on the team: every paid
-- capability plus the own sending domain, source 'manual', no end date,
-- reason 'byra_setup'. The team insert itself adds multi_user
-- (trg_seed_byra_team_multi_user), so the account ends with one grant per
-- key in src/lib/entitlements/keys.ts BYRA_ACCOUNT_CAPABILITIES.
--
-- Takes an existing user's login address and the byrå's name, and does all
-- of it in one transaction. Idempotent: when that user already owns a byrå
-- team, it returns that team and changes nothing. The person's own personal
-- team and companies stay where they are; a client company comes into the
-- byrå through the app (Klienter, take in an existing company).
--
-- The ops path only, like a byrå team insert (enforce_team_kind_ops_only_on_insert):
-- EXECUTE for the service role (and the owner, in the SQL editor), never a
-- user session or the anon key. SECURITY DEFINER because it reads
-- auth.users to find the owner by address.
--
-- pg-test: tests/pg/create-byra-account.pg.test.ts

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

COMMENT ON FUNCTION public.create_byra_account(text, text) IS
  'Ops only: create a byrå account (team kind byra, the owner, the byrå grants) for an existing user, in one transaction. Returns the existing byrå team when the user already owns one.';

REVOKE ALL ON FUNCTION public.create_byra_account(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_byra_account(text, text) FROM anon;
REVOKE ALL ON FUNCTION public.create_byra_account(text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.create_byra_account(text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
