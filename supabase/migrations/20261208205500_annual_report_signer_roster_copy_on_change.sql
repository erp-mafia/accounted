-- One signer roster, shown and bound: the list a person sees and confirms is
-- the list the next lock binds.
--
-- A lock binds the period's unbound pending slots to the new version
-- (prepare_annual_report_signature_slots) and copies the previous version's
-- roster only when there are none. So one signer added after a lock was the
-- whole roster of the next version: the board members the locked version had
-- bound fell away, in the document and in the slots, and the version counted
-- as signed once the added signer had signed. ÅRL 2 kap. 7 § needs every
-- ordinarie styrelseledamot and the verkställande direktör, when there is
-- one, to sign (.claude/skills/swedish-financial-reporting,
-- references/arsredovisning-structure.md, section 6).
--
-- The rule, kept here so that no door can skip it (the dashboard, the v1 API,
-- the MCP tools, "Hämta från styrelsen", a member's own insert through
-- PostgREST):
--
--   The working roster of a period is its unbound pending slots when it has
--   any, and otherwise the roster of the latest version that has slots (the
--   one a lock with no unbound slots copies).
--
--   1. The first unbound pending slots of a period arrive together with that
--      locked roster: a statement that inserts them, when the period had
--      none, gets every other person of the locked roster copied in next to
--      them (trigger start_annual_report_signer_working_roster). From then on
--      the unbound slots are the working roster, and a lock binds them as
--      before. Each slot takes the period's lock before it is written
--      (trigger lock_annual_report_signer_roster).
--   2. Removing a signer a locked version has bound copies the locked roster
--      the same way when the period has no unbound slots, and then deletes
--      that person's unbound slot (remove_annual_report_signer, decided by
--      remove_annual_report_signer_preview). The slots a version has bound
--      are never touched, and a signer of a version filed or registered at
--      Bolagsverket is not removed through them.
--   3. A change that leaves the unbound slots equal to the locked roster,
--      role and name to the letter both ways (for example the one signer
--      added after the lock is removed again, and nothing else changed),
--      drops them: the period is back on the locked version's slots, with
--      what has been signed on them, as it was before this rule when the one
--      added slot was deleted. A lock would bind the same people either way
--      (settle_annual_report_signer_roster).
--   4. Once a version has slots, an empty roster cannot be kept: with no
--      unbound slot the period reads as the locked roster again. So the last
--      signer on the roster is not removed while the locked version has that
--      person (they would be back at once): the person who signs instead is
--      added first. A last signer the locked version does not have is
--      removed, and the roster is the locked version's again.
--
-- prepare_annual_report_signature_slots is unchanged: a lock with no unbound
-- slots still copies the previous roster, and a repeated lock of the same
-- content still adds nothing (20261019182200).
--
-- Nothing here changes existing rows. A period that already holds unbound
-- slots keeps them as they are.
--
-- pg-test: covered-by tests/pg/annual-report-versions.pg.test.ts

