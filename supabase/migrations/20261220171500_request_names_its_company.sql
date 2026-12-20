-- A request may name the company it acts in, so that work started in one
-- company finishes there.
-- pg-test: tests/pg/request-company-pin.pg.test.ts
-- PostgREST end to end: tests/tool-pg/request-company-pin.tool.test.ts
--
-- WHY
--
-- Row security admits a session's writes in its active company, which
-- current_active_company_id() reads from user_preferences for each statement.
-- There is one active company per person, shared by every tab. An approval in
-- the app is many statements: the claim, the executor's reads and writes, the
-- outcome. When the person switched company in another tab while one ran, the
-- statements still to come were judged in the other company and refused: an
-- invoice marked as issued whose verifikat was refused, and whose way back to
-- draft was refused too.
--
-- Committing on the service role instead kept the company but lost the person:
-- the rules that read auth.uid() (committed_by, committed_auth_uid and role,
-- voucher_sequences, the events) named the draft's author or the server.
--
-- WHAT CHANGES
--
-- current_active_company_id() first looks for the header x-accounted-company
-- (src/lib/supabase/company-pin.ts, sent only by the app's approval doors).
--   * Without it: the body of 20260702093000, the only definition before this
--     one, unchanged: the validated preference, else the first membership.
--   * With it: that company, if the person is a member of it and it is not
--     archived, asked again for each statement as the preference is. Otherwise
--     NULL, so no policy admits anything: a membership taken away meanwhile
--     never falls back to another of the person's companies.
--
-- auth.uid(), the role and the JWT are the person's own throughout, so every
-- policy, trigger and function that reads them records what it did before.
-- current_user_can_write() reads the person's role in the company this
-- function answers, so it follows the pin.
--
-- TRUST
--
-- A session can send any header, and gains nothing by this one: it reaches
-- only companies the person is a live member of, and the person can already
-- make any of those active by writing their own user_preferences row
-- (user_preferences_update). Without auth.uid() (anon, the service role) the
-- answer is NULL, as before.
--
-- resolve_active_company() and its gated twin do not read the header: they
-- answer which company the person has active now, which is what the doors ask.
--
-- Safe for the code production runs today: it sends no such header.

CREATE OR REPLACE FUNCTION public.current_active_company_id()
  RETURNS uuid
  LANGUAGE sql
  STABLE SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
  SELECT CASE
    WHEN COALESCE(strpos(current_setting('request.headers', true), '"x-accounted-company"'), 0) > 0 THEN (
      -- Compared as text: a value that is not a uuid names no company. NULLIF:
      -- the planner evaluates the cast for its estimate whichever branch runs,
      -- and the setting is '' on a connection whose earlier request had one.
      SELECT cm.company_id
      FROM public.company_members cm
      JOIN public.companies c
        ON c.id = cm.company_id AND c.archived_at IS NULL
      WHERE cm.user_id = auth.uid()
        AND cm.company_id::text = lower(NULLIF(current_setting('request.headers', true), '')::json ->> 'x-accounted-company')
    )
    ELSE COALESCE(
      (
        SELECT up.active_company_id
        FROM public.user_preferences up
        JOIN public.company_members cm
          ON cm.user_id = up.user_id AND cm.company_id = up.active_company_id
        JOIN public.companies c
          ON c.id = cm.company_id AND c.archived_at IS NULL
        WHERE up.user_id = auth.uid()
      ),
      (
        SELECT cm.company_id
        FROM public.company_members cm
        JOIN public.companies c
          ON c.id = cm.company_id AND c.archived_at IS NULL
        WHERE cm.user_id = auth.uid()
        ORDER BY cm.created_at ASC
        LIMIT 1
      )
    )
  END;
$function$;

COMMENT ON FUNCTION public.current_active_company_id() IS
  'The company a session''s statement acts in: the one its request names in x-accounted-company (src/lib/supabase/company-pin.ts) while the person is a member of it, NULL when they are not; without the header the person''s active company (user_preferences), else their first membership. Read by RLS.';
