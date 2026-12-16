-- Client connect link: one link a byrå sends a client company's representative
-- to connect the company without an Accounted account. The person opens
-- /anslut/<token>, identifies once with BankID, answers the byrå's PEP
-- question, and connects the bank, Skatteverket and Kivra in order.
-- pg-test: tests/pg/client-connect-links.pg.test.ts
--
-- WHAT
-- ----
-- 1. client_connect_links: one row per link. The clear token exists only in
--    the URL and the mail that carried it (sha256 at rest, as
--    bank_connect_invites). `steps` is what the link asks for. A newer link to
--    the same company revokes the earlier ones (revoked_at, written by the
--    service role). opened_at, the reminder count and finished_at are written
--    by the service role as the person moves through the page.
-- 2. client_connect_identities: one row per person who identified on a link
--    with BankID. The name and the register roles TIC read for that BankID
--    that concern the company's org number, with whether one of them signs
--    for the company. Never the personnummer, nor a hash of it (a hash of a
--    personnummer is the personnummer: the space is small enough to try). The PEP
--    answer is the person's own. session_hash is the sha256 of the secret in
--    the HttpOnly cookie that binds the sitting to the browser that
--    identified: holding the link alone opens nothing but the start screen.
-- 3. Access: byra_task_clients(for_write) (20261129161947), the one home of
--    which (byrå team, client company) pairs a person reaches. Byrå members
--    who reach the client read its links and identities (not the session hash);
--    a link is inserted from a session by a member who reaches the client for
--    writing, as theirs and now; nothing else is written from a session. The
--    client's own users outside the byrå read nothing: the PEP answer feeds
--    the byrå's kundkännedom (Lag 2017:630), which the client must not read.
--    The team's owners and admins keep reading the identities of a former
--    client, as for byra_client_kyc (20261207150000, 5 kap. 3 §).
--
-- ROLLING DEPLOY
-- --------------
-- New tables only. Code running after this migration before it lands reads a
-- missing table (42P01 / PGRST205) as no links and answers a send with a 503.

SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. public.client_connect_links
-- =============================================================================

CREATE TABLE public.client_connect_links (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id           uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id        uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- Who sent it. The public routes act as this person for the bank consent and
  -- the Skatteverket link, as the signatory link does.
  created_by        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token_hash        text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  steps             text[] NOT NULL,
  recipient_email   text CHECK (recipient_email IS NULL OR char_length(recipient_email) BETWEEN 3 AND 320),
  note              text CHECK (note IS NULL OR (note = btrim(note) AND char_length(note) BETWEEN 1 AND 500)),
  mail_sent_at      timestamptz,
  expires_at        timestamptz NOT NULL,
  opened_at         timestamptz,
  revoked_at        timestamptz,
  -- Each reminder mail carries a token of its own for the same link, so the
  -- links in earlier mails keep opening it (hashes only, as token_hash).
  reminder_token_hashes text[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(reminder_token_hashes) <= 5),
  reminders_sent    integer NOT NULL DEFAULT 0 CHECK (reminders_sent BETWEEN 0 AND 5),
  last_reminded_at  timestamptz,
  -- The person said, on this link, that they signed at Skatteverket while its
  -- register did not list the appointment yet: done from their side.
  skatteverket_confirmed_at timestamptz,
  finished_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_connect_links_steps
    CHECK (
      cardinality(steps) BETWEEN 1 AND 4
      AND steps <@ ARRAY['bank', 'skatteverket', 'kivra', 'kyc']::text[]
    ),
  CONSTRAINT client_connect_links_expiry CHECK (expires_at > created_at)
);

COMMENT ON TABLE public.client_connect_links IS
  'A link a byrå sends a client company''s representative: /anslut/<token> without an Accounted login, BankID identification, the PEP answer, then the bank, Skatteverket and Kivra. Token hashed at rest; a newer link to the company revokes the earlier ones.';
COMMENT ON COLUMN public.client_connect_links.token_hash IS
  'sha256 of the clear token, which exists only in the URL (and the mail that carried it).';
COMMENT ON COLUMN public.client_connect_links.reminder_token_hashes IS
  'sha256 of the token each reminder mail carried; each opens the same link until it expires or a newer link ends it.';
COMMENT ON COLUMN public.client_connect_links.steps IS
  'What the link asks for: bank, skatteverket, kivra, kyc (the PEP answer).';
COMMENT ON COLUMN public.client_connect_links.finished_at IS
  'When every step the link asks for was done and the sender was told; NULL until then.';