-- The version whose roster a lock with no unbound slots copies: the one with
-- the highest number among the period's versions that have signer slots.
CREATE OR REPLACE FUNCTION public.annual_report_signer_roster_version(
  p_company_id uuid,
  p_fiscal_period_id uuid
)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT version.id
  FROM public.annual_report_versions version
  WHERE version.company_id = p_company_id
    AND version.fiscal_period_id = p_fiscal_period_id
    AND EXISTS (
      SELECT 1
      FROM public.arsredovisning_signature_requests request
      WHERE request.annual_report_version_id = version.id
    )
  ORDER BY version.version_number DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.annual_report_signer_roster_version(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.annual_report_signer_roster_version(uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.annual_report_signer_roster_version(uuid, uuid) IS
  'The latest version of the fiscal period that has signer slots: the roster a lock copies when the period has no unbound pending slots.';

-- Copies the locked roster into unbound pending slots, one per role and name
-- (compared as the lock compares them), leaving out anyone who already has
-- an unbound pending slot. Only to start a working roster: a period that
-- has one of its own already (unbound pending slots other than p_added_ids,
-- the ones the change that starts it has just inserted) gets nothing, so a
-- call outside that change cannot put back a signer removed since the lock.
CREATE OR REPLACE FUNCTION public.copy_annual_report_signer_roster(
  p_company_id uuid,
  p_fiscal_period_id uuid,
  p_user_id uuid,
  p_added_ids uuid[] DEFAULT '{}'
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  roster_version_id uuid;
BEGIN
  -- The period's lock (create_annual_report_version takes it too): the check
  -- below holds until the copy is committed. The roster trigger and a
  -- removal hold it already and take it again.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_company_id::text || ':' || p_fiscal_period_id::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM public.arsredovisning_signature_requests working
    WHERE working.company_id = p_company_id
      AND working.fiscal_period_id = p_fiscal_period_id
      AND working.annual_report_version_id IS NULL
      AND working.status = 'pending'
      AND NOT (working.id = ANY (coalesce(p_added_ids, '{}'::uuid[])))
  ) THEN
    RETURN;
  END IF;

  roster_version_id := public.annual_report_signer_roster_version(p_company_id, p_fiscal_period_id);
  IF roster_version_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO public.arsredovisning_signature_requests (
    user_id,
    company_id,
    fiscal_period_id,
    role,
    signer_name,
    status,
    created_at
  )
  SELECT
    p_user_id,
    p_company_id,
    p_fiscal_period_id,
    roster.role,
    roster.signer_name,
    'pending',
    -- The roster is read in created_at order: the copies keep the locked
    -- roster's order (slots a lock copied share one created_at and go by
    -- role and name) and come before a slot added in this transaction.
    now() - interval '1 microsecond' * (
      count(*) OVER () - row_number() OVER (
        ORDER BY roster.created_at, lower(trim(roster.role)), lower(trim(roster.signer_name))
      ) + 1
    )
  FROM (
    SELECT DISTINCT ON (lower(trim(request.role)), lower(trim(request.signer_name)))
      request.role,
      request.signer_name,
      request.created_at
    FROM public.arsredovisning_signature_requests request
    WHERE request.company_id = p_company_id
      AND request.fiscal_period_id = p_fiscal_period_id
      AND request.annual_report_version_id = roster_version_id
    ORDER BY
      lower(trim(request.role)),
      lower(trim(request.signer_name)),
      request.created_at DESC
  ) AS roster
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.arsredovisning_signature_requests working
    WHERE working.company_id = p_company_id
      AND working.fiscal_period_id = p_fiscal_period_id
      AND working.annual_report_version_id IS NULL
      AND working.status = 'pending'
      AND lower(trim(working.role)) = lower(trim(roster.role))
      AND lower(trim(working.signer_name)) = lower(trim(roster.signer_name))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.copy_annual_report_signer_roster(uuid, uuid, uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.copy_annual_report_signer_roster(uuid, uuid, uuid, uuid[]) TO authenticated, service_role;

COMMENT ON FUNCTION public.copy_annual_report_signer_roster(uuid, uuid, uuid, uuid[]) IS
  'Starts the working roster of a fiscal period: copies the roster of the latest version with signer slots into unbound pending slots, skipping anyone who already has one. Copies nothing when the period has unbound pending slots other than p_added_ids (the ones the change that starts the roster inserted). Called by the roster trigger and by remove_annual_report_signer, as the invoker: a member''s copy passes the same row-level security as a slot they add.';

-- When the unbound slots equal the locked roster to the letter, in both
-- directions, they say nothing the locked version does not: they are
-- dropped, and the period reads as that version's roster again (its slots,
-- with what has been signed on them). The same role and name written
-- differently is a change and stays. Exact both ways because a version
-- locked before 20261019182200 can hold one person twice, in two spellings,
-- while the unbound roster holds a person once: such a roster is never
-- equal, and the working roster stays.
CREATE OR REPLACE FUNCTION public.settle_annual_report_signer_roster(
  p_company_id uuid,
  p_fiscal_period_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  roster_version_id uuid;
BEGIN
  -- The period's lock, which every roster change and create_annual_report_version
  -- take: no signer is added between the comparison and the delete. A change
  -- that holds it already (the roster trigger, a removal) takes it again.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_company_id::text || ':' || p_fiscal_period_id::text, 0)
  );

  roster_version_id := public.annual_report_signer_roster_version(p_company_id, p_fiscal_period_id);
  IF roster_version_id IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
       SELECT working.role, working.signer_name
       FROM public.arsredovisning_signature_requests working
       WHERE working.company_id = p_company_id
         AND working.fiscal_period_id = p_fiscal_period_id
         AND working.annual_report_version_id IS NULL
         AND working.status = 'pending'
       EXCEPT
       SELECT locked.role, locked.signer_name
       FROM public.arsredovisning_signature_requests locked
       WHERE locked.company_id = p_company_id
         AND locked.annual_report_version_id = roster_version_id
     )
     OR EXISTS (
       SELECT locked.role, locked.signer_name
       FROM public.arsredovisning_signature_requests locked
       WHERE locked.company_id = p_company_id
         AND locked.annual_report_version_id = roster_version_id
       EXCEPT
       SELECT working.role, working.signer_name
       FROM public.arsredovisning_signature_requests working
       WHERE working.company_id = p_company_id
         AND working.fiscal_period_id = p_fiscal_period_id
         AND working.annual_report_version_id IS NULL
         AND working.status = 'pending'
     ) THEN
    RETURN;
  END IF;

  DELETE FROM public.arsredovisning_signature_requests working
  WHERE working.company_id = p_company_id
    AND working.fiscal_period_id = p_fiscal_period_id
    AND working.annual_report_version_id IS NULL
    AND working.status = 'pending';
