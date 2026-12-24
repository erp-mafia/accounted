-- One person, two logins: merge the other login into the signed-in one.
--
-- A company invitation can only be accepted by an account with the invited
-- address (POST /api/team/accept), so a person invited at a second address
-- gets a second account. Changing the first account's sign-in address to the
-- second one is then refused ("the address belongs to another account"), and
-- until now nothing led on from there.
--
-- The merge is proven from both sides: the request comes from the signed-in
-- session (AAL2 where the account has a second factor, requireAuth), and the
-- other login is proven by a one-time link mailed to its own address and
-- opened in that same session. Mailbox control is what account recovery
-- already trusts for that login, so the merge needs no more than recovery
-- would, and it refuses where recovery would not be enough: the other login
-- has a verified second factor, or a BankID identity.
--
-- What the merge does to the other login (from) for the signed-in one (into):
--   moved     access and the person's own connections: company and team
--             memberships (the stronger role wins; two roles neither of which
--             includes the other keep the survivor's), live employee logins,
--             Skatteverket tokens, mailbox connections, the WhatsApp link, the
--             remembered payment signer, attest limits and substitutes, task
--             rules assigned to them, conversations and formation drafts;
--   revoked   agent connections: an agent identity's sponsor is fixed
--             (agent_identities_guard), so its keys stop and the person
--             connects the agent again from the surviving login;
--   removed   the other login's sessions, identities and per-login settings;
--   kept      every row that records what the other login did (authors,
--             approvers, consents it gave for a company): the history stays
--             true. Its name stays on its profile for that history; its
--             address is cleared, which frees it for the survivor.
-- Deleting the surviving account later erases the merged logins with it
-- (anonymize_user_account below).
--
-- Service role only. The routes (app/api/account/merge/*) check the session
-- with requireAuth and pass its user; no user session calls these functions,
-- so the role and membership triggers that guard sessions are not bypassed
-- for anyone.

CREATE TABLE public.account_merges (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  -- The signed-in login that asked, and survives.
  into_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The login the link went to, retired by the merge.
  from_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The address the link was mailed to, while the request is open. Cleared
  -- when the request is merged or superseded.
  from_email text,
  token_hash text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'merged', 'superseded')),
  expires_at timestamptz NOT NULL,
  merged_at timestamptz,
  -- What the merge moved, revoked and removed, as counts: the record of it.
  outcome jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_merges_two_logins CHECK (into_user_id <> from_user_id),
  CONSTRAINT account_merges_open_has_address CHECK (status <> 'pending' OR from_email IS NOT NULL),
  CONSTRAINT account_merges_merged_at CHECK ((status = 'merged') = (merged_at IS NOT NULL))
);

COMMENT ON TABLE public.account_merges IS
  'Requests to merge another login into the signed-in one, and the record of each merge. Service role only.';

-- One open request per login that asks.
CREATE UNIQUE INDEX account_merges_one_open_per_login
  ON public.account_merges (into_user_id) WHERE status = 'pending';
CREATE INDEX idx_account_merges_from_user_id ON public.account_merges (from_user_id);

ALTER TABLE public.account_merges ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_merges TO service_role;
-- no-grant: authenticated on public.account_merges (service-role only: the merge routes read and write it after requireAuth)
-- no-grant: anon on public.account_merges (service-role only: the merge routes read and write it after requireAuth)

CREATE TRIGGER set_updated_at_account_merges
  BEFORE UPDATE ON public.account_merges
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ─────────────────────────────────────────────────────────────────
-- Why the other login cannot be merged into this one, or NULL when it can.
-- The one definition: the preview and the merge ask it, after the link has
-- proven the mailbox; the request does not, so it tells a stranger nothing.
-- ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.account_merge_blocker(p_into uuid, p_from uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT CASE
    WHEN p_from IS NULL THEN 'no_account'
    WHEN p_into = p_from THEN 'same_account'
    -- A deleted account, or a login already merged into another.
    WHEN EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id IN (p_into, p_from) AND p.anonymized_at IS NOT NULL
    ) OR EXISTS (
      SELECT 1 FROM public.account_merges m
       WHERE m.from_user_id IN (p_into, p_from) AND m.status = 'merged'
    ) THEN 'account_closed'
    -- The link proves the mailbox; a second factor protects more than that.
    WHEN EXISTS (
      SELECT 1 FROM auth.mfa_factors f
       WHERE f.user_id = p_from AND f.status = 'verified'
    ) THEN 'other_has_second_factor'
    -- A personnummer belongs to one login (idx_bankid_identities_pnr_hash):
    -- which login keeps it is not the merge's to decide from a mailbox.
    WHEN EXISTS (
      SELECT 1 FROM public.bankid_identities b WHERE b.user_id = p_from
    ) THEN 'other_has_bankid'
    -- A service account's sponsor is fixed and the account stops without one.
    WHEN EXISTS (
      SELECT 1 FROM public.service_accounts s
       WHERE s.sponsor_user_id = p_from AND s.revoked_at IS NULL
    ) THEN 'other_sponsors_service_account'
    ELSE NULL
  END
$$;

REVOKE ALL ON FUNCTION public.account_merge_blocker(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_merge_blocker(uuid, uuid) TO service_role;

-- ─────────────────────────────────────────────────────────────────
-- Open a request: find the login with the address and store the hash of the
-- link's token. Answers jsonb:
--   { status: 'created', request_id, from_email }  send the mail
--   { status: 'no_account' }                       no login has the address: send nothing,
--                                                  answer as if a link went out
--   { status: 'same_account' }                     the asker's own address
--   { status: 'too_soon' }                         a link went out under a minute ago, or five this hour
-- Nothing here says anything about the other login: whether it has a second
-- factor, BankID or a service account is told only on the page the link
-- opens (account_merge_request_state), to the person holding both the session
-- and the mailbox. A new request replaces the login's open one.
-- ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_account_merge_request(
  p_into uuid,
  p_email text,
  p_token_hash text,
  p_expires_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_email text := lower(btrim(p_email));
  v_from uuid;
  v_id uuid;
BEGIN
  IF p_into IS NULL OR v_email IS NULL OR v_email = '' OR p_token_hash IS NULL THEN
    RAISE EXCEPTION 'create_account_merge_request: login, address and token are required'
      USING ERRCODE = '22023';
  END IF;

  -- Two tabs asking at once queue here.
  PERFORM pg_advisory_xact_lock(hashtextextended('account_merge:' || p_into::text, 0));

  SELECT u.id INTO v_from
    FROM auth.users u
   WHERE lower(u.email) = v_email
   LIMIT 1;

  IF v_from = p_into THEN
    RETURN jsonb_build_object('status', 'same_account');
  END IF;

  -- Every request mails another person's mailbox: one a minute, five an hour.
  -- Counted before the address is looked at any further, so the answer does
  -- not depend on whose address it is.
  IF EXISTS (
    SELECT 1 FROM public.account_merges m
     WHERE m.into_user_id = p_into AND m.created_at > now() - interval '1 minute'
  ) OR (
    SELECT count(*) FROM public.account_merges m
     WHERE m.into_user_id = p_into AND m.created_at > now() - interval '1 hour'
  ) >= 5 THEN
    RETURN jsonb_build_object('status', 'too_soon');
  END IF;

  IF v_from IS NULL THEN
    RETURN jsonb_build_object('status', 'no_account');
  END IF;

  UPDATE public.account_merges
     SET status = 'superseded', from_email = NULL
   WHERE into_user_id = p_into AND status = 'pending';

  INSERT INTO public.account_merges (into_user_id, from_user_id, from_email, token_hash, expires_at)
  VALUES (p_into, v_from, v_email, p_token_hash, p_expires_at)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('status', 'created', 'request_id', v_id, 'from_email', v_email);
END;
$$;

REVOKE ALL ON FUNCTION public.create_account_merge_request(uuid, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_account_merge_request(uuid, text, text, timestamptz) TO service_role;

-- ─────────────────────────────────────────────────────────────────
-- The open request a token names, as seen by the login p_into: the state the
-- confirm page shows and the merge starts from. NULL id when there is none.
-- ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.account_merge_request_state(p_token_hash text, p_into uuid)
RETURNS TABLE (request_id uuid, from_user_id uuid, from_email text, state text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT m.id,
         m.from_user_id,
         m.from_email,
         CASE
           WHEN m.id IS NULL THEN 'not_found'
           WHEN m.status = 'merged' AND m.into_user_id = p_into THEN 'merged'
           WHEN m.status <> 'pending' THEN 'used'
           WHEN m.expires_at <= now() THEN 'expired'
           WHEN m.into_user_id <> p_into THEN 'wrong_account'
           -- The other login changed its address after the link went out: the
           -- link proves a mailbox the login no longer has.
           WHEN NOT EXISTS (
             SELECT 1 FROM auth.users u
              WHERE u.id = m.from_user_id AND lower(u.email) = m.from_email
           ) THEN 'used'
           ELSE coalesce(public.account_merge_blocker(m.into_user_id, m.from_user_id), 'ready')
         END
    FROM (SELECT 1) one
    LEFT JOIN public.account_merges m ON m.token_hash = p_token_hash
$$;

REVOKE ALL ON FUNCTION public.account_merge_request_state(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_merge_request_state(text, uuid) TO service_role;

-- ─────────────────────────────────────────────────────────────────
-- What a merge would move, for the confirm page: the other login's address,
-- its companies and teams with the role each brings, and its agent keys.
-- { state, from_email?, companies?: [{ id, name, role }], teams?: [{ id, name, role }],
--   agent_keys?: n }. Everything but state only while state is 'ready'.
-- ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.account_merge_preview(p_token_hash text, p_into uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  r record;
BEGIN
  SELECT * INTO r FROM public.account_merge_request_state(p_token_hash, p_into);
  IF r.state IS DISTINCT FROM 'ready' THEN
    RETURN jsonb_build_object('state', r.state);
  END IF;

  RETURN jsonb_build_object(
    'state', 'ready',
    'from_email', r.from_email,
    'companies', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'role', cm.role) ORDER BY c.name)
        FROM public.company_members cm
        JOIN public.companies c ON c.id = cm.company_id
       WHERE cm.user_id = r.from_user_id
         AND c.archived_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.company_members mine
            WHERE mine.company_id = cm.company_id AND mine.user_id = p_into
         )
    ), '[]'::jsonb),
    'teams', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'role', tm.role) ORDER BY t.name)
        FROM public.team_members tm
        JOIN public.teams t ON t.id = tm.team_id
       WHERE tm.user_id = r.from_user_id
         AND t.kind = 'byra'
         AND NOT EXISTS (
           SELECT 1 FROM public.team_members mine
            WHERE mine.team_id = tm.team_id AND mine.user_id = p_into
         )
    ), '[]'::jsonb),
    'agent_keys', (
      SELECT count(*) FROM public.api_keys k
       WHERE k.user_id = r.from_user_id AND k.revoked_at IS NULL
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.account_merge_preview(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_merge_preview(text, uuid) TO service_role;

-- Which of two company roles a merged login keeps: the stronger, where one
-- includes the other (owner, admin, member, then viewer and invoicer, which
-- include neither each other: lib/permissions/presets.ts). On a tie the
-- survivor's role stays.
CREATE OR REPLACE FUNCTION public.account_merge_company_role_rank(p_role text)
RETURNS int
LANGUAGE sql
IMMUTABLE
SET search_path TO ''
AS $$
  SELECT CASE p_role
    WHEN 'owner' THEN 4
    WHEN 'admin' THEN 3
    WHEN 'member' THEN 2
    WHEN 'viewer' THEN 1
    WHEN 'invoicer' THEN 1
    ELSE 0
  END
$$;

REVOKE ALL ON FUNCTION public.account_merge_company_role_rank(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_merge_company_role_rank(text) TO service_role;

-- ─────────────────────────────────────────────────────────────────
-- The merge itself, in one transaction. Refusals raise with a DETAIL the
-- route maps: SQLSTATE P0002 'not_found'; 22023 'used', 'expired',
-- 'merged' or a blocker; 42501 'wrong_account'. Answers the outcome jsonb,
-- with from_user_id and from_email for the route (the ban, the address change).
-- ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.merge_user_accounts(p_token_hash text, p_into uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_req public.account_merges%ROWTYPE;
  v_state text;
  v_from uuid;
  r record;
  n int;
  v_companies int := 0;
  v_teams int := 0;
  v_employee_logins int := 0;
  v_skatteverket int := 0;
  v_mailboxes int := 0;
  v_whatsapp int := 0;
  v_attest int := 0;
  v_task_rules int := 0;
  v_conversations int := 0;
  v_agent_keys int := 0;
  v_outcome jsonb;
  auth_table text;
BEGIN
  SELECT * INTO v_req FROM public.account_merges WHERE token_hash = p_token_hash FOR UPDATE;
  IF v_req.id IS NULL THEN
    RAISE EXCEPTION 'merge_user_accounts: no such request' USING ERRCODE = 'P0002', DETAIL = 'not_found';
  END IF;

  SELECT s.state INTO v_state FROM public.account_merge_request_state(p_token_hash, p_into) s;
  IF v_state = 'wrong_account' THEN
    RAISE EXCEPTION 'merge_user_accounts: the request belongs to another login'
      USING ERRCODE = '42501', DETAIL = 'wrong_account';
  ELSIF v_state IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'merge_user_accounts: the request cannot be merged (%)', v_state
      USING ERRCODE = '22023', DETAIL = v_state;
  END IF;

  v_from := v_req.from_user_id;

  -- 1. Company memberships, copied first: a team membership removed below
  --    takes its team-sourced company rows with it.
  FOR r IN SELECT * FROM public.company_members WHERE user_id = v_from LOOP
    -- The stronger role, and direct when either membership was: a direct
    -- membership outlives the team it came with, so it is never made one
    -- that leaves with the team.
    UPDATE public.company_members mine
       SET role = CASE
                    WHEN public.account_merge_company_role_rank(r.role) > public.account_merge_company_role_rank(mine.role)
                      THEN r.role
                    ELSE mine.role
                  END,
           source = CASE WHEN mine.source = 'direct' OR r.source = 'direct' THEN 'direct' ELSE 'team' END
     WHERE mine.company_id = r.company_id
       AND mine.user_id = p_into
       AND (
         public.account_merge_company_role_rank(r.role) > public.account_merge_company_role_rank(mine.role)
         OR (mine.source = 'team' AND r.source = 'direct')
       );
    IF NOT EXISTS (
      SELECT 1 FROM public.company_members mine WHERE mine.company_id = r.company_id AND mine.user_id = p_into
    ) THEN
      INSERT INTO public.company_members (company_id, user_id, role, invited_by, joined_at, source)
      VALUES (r.company_id, p_into, r.role, r.invited_by, r.joined_at, r.source);
      v_companies := v_companies + 1;
    END IF;
  END LOOP;

  -- 2. Team memberships: the stronger team role, every company if either had it.
  FOR r IN SELECT * FROM public.team_members WHERE user_id = v_from LOOP
    IF EXISTS (SELECT 1 FROM public.team_members mine WHERE mine.team_id = r.team_id AND mine.user_id = p_into) THEN
      UPDATE public.team_members mine
         SET role = CASE
                      WHEN r.role = 'owner' OR mine.role = 'owner' THEN 'owner'
                      WHEN r.role = 'admin' OR mine.role = 'admin' THEN 'admin'
                      ELSE mine.role
                    END,
             all_companies = mine.all_companies OR r.all_companies
       WHERE mine.team_id = r.team_id AND mine.user_id = p_into;
    ELSE
      INSERT INTO public.team_members (team_id, user_id, role, all_companies, joined_at)
      VALUES (r.team_id, p_into, r.role, r.all_companies, r.joined_at);
      v_teams := v_teams + 1;
    END IF;
  END LOOP;
  DELETE FROM public.team_members WHERE user_id = v_from;
  DELETE FROM public.company_members WHERE user_id = v_from;

  -- 3. The person's own connections.
  -- An employee login: the survivor's own for the same company wins.
  UPDATE public.employee_logins b
     SET revoked_at = now(), revoked_by = p_into
   WHERE b.user_id = v_from AND b.revoked_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.employee_logins mine
        WHERE mine.company_id = b.company_id AND mine.user_id = p_into AND mine.revoked_at IS NULL
     );
  UPDATE public.employee_logins SET user_id = p_into
   WHERE user_id = v_from AND revoked_at IS NULL;
  GET DIAGNOSTICS v_employee_logins = ROW_COUNT;

  -- Skatteverket tokens: one per login and company; the survivor's wins.
  UPDATE public.skatteverket_tokens b SET user_id = p_into
   WHERE b.user_id = v_from
     AND NOT EXISTS (
       SELECT 1 FROM public.skatteverket_tokens mine
        WHERE mine.user_id = p_into AND mine.company_id IS NOT DISTINCT FROM b.company_id
     );
  GET DIAGNOSTICS v_skatteverket = ROW_COUNT;
  DELETE FROM public.skatteverket_tokens WHERE user_id = v_from;

  UPDATE public.mail_connections SET connected_by = p_into WHERE connected_by = v_from;
  GET DIAGNOSTICS v_mailboxes = ROW_COUNT;

  -- The WhatsApp link: one live link per login; the survivor's wins.
  IF EXISTS (SELECT 1 FROM public.whatsapp_phone_links WHERE user_id = p_into AND revoked_at IS NULL) THEN
    UPDATE public.whatsapp_phone_links SET revoked_at = now()
     WHERE user_id = v_from AND revoked_at IS NULL;
  ELSE
    UPDATE public.whatsapp_phone_links SET user_id = p_into
     WHERE user_id = v_from AND revoked_at IS NULL;
    GET DIAGNOSTICS v_whatsapp = ROW_COUNT;
  END IF;
  DELETE FROM public.whatsapp_link_codes WHERE user_id = v_from;

  -- The remembered payment signer: one per login; the survivor's wins.
  IF EXISTS (SELECT 1 FROM public.payment_signers WHERE user_id = p_into) THEN
    DELETE FROM public.payment_signers WHERE user_id = v_from;
  ELSE
    UPDATE public.payment_signers SET user_id = p_into WHERE user_id = v_from;
  END IF;

  -- Attest limits (one per login, company and scope; the survivor's wins) and
  -- substitutes (a person never substitutes for themselves).
  UPDATE public.company_attest_limits b SET user_id = p_into
   WHERE b.user_id = v_from
     AND NOT EXISTS (
       SELECT 1 FROM public.company_attest_limits mine
        WHERE mine.company_id = b.company_id AND mine.user_id = p_into AND mine.scope = b.scope
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := n;
  DELETE FROM public.company_attest_limits WHERE user_id = v_from;
  DELETE FROM public.company_attest_substitutes
   WHERE (user_id = v_from AND substitute_user_id = p_into)
      OR (user_id = p_into AND substitute_user_id = v_from);
  UPDATE public.company_attest_substitutes SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := v_attest + n;
  UPDATE public.company_attest_substitutes SET substitute_user_id = p_into WHERE substitute_user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := v_attest + n;

  -- Task rules in force follow the person where the survivor may own them
  -- (byra_task_rules_guard: a team member who can write for the client); the
  -- rest are left without an owner, which the task list shows. An ended rule
  -- takes no change and keeps its history.
  UPDATE public.byra_task_rules b SET assignee_user_id = p_into
   WHERE b.assignee_user_id = v_from
     AND b.ended_on IS NULL
     AND EXISTS (
       SELECT 1
         FROM public.team_members tm
         JOIN public.company_members cm
           ON cm.user_id = tm.user_id AND cm.company_id = b.company_id AND cm.role NOT IN ('invoicer', 'viewer')
        WHERE tm.team_id = b.team_id AND tm.user_id = p_into
     );
  GET DIAGNOSTICS v_task_rules = ROW_COUNT;
  UPDATE public.byra_task_rules SET assignee_user_id = NULL
   WHERE assignee_user_id = v_from AND ended_on IS NULL;

  UPDATE public.agent_conversations SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS v_conversations = ROW_COUNT;
  UPDATE public.chat_sessions SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_conversations := v_conversations + n;
  UPDATE public.chat_messages SET user_id = p_into WHERE user_id = v_from;
  UPDATE public.company_formations SET user_id = p_into WHERE user_id = v_from;

  -- 4. Agent connections stop: their sponsor is fixed.
  UPDATE public.api_keys SET revoked_at = now() WHERE user_id = v_from AND revoked_at IS NULL;
  GET DIAGNOSTICS v_agent_keys = ROW_COUNT;
  UPDATE public.agent_identities SET revoked_at = now()
   WHERE sponsor_user_id = v_from AND revoked_at IS NULL;
  DELETE FROM public.oauth_client_registrations WHERE user_id = v_from;
  DELETE FROM public.oauth_flows WHERE user_id = v_from;
  DELETE FROM public.provider_otc WHERE user_id = v_from;

  -- 5. The other login's own state, and every way to sign in with it.
  DELETE FROM public.user_preferences      WHERE user_id = v_from;
  DELETE FROM public.notification_settings WHERE user_id = v_from;
  DELETE FROM public.notification_log      WHERE user_id = v_from;
  DELETE FROM public.push_subscriptions    WHERE user_id = v_from;
  DELETE FROM public.notice_dismissals     WHERE user_id = v_from;
  DELETE FROM public.email_change_requests WHERE user_id = v_from;
  DELETE FROM public.idempotency_keys      WHERE user_id = v_from;
  DELETE FROM public.mcp_tasks             WHERE user_id = v_from;
  DELETE FROM public.agent_rate_counters   WHERE user_id = v_from;
  DELETE FROM public.sandbox_seed_attempts WHERE user_id = v_from;

  IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
    EXECUTE 'DELETE FROM auth.refresh_tokens WHERE user_id = $1' USING v_from::text;
  END IF;
  FOREACH auth_table IN ARRAY ARRAY[
    'auth.sessions', 'auth.mfa_factors', 'auth.flow_state', 'auth.one_time_tokens', 'auth.identities'
  ] LOOP
    IF to_regclass(auth_table) IS NOT NULL THEN
      EXECUTE format('DELETE FROM %s WHERE user_id = $1', auth_table) USING v_from;
    END IF;
  END LOOP;

  -- The address is freed; the name stays with the history the login made.
  UPDATE public.profiles SET email = NULL, updated_at = now() WHERE id = v_from;
  UPDATE auth.users
     SET email             = NULL,
         email_change      = '',
         raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'has_password'
   WHERE id = v_from;

  -- 6. The record, and no request left open on either login.
  v_outcome := jsonb_build_object(
    'companies', v_companies,
    'teams', v_teams,
    'employee_logins', v_employee_logins,
    'skatteverket_tokens', v_skatteverket,
    'mailboxes', v_mailboxes,
    'whatsapp', v_whatsapp,
    'attest', v_attest,
    'task_rules', v_task_rules,
    'conversations', v_conversations,
    'agent_keys_revoked', v_agent_keys
  );

  UPDATE public.account_merges
     SET status = 'merged', merged_at = now(), outcome = v_outcome, from_email = NULL
   WHERE id = v_req.id;
  UPDATE public.account_merges
     SET status = 'superseded', from_email = NULL
   WHERE status = 'pending' AND (from_user_id IN (v_from, p_into) OR into_user_id = v_from);

  RETURN v_outcome || jsonb_build_object('from_user_id', v_from, 'from_email', v_req.from_email);
END;
$$;

REVOKE ALL ON FUNCTION public.merge_user_accounts(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_user_accounts(text, uuid) TO service_role;

-- ─────────────────────────────────────────────────────────────────
-- Deleting an account also erases the logins merged into it, at any depth:
-- their names were kept for the history only while the person kept an
-- account. Otherwise as in 20260910221107_complete_account_erasure.sql.
-- ─────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.anonymize_user_account(target_user_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  blocker_count int;
  merged_login uuid;
BEGIN
  IF auth.uid() IS DISTINCT FROM target_user_id THEN
    RAISE EXCEPTION 'Can only delete your own account';
  END IF;

  -- Reject repeat invocations against an already-anonymized tombstone: the
  -- account is gone, re-running would only churn the scrubbed row.
  IF EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = target_user_id AND anonymized_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Account is already deleted' USING ERRCODE = 'P0002';
  END IF;

  SELECT count(*) INTO blocker_count
  FROM public.company_members cm
  JOIN public.companies c ON c.id = cm.company_id
  WHERE cm.user_id = target_user_id
    AND cm.role = 'owner'
    AND c.archived_at IS NULL;

  IF blocker_count > 0 THEN
    RAISE EXCEPTION 'Cannot delete account: user still owns % active compan(y/ies)', blocker_count
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.erase_user_personal_data(target_user_id);

  FOR merged_login IN
    WITH RECURSIVE merged(user_id) AS (
      SELECT m.from_user_id FROM public.account_merges m
       WHERE m.into_user_id = target_user_id AND m.status = 'merged'
      UNION
      SELECT m.from_user_id FROM public.account_merges m
        JOIN merged ON m.into_user_id = merged.user_id
       WHERE m.status = 'merged'
    )
    SELECT merged.user_id FROM merged
      JOIN public.profiles p ON p.id = merged.user_id
     WHERE p.anonymized_at IS NULL
  LOOP
    PERFORM public.erase_user_personal_data(merged_login);
  END LOOP;

  DELETE FROM public.account_merges
   WHERE status = 'pending'
     AND (into_user_id = target_user_id OR from_user_id = target_user_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.anonymize_user_account(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.anonymize_user_account(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
