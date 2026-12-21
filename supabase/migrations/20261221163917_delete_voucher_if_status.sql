-- A delete confirmed against what the person saw.
--
-- The verifikat page offers "Radera utkast" for a draft, with a dialog that
-- says the draft was never posted and leaves the series alone. The page does
-- not re-read the verifikat, so a draft posted meanwhile (another tab, a
-- colleague) was still deleted on that confirmation: delete_last_voucher
-- deletes a posted verifikat too when it is the last of its series, and the
-- number that was just drawn was gone.
--
-- delete_voucher_if_status locks the row, compares its status with the one
-- the caller confirmed, and only then runs delete_last_voucher in the same
-- transaction, so nothing can post the row between the check and the delete.
--
-- SECURITY DEFINER, so the check sees the row in p_company_id whichever
-- company is active: the row policies follow the active company, and a
-- switch in another tab between the route's company read and this call
-- would otherwise hide the row and skip the check. Only a member of the
-- company gets that far; anyone else gets delete_last_voucher's own refusal,
-- exactly as before, and learns nothing about the row. Who may delete is
-- still delete_last_voucher's rule alone.
CREATE FUNCTION public.delete_voucher_if_status(p_company_id uuid, p_entry_id uuid, p_expected_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_status text;
BEGIN
  IF NOT public.caller_is_company_member(p_company_id) THEN
    RETURN public.delete_last_voucher(p_company_id, p_entry_id);
  END IF;

  SELECT status INTO v_status
  FROM public.journal_entries
  WHERE id = p_entry_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF FOUND AND v_status IS DISTINCT FROM p_expected_status THEN
    RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'JOURNAL_ENTRY_STATUS_CHANGED',
      DETAIL = v_status;
  END IF;

  RETURN public.delete_last_voucher(p_company_id, p_entry_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_voucher_if_status(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_voucher_if_status(uuid, uuid, text) TO authenticated, service_role;