END;
$$;

REVOKE ALL ON FUNCTION public.settle_annual_report_signer_roster(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_annual_report_signer_roster(uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.settle_annual_report_signer_roster(uuid, uuid) IS
  'Drops the unbound pending slots of a fiscal period when they equal the roster of the latest version with signer slots, role and name to the letter in both directions: the period then reads as that version''s roster again. Takes the period''s lock first. Called after a roster change, as the invoker.';

-- A slot that joins the unbound roster takes the period's lock before it is
-- written: the lock create_annual_report_version takes. So a roster change
-- and a lock of the same period run one after the other, and so do two
-- roster changes: what the trigger below reads holds until the change is
-- committed.
CREATE OR REPLACE FUNCTION public.lock_annual_report_signer_roster()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended(NEW.company_id::text || ':' || NEW.fiscal_period_id::text, 0)
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.lock_annual_report_signer_roster() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS lock_annual_report_signer_roster
  ON public.arsredovisning_signature_requests;
CREATE TRIGGER lock_annual_report_signer_roster
  BEFORE INSERT ON public.arsredovisning_signature_requests
  FOR EACH ROW
  WHEN (NEW.annual_report_version_id IS NULL AND NEW.status = 'pending')
  EXECUTE FUNCTION public.lock_annual_report_signer_roster();

-- After a statement has inserted unbound pending slots. When they are the
-- period's only ones, the period had no working roster before it, and the
-- locked roster is copied in next to them (the copy is told which slots the
-- statement inserted, so it does not take them for a working roster of its
-- own); the copy's own insert fires this again and finds nothing missing, so
-- no flag marks it. When the period had
-- unbound slots already, the insert is a later change, and a roster it made
-- equal to the locked one again is settled (rule 3). The first slots are not
-- settled: the removal's own copy is such a statement. So a first insert
-- that only repeats the locked roster to the letter (a member's own insert;
-- the doors refuse a person already on the roster) can leave unbound slots
-- equal to the locked roster, which a lock binds as the same people.
CREATE OR REPLACE FUNCTION public.start_annual_report_signer_working_roster()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  changed record;
BEGIN
  FOR changed IN
    SELECT
      added.company_id,
      added.fiscal_period_id,
      (array_agg(added.user_id ORDER BY added.created_at, added.id))[1] AS user_id,
      array_agg(added.id) AS added_ids
    FROM inserted added
    WHERE added.annual_report_version_id IS NULL
      AND added.status = 'pending'
    GROUP BY added.company_id, added.fiscal_period_id
    ORDER BY added.company_id, added.fiscal_period_id
  LOOP
    -- The period's lock is held: each of these slots took it before it was
    -- written (lock_annual_report_signer_roster).
    IF NOT EXISTS (
      SELECT 1
      FROM public.arsredovisning_signature_requests earlier
      WHERE earlier.company_id = changed.company_id
        AND earlier.fiscal_period_id = changed.fiscal_period_id
        AND earlier.annual_report_version_id IS NULL
        AND earlier.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM inserted added WHERE added.id = earlier.id)
    ) THEN
      PERFORM public.copy_annual_report_signer_roster(
        changed.company_id,
        changed.fiscal_period_id,
        changed.user_id,
        changed.added_ids
      );
    ELSE
      PERFORM public.settle_annual_report_signer_roster(changed.company_id, changed.fiscal_period_id);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.start_annual_report_signer_working_roster() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS start_annual_report_signer_working_roster
  ON public.arsredovisning_signature_requests;
CREATE TRIGGER start_annual_report_signer_working_roster
  AFTER INSERT ON public.arsredovisning_signature_requests
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.start_annual_report_signer_working_roster();

-- Who a removal takes off the working roster. p_signature_id is what the
-- roster shows: an unbound pending slot, or a slot the latest version has
-- bound. Answers the role and name, or no row when the slot is not on the
-- working roster (unknown, of another period or an older version, signed or
-- declined while unbound, already removed), when the person is on a version
-- filed or registered at Bolagsverket, or when the removal would not show
-- (rule 4: the last signer on the roster, whom the locked version has).
-- Reads only: the dry run of a removal, and the decision
-- remove_annual_report_signer acts on.
CREATE OR REPLACE FUNCTION public.remove_annual_report_signer_preview(
  p_company_id uuid,
  p_fiscal_period_id uuid,
  p_signature_id uuid
)
RETURNS TABLE (role text, signer_name text)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  target record;
  roster_version_id uuid;
  has_working_roster boolean;
BEGIN
  SELECT request.role, request.signer_name, request.status, request.annual_report_version_id
  INTO target
  FROM public.arsredovisning_signature_requests request
  WHERE request.id = p_signature_id
    AND request.company_id = p_company_id
    AND request.fiscal_period_id = p_fiscal_period_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  roster_version_id := public.annual_report_signer_roster_version(p_company_id, p_fiscal_period_id);
  has_working_roster := EXISTS (
    SELECT 1
    FROM public.arsredovisning_signature_requests working
    WHERE working.company_id = p_company_id
      AND working.fiscal_period_id = p_fiscal_period_id
      AND working.annual_report_version_id IS NULL
      AND working.status = 'pending'
  );

  -- A version filed or registered at Bolagsverket keeps its signers: neither
  -- a slot it has bound nor that person's unbound copy is removed. A signer
  -- added since, whom it does not have, can still be removed again.
  IF roster_version_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.annual_report_versions version
       WHERE version.id = roster_version_id
         AND version.status IN ('filed', 'registered')
     )
     AND EXISTS (
       SELECT 1
       FROM public.arsredovisning_signature_requests locked
       WHERE locked.company_id = p_company_id
         AND locked.annual_report_version_id = roster_version_id
         AND lower(trim(locked.role)) = lower(trim(target.role))
         AND lower(trim(locked.signer_name)) = lower(trim(target.signer_name))
     ) THEN
    RETURN;
  END IF;

  IF target.annual_report_version_id IS NULL THEN
    IF target.status <> 'pending' THEN
      RETURN;
    END IF;
  ELSIF target.annual_report_version_id IS DISTINCT FROM roster_version_id THEN
    RETURN;
  ELSIF has_working_roster AND NOT EXISTS (
    SELECT 1
    FROM public.arsredovisning_signature_requests working
    WHERE working.company_id = p_company_id
      AND working.fiscal_period_id = p_fiscal_period_id
      AND working.annual_report_version_id IS NULL
      AND working.status = 'pending'
      AND lower(trim(working.role)) = lower(trim(target.role))
      AND lower(trim(working.signer_name)) = lower(trim(target.signer_name))
  ) THEN
    -- The roster has changed since the lock, and the person is off it already.
    RETURN;
  END IF;

  -- The last signer on the roster, whom the locked version has: with no
  -- unbound slot left the period reads as the locked roster again, and they
  -- would be back on it at once. A last signer the locked version does not
  -- have is gone with the removal.
  IF roster_version_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM public.arsredovisning_signature_requests other
       WHERE other.company_id = p_company_id
         AND other.fiscal_period_id = p_fiscal_period_id
         AND (
           (has_working_roster AND other.annual_report_version_id IS NULL AND other.status = 'pending')
           OR (NOT has_working_roster AND other.annual_report_version_id = roster_version_id)
         )
         AND (
           lower(trim(other.role)) <> lower(trim(target.role))
           OR lower(trim(other.signer_name)) <> lower(trim(target.signer_name))
         )
     )
     AND EXISTS (
       SELECT 1
       FROM public.arsredovisning_signature_requests locked
       WHERE locked.company_id = p_company_id
         AND locked.annual_report_version_id = roster_version_id
         AND lower(trim(locked.role)) = lower(trim(target.role))
         AND lower(trim(locked.signer_name)) = lower(trim(target.signer_name))
     ) THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT target.role::text, target.signer_name::text;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_annual_report_signer_preview(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_annual_report_signer_preview(uuid, uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.remove_annual_report_signer_preview(uuid, uuid, uuid) IS
  'Who remove_annual_report_signer would take off the working roster of a fiscal period for a slot id: the role and name, or no row when nothing can be removed (not on the roster, a signer of a version filed or registered at Bolagsverket, or the roster''s last signer whom the locked version also has). Reads only.';

-- Remove a signer from the working roster: an unbound pending slot is
-- deleted; for a slot the latest version has bound, that roster is copied
-- into unbound slots first when the period has none, and the person's copy
-- is deleted. The slots a version has bound are never changed, and nothing
-- is removed that the preview refuses (a signer of a filed or registered
-- version among them). When what is left equals the locked roster, the
-- unbound slots are dropped (rule 3).
CREATE OR REPLACE FUNCTION public.remove_annual_report_signer(
  p_company_id uuid,
  p_fiscal_period_id uuid,
  p_signature_id uuid,
  p_user_id uuid
)
RETURNS TABLE (role text, signer_name text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  target record;
  removed_count integer;
BEGIN
  -- A member acts as themselves; the trusted service names the user it acts
  -- for. Keyed on the JWT role claim, as enforce_company_writer_role is.
  IF public.jwt_caller_is_end_user() AND p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Annual report signer user must match authenticated user'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The lock create_annual_report_version takes: the decision below holds
  -- until this change is committed.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_company_id::text || ':' || p_fiscal_period_id::text, 0)
  );

  SELECT preview.role, preview.signer_name
  INTO target
  FROM public.remove_annual_report_signer_preview(p_company_id, p_fiscal_period_id, p_signature_id) preview;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.arsredovisning_signature_requests working
    WHERE working.company_id = p_company_id
      AND working.fiscal_period_id = p_fiscal_period_id
      AND working.annual_report_version_id IS NULL
      AND working.status = 'pending'
  ) THEN
    PERFORM public.copy_annual_report_signer_roster(p_company_id, p_fiscal_period_id, p_user_id);
  END IF;

  DELETE FROM public.arsredovisning_signature_requests working
  WHERE working.company_id = p_company_id
    AND working.fiscal_period_id = p_fiscal_period_id
    AND working.annual_report_version_id IS NULL
    AND working.status = 'pending'
    AND lower(trim(working.role)) = lower(trim(target.role))
    AND lower(trim(working.signer_name)) = lower(trim(target.signer_name));
  GET DIAGNOSTICS removed_count = ROW_COUNT;
  IF removed_count = 0 THEN
    RETURN;
  END IF;

  PERFORM public.settle_annual_report_signer_roster(p_company_id, p_fiscal_period_id);

  RETURN QUERY SELECT target.role::text, target.signer_name::text;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_annual_report_signer(uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_annual_report_signer(uuid, uuid, uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.remove_annual_report_signer(uuid, uuid, uuid, uuid) IS
  'Removes a signer from the working roster of a fiscal period, as remove_annual_report_signer_preview decides: deletes the person''s unbound pending slot, after copying the latest locked roster into unbound slots when the period has none. When the unbound slots then equal the locked roster, they are dropped. Bound slots are never changed. Answers the role and name, or no row when nothing was removed.';

NOTIFY pgrst, 'reload schema';
