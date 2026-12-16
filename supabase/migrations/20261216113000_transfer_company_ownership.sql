-- The owner of a company hands the owner role to one of its admins, in one
-- step: the admin becomes the owner and the old owner becomes an admin.
--
-- Until now the owner role stayed with whoever created the company. Moving it
-- meant two role writes by hand, and an owner cannot erase their account while
-- they still own an active company (anonymize_user_account), so the person who
-- set the company up was tied to it.
--
-- Both writes happen in one transaction under row locks, so the company is
-- never seen with two owners or none. The function holds every rule of the
-- hand-over itself; POST /api/company/members/[id]/owner only maps its answer:
--   - p_from_user_id must hold the owner role in the company (42501);
--   - the member must belong to the company (P0002);
--   - the member must not be p_from_user_id (22023, DETAIL 'self');
--   - the member must be an admin (22023, DETAIL 'not_admin'): ownership goes
--     to someone already trusted to manage the company;
--   - the member's row must be a direct membership (22023, DETAIL 'team'): a
--     team-sourced row's role follows the team role
--     (resync_team_member_role_to_companies), which would undo the hand-over.
--
-- SECURITY INVOKER and granted to the service role only: the route runs it
-- through the service client after withRouteContext has checked the session,
-- and passes the session's user as p_from_user_id. No user session calls it,
-- so enforce_company_member_role_transitions (owner-only role changes from a
-- session) is not bypassed for anyone.

CREATE OR REPLACE FUNCTION public.transfer_company_ownership(
  p_company_id uuid,
  p_from_user_id uuid,
  p_to_member_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $$
DECLARE
  v_from_id uuid;
  v_from_role text;
  v_to_user_id uuid;
  v_to_role text;
  v_to_source text;
BEGIN
  -- Lock the owner's row first: two hand-overs in the same company queue
  -- here, and the second sees the first one's result.
  SELECT id, role INTO v_from_id, v_from_role
    FROM public.company_members
   WHERE company_id = p_company_id
     AND user_id = p_from_user_id
   FOR UPDATE;

  IF v_from_id IS NULL OR v_from_role IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'transfer_company_ownership: only the owner hands over the company'
      USING ERRCODE = '42501';
  END IF;

  SELECT user_id, role, source INTO v_to_user_id, v_to_role, v_to_source
    FROM public.company_members
   WHERE id = p_to_member_id
     AND company_id = p_company_id
   FOR UPDATE;

  IF v_to_user_id IS NULL THEN
    RAISE EXCEPTION 'transfer_company_ownership: no such member in the company'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_to_user_id = p_from_user_id THEN
    RAISE EXCEPTION 'transfer_company_ownership: the owner already owns the company'
      USING ERRCODE = '22023', DETAIL = 'self';
  END IF;

  IF v_to_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'transfer_company_ownership: ownership goes to an admin (member role: %)', v_to_role
      USING ERRCODE = '22023', DETAIL = 'not_admin';
  END IF;

  IF v_to_source IS DISTINCT FROM 'direct' THEN
    RAISE EXCEPTION 'transfer_company_ownership: a team membership follows the team role'
      USING ERRCODE = '22023', DETAIL = 'team';
  END IF;

  UPDATE public.company_members SET role = 'admin' WHERE id = v_from_id;
  UPDATE public.company_members SET role = 'owner' WHERE id = p_to_member_id;

  RETURN v_to_user_id;
END;
$$;

COMMENT ON FUNCTION public.transfer_company_ownership(uuid, uuid, uuid) IS
  'The owner hands the owner role to a direct admin of the company; the old owner becomes an admin. Service role only.';

REVOKE ALL ON FUNCTION public.transfer_company_ownership(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.transfer_company_ownership(uuid, uuid, uuid) TO service_role;
