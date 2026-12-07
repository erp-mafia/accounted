-- Byrå kundkännedom of former clients: a byrå team's owners and admins keep
-- reading the records the team made of a company that left it or was deleted.
-- pg-test: tests/pg/byra-client-kyc-former-clients.pg.test.ts
--
-- WHY
-- ---
-- byra_client_kyc (20261207001500) is read through byra_task_clients(), which
-- holds a pair only while the company is a live client of the team: on the
-- team (companies.team_id), not archived, with the reader a member of it. When
-- a client moves its company off the byrå team, or its owner deletes it
-- (archived_at), the byrå reads none of its own records of that client. Lag
-- (2017:630) om åtgärder mot penningtvätt och finansiering av terrorism, 5 kap.
-- 3 §, has the firm keep its customer due diligence for five years, counted,
-- where a business relationship was established, from when the relationship
-- ended: the record must stay readable after the client leaves.
--
-- WHAT
-- ----
-- 1. byra_client_kyc_select_team_admin: a byrå team's owner or admin, by
--    their own team_members row, reads every record of the team, whatever
--    became of the company. Not user_is_team_admin(): it also answers yes to
--    the account that created the team (teams.created_by) with no membership,
--    and so to a creator who left, was removed or was made a plain member.
--    Owners and admins have every client of the team already
--    (set_team_member_companies), so for a live client this adds nothing; a
--    plain member still reads only the live clients they reach. Reading only:
--    the insert policy and the guard keep a new record to a live client of the
--    team. The subquery reads team_members under its own RLS
--    (user_team_ids(), a definer function), which shows the caller their own
--    row and never reads byra_client_kyc.
-- 2. "view kyc-linked beneficial_owner_assessments": the company's beneficial
--    owner assessment a record links to (3 kap. 8 §) is read with the record.
--    The subquery runs under byra_client_kyc's own RLS, so a person reads an
--    assessment exactly when they read a record that links it; the company's
--    other assessments stay with the company's members.
-- Neither reaches the client company's own users: the record may carry the
-- firm's view of a risk, which it must not tell the customer (4 kap. 9 §).
-- Records older than five years after the end stay readable too: removing
-- them is a separate step.
--
-- ROLLING DEPLOY
-- --------------
-- Two policies only. Code running before this migration reads as before; the
-- former clients page then lists none.

-- =============================================================================
-- 1. The team's owners and admins read every record of the team
-- =============================================================================

CREATE POLICY byra_client_kyc_select_team_admin ON public.byra_client_kyc
  FOR SELECT TO authenticated
  USING (
    team_id IN (
      SELECT tm.team_id
      FROM public.team_members tm
      WHERE tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
    )
  );

-- =============================================================================
-- 2. A linked beneficial owner assessment is read with its record
-- =============================================================================

CREATE POLICY "view kyc-linked beneficial_owner_assessments" ON public.beneficial_owner_assessments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.byra_client_kyc k
      WHERE k.beneficial_owner_assessment_id = beneficial_owner_assessments.id
    )
  );

COMMENT ON TABLE public.byra_client_kyc IS
  'A byrå team''s customer due diligence (kundkännedom, Lag 2017:630 3 kap.) of one of its client companies: risk profile and its reason, the PEP answer, the purpose of the relationship, how identity was checked, the company''s beneficial owner assessment then in force, who and when. Append-only: a new record supersedes, the earlier stay. Read by the byrå team members who reach the client, and by the team''s owners and admins also after the company left the team or was deleted (5 kap. 3 §); never by the client''s own users.';

NOTIFY pgrst, 'reload schema';