CREATE INDEX idx_client_connect_links_company ON public.client_connect_links (company_id, created_at DESC);
CREATE INDEX idx_client_connect_links_reminder_tokens ON public.client_connect_links USING gin (reminder_token_hashes);
CREATE INDEX idx_client_connect_links_team ON public.client_connect_links (team_id, company_id);
CREATE INDEX idx_client_connect_links_created_by ON public.client_connect_links (created_by);
-- The hourly job reads the open links.
CREATE INDEX idx_client_connect_links_open
  ON public.client_connect_links (expires_at)
  WHERE revoked_at IS NULL AND finished_at IS NULL;

-- =============================================================================
-- 2. public.client_connect_identities
-- =============================================================================

CREATE TABLE public.client_connect_identities (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id               uuid NOT NULL REFERENCES public.client_connect_links(id) ON DELETE CASCADE,
  team_id               uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id            uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  given_name            text NOT NULL CHECK (char_length(given_name) BETWEEN 1 AND 200),
  surname               text NOT NULL CHECK (char_length(surname) BETWEEN 1 AND 200),
  -- Whether TIC answered with the person's register roles at all; false means
  -- not known, which is not the same as no roles.
  roles_read            boolean NOT NULL,
  -- The roles read that concern the company's org number, as TIC sent them.
  company_roles         jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(company_roles) = 'array'),
  -- Whether one of those roles signs for the company (lib/company-lookup/signatory.ts).
  signatory             boolean NOT NULL,
  session_hash          text NOT NULL UNIQUE CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  session_expires_at    timestamptz NOT NULL,
  pep                   boolean,
  pep_note              text,
  answered_at           timestamptz,
  identified_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_connect_identities_signatory_needs_roles CHECK (NOT signatory OR roles_read),
  CONSTRAINT client_connect_identities_pep_note
    CHECK (
      pep_note IS NULL
      OR (pep IS TRUE AND pep_note = btrim(pep_note) AND char_length(pep_note) BETWEEN 1 AND 500)
    ),
  CONSTRAINT client_connect_identities_answered CHECK ((pep IS NULL) = (answered_at IS NULL))
);

COMMENT ON TABLE public.client_connect_identities IS
  'A person who identified with BankID on a client connect link: name, the register roles for the company''s org number and whether one signs for it, and the person''s own PEP answer. Never the personnummer. Read by the byrå members who reach the client, never by the client''s own users.';
COMMENT ON COLUMN public.client_connect_identities.session_hash IS
  'sha256 of the secret in the HttpOnly cookie of the browser that identified; the sitting ends at session_expires_at.';

CREATE INDEX idx_client_connect_identities_link ON public.client_connect_identities (link_id, identified_at DESC);
CREATE INDEX idx_client_connect_identities_company ON public.client_connect_identities (company_id, identified_at DESC);
CREATE INDEX idx_client_connect_identities_team ON public.client_connect_identities (team_id, company_id);

-- =============================================================================
-- 3. Guard on a session's insert of a link
-- =============================================================================

-- SECURITY DEFINER: the client check reads the company's team, the same for
-- every caller. The caller's own reach is asked first, so a caller outside the
-- team learns nothing from the answer. The service role (no auth.uid()) writes
-- after its own checks.
CREATE OR REPLACE FUNCTION public.client_connect_links_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.byra_task_clients(true) r
        WHERE r.team_id = NEW.team_id AND r.company_id = NEW.company_id
      ) THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "client_connect_links"'
          USING ERRCODE = '42501';
      END IF;
      NEW.created_by := auth.uid();
      NEW.created_at := now();
      -- What only the service role records: whether the mail went (the
      -- reminders follow it), and the person's progress.
      NEW.mail_sent_at := NULL;
      NEW.skatteverket_confirmed_at := NULL;
      NEW.expires_at := LEAST(NEW.expires_at, now() + interval '30 days');
      NEW.opened_at := NULL;
      NEW.revoked_at := NULL;
      NEW.finished_at := NULL;
      NEW.reminders_sent := 0;
      NEW.reminder_token_hashes := '{}'::text[];
      NEW.last_reminded_at := NULL;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.companies c
      JOIN public.teams t ON t.id = c.team_id AND t.kind = 'byra'
      WHERE c.id = NEW.company_id
        AND c.team_id = NEW.team_id
        AND c.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'client_connect_links: the company is not a client of this byrå team'
        USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: the link's company, team, author and token never change.
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.team_id IS DISTINCT FROM OLD.team_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NOT (NEW.reminder_token_hashes @> OLD.reminder_token_hashes) THEN
    RAISE EXCEPTION 'client_connect_links: a link''s company, team, sender and tokens never change (a reminder only adds one)'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.client_connect_links_guard() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER client_connect_links_guard
  BEFORE INSERT OR UPDATE ON public.client_connect_links
  FOR EACH ROW EXECUTE FUNCTION public.client_connect_links_guard();

