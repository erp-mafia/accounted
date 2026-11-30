-- Migration: a byrå asks to take a customer's existing company into its client list
--
-- A company joins a byrå team only when it is created there (create_company_with_owner,
-- the cockpit's Nytt klientbolag). A customer who already keeps their books in
-- Accounted and invites the byrå ends up with the byrå as a plain member of a
-- company outside the client list, and the move was done by hand.
--
-- companies.team_id already changes only by the owner and only to a team the owner
-- belongs to (enforce_company_owner_only_columns), and the owner is never on the
-- byrå's team. So the byrå asks, the owner says yes, and the move runs here on the
-- service role:
--
--   1. company_team_transfer_requests: one row per ask. At most one pending ask per
--      company. Service role only: the routes authorize the caller (the byrå's owner
--      or admin asks; the company's owner answers).
--   2. accept_company_team_transfer(): in one transaction, checks the ask still
--      holds, moves the company to the byrå team, gives the byrå's all-company
--      members access (sync_team_to_company, which no trigger on team_id runs) and
--      marks the ask accepted. Nothing else changes: verifikat, underlag, members and
--      the company's own subscription stay as they are. The byrå's customer number
--      starts empty (companies_byra_client_number_follows_team).
--
-- pg-test: tests/pg/company-team-transfer.pg.test.ts

CREATE TABLE public.company_team_transfer_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  team_id uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined')),
  decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);

COMMENT ON TABLE public.company_team_transfer_requests IS
  'A byrå team asks to take an existing company into its client list; the '
  'company owner accepts (accept_company_team_transfer) or declines. Service '
  'role only: the routes authorize the caller.';

-- One open ask per company, from whichever byrå.
CREATE UNIQUE INDEX company_team_transfer_requests_one_pending
  ON public.company_team_transfer_requests (company_id)
  WHERE status = 'pending';

CREATE INDEX company_team_transfer_requests_team
  ON public.company_team_transfer_requests (team_id, status);

ALTER TABLE public.company_team_transfer_requests ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_team_transfer_requests TO service_role;
-- no-grant: authenticated on public.company_team_transfer_requests (service role only: the routes authorize the byrå and the owner)

CREATE OR REPLACE FUNCTION public.accept_company_team_transfer(
  p_request_id uuid,
  p_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_request public.company_team_transfer_requests%ROWTYPE;
  v_company public.companies%ROWTYPE;
BEGIN
  SELECT * INTO v_request
  FROM public.company_team_transfer_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'accept_company_team_transfer: request not found'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'accept_company_team_transfer: request is no longer pending'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_company
  FROM public.companies
  WHERE id = v_request.company_id
  FOR UPDATE;

  IF NOT FOUND OR v_company.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'accept_company_team_transfer: company not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- Only the owner moves the company, the rule enforce_company_owner_only_columns
  -- holds for a user's own session.
  IF NOT EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.company_id = v_company.id
      AND cm.user_id = p_user_id
      AND cm.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: only the company owner can accept'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.teams t
    WHERE t.id = v_request.team_id AND t.kind = 'byra'
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: the team is not a byrå'
      USING ERRCODE = '22023';
  END IF;

  -- A client of another byrå is that byrå's; it is not taken from here.
  IF v_company.team_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.teams t
    WHERE t.id = v_company.team_id AND t.kind = 'byra'
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: the company is already a byrå client'
      USING ERRCODE = '22023';
  END IF;

  -- The person who asked must still run the byrå.
  IF NOT EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.team_id = v_request.team_id
      AND tm.user_id = v_request.requested_by
      AND tm.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: the person who asked no longer runs the byrå'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.companies
  SET team_id = v_request.team_id
  WHERE id = v_company.id;

  PERFORM public.sync_team_to_company(v_company.id, v_request.team_id);

  UPDATE public.company_team_transfer_requests
  SET status = 'accepted', decided_by = p_user_id, decided_at = now()
  WHERE id = v_request.id;

  RETURN v_request.team_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.accept_company_team_transfer(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_company_team_transfer(uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.accept_company_team_transfer(uuid, uuid) IS
  'The company owner p_user_id accepts a byrå''s pending ask: moves the company '
  'to the byrå team, gives the byrå''s all-company members access and marks the '
  'ask accepted. Checks the owner itself; called by the owner''s route on the '
  'service role. Not callable by anon or authenticated.';

NOTIFY pgrst, 'reload schema';