-- An identity belongs to its link's company and team, whatever is sent.
CREATE OR REPLACE FUNCTION public.client_connect_identities_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_link public.client_connect_links%ROWTYPE;
BEGIN
  SELECT * INTO v_link FROM public.client_connect_links WHERE id = NEW.link_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_connect_identities: no such link' USING ERRCODE = '23503';
  END IF;
  IF TG_OP = 'UPDATE' AND (
       NEW.link_id IS DISTINCT FROM OLD.link_id
       OR NEW.given_name IS DISTINCT FROM OLD.given_name
       OR NEW.surname IS DISTINCT FROM OLD.surname
       OR NEW.company_roles IS DISTINCT FROM OLD.company_roles
       OR NEW.signatory IS DISTINCT FROM OLD.signatory
       OR NEW.identified_at IS DISTINCT FROM OLD.identified_at
       OR (OLD.answered_at IS NOT NULL AND (
             NEW.pep IS DISTINCT FROM OLD.pep
             OR NEW.pep_note IS DISTINCT FROM OLD.pep_note
             OR NEW.answered_at IS DISTINCT FROM OLD.answered_at))
     ) THEN
    RAISE EXCEPTION 'client_connect_identities: who identified, on which link, with which roles, when, and a given answer never change'
      USING ERRCODE = '22023';
  END IF;
  NEW.company_id := v_link.company_id;
  NEW.team_id := v_link.team_id;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.client_connect_identities_guard() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER client_connect_identities_guard
  BEFORE INSERT OR UPDATE ON public.client_connect_identities
  FOR EACH ROW EXECUTE FUNCTION public.client_connect_identities_guard();

-- =============================================================================
-- 4. RLS and grants
-- =============================================================================

ALTER TABLE public.client_connect_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_connect_identities ENABLE ROW LEVEL SECURITY;

CREATE POLICY client_connect_links_select ON public.client_connect_links
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.byra_task_clients(false) r
    WHERE r.team_id = client_connect_links.team_id AND r.company_id = client_connect_links.company_id
  ));

CREATE POLICY client_connect_links_insert ON public.client_connect_links
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.byra_task_clients(true) r
    WHERE r.team_id = client_connect_links.team_id AND r.company_id = client_connect_links.company_id
  ));

CREATE POLICY client_connect_identities_select ON public.client_connect_identities
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.byra_task_clients(false) r
    WHERE r.team_id = client_connect_identities.team_id AND r.company_id = client_connect_identities.company_id
  ));

-- A former client (left the team, or deleted): the team's owners and admins,
-- by their own team_members row, keep reading who identified and what they
-- answered, the input to the byrå's kundkännedom record they also keep.
CREATE POLICY client_connect_identities_select_team_admin ON public.client_connect_identities
  FOR SELECT TO authenticated
  USING (
    team_id IN (
      SELECT tm.team_id
      FROM public.team_members tm
      WHERE tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
    )
  );

-- The token hashes stay with the service role: a member reads everything else.
GRANT INSERT ON TABLE public.client_connect_links TO authenticated;
GRANT SELECT (
  id, team_id, company_id, created_by, steps, recipient_email, note, mail_sent_at, expires_at,
  opened_at, revoked_at, reminders_sent, last_reminded_at, skatteverket_confirmed_at, finished_at, created_at
) ON TABLE public.client_connect_links TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.client_connect_links TO service_role;
-- no-grant: anon on public.client_connect_links (the public routes run as the service role; the token is the credential)

-- The session hash stays with the service role.
GRANT SELECT (
  id, link_id, team_id, company_id, given_name, surname, roles_read, company_roles,
  signatory, pep, pep_note, answered_at, identified_at
) ON TABLE public.client_connect_identities TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.client_connect_identities TO service_role;
-- no-grant: anon on public.client_connect_identities (written by the public routes as the service role)

NOTIFY pgrst, 'reload schema';
