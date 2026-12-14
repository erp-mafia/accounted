-- The companies whose public ownership tree the group map fetches before
-- anyone opens it (lib/commitments/tree-prefetch.ts, run by the hourly
-- cron). A tree costs a register call, so only companies that show a group
-- are picked, and only once:
--
--   * a legal form that keeps an aktiebok (p_entity_types, from the legal
--     form profiles) and an org number that is a legal person's;
--   * in use: a member signed in, or a verifikat is dated, on or after
--     p_active_since;
--   * at least one sign of a group: the books use an account for
--     koncernföretag (p_range_starts/p_range_ends, from the årsredovisning's
--     K2 mapping), the aktiebok has a company among its holders, the company
--     has a group link, or its name says holding;
--   * no tree saved for it yet (a refetch stays with the map's own button),
--     and its org number is not already a node of a tree saved for a company
--     that shares a member with it: that member's map shows it already.
--
-- Most signs first, then companies whose register id is known (one call
-- instead of two), newest first. The account check reads the ledger's day
-- summaries (ledger_account_days) by company, period and account range, so
-- it stays an index lookup per company.
--
-- SECURITY DEFINER: it reads auth.users for the last sign-in. Only the
-- service role may call it.

CREATE OR REPLACE FUNCTION public.group_tree_prefetch_candidates(
  p_entity_types   text[],
  p_range_starts   text[],
  p_range_ends     text[],
  p_active_since   timestamptz,
  p_limit          integer
)
RETURNS TABLE (company_id uuid, org_number text, provider_company_id text, signals integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH base AS MATERIALIZED (
    SELECT c.id, c.name, c.created_at,
           c.tic_snapshot->>'companyId' AS provider_company_id,
           public.org_number_key(c.org_number) AS org_key
    FROM public.companies c
    WHERE c.archived_at IS NULL
      AND c.entity_type = ANY (p_entity_types)
      AND public.org_number_key(c.org_number) IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.company_ownership_trees t WHERE t.company_id = c.id)
      AND (
        EXISTS (
          SELECT 1 FROM public.company_members m
          JOIN auth.users u ON u.id = m.user_id
          WHERE m.company_id = c.id AND u.last_sign_in_at >= p_active_since
        )
        OR EXISTS (
          SELECT 1 FROM public.journal_entries je
          WHERE je.company_id = c.id AND je.entry_date >= p_active_since::date
        )
      )
  ),
  uncovered AS MATERIALIZED (
    SELECT b.* FROM base b
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.company_members m1
      JOIN public.company_members m2 ON m2.user_id = m1.user_id
      JOIN public.company_ownership_trees t ON t.company_id = m2.company_id
      WHERE m1.company_id = b.id
        AND t.tree->'nodes' @> jsonb_build_array(jsonb_build_object('key', 'org:' || b.org_key))
    )
  ),
  scored AS MATERIALIZED (
    SELECT o.*,
      (EXISTS (
        SELECT 1
        FROM public.fiscal_periods fp
        CROSS JOIN unnest(p_range_starts, p_range_ends) AS r(range_start, range_end)
        CROSS JOIN LATERAL (
          SELECT 1 FROM public.ledger_account_days d
          WHERE d.company_id = o.id
            AND d.fiscal_period_id = fp.id
            AND d.account_number >= r.range_start
            AND d.account_number <= r.range_end
          LIMIT 1
        ) used
        WHERE fp.company_id = o.id
      ))::int
      + (EXISTS (
        SELECT 1 FROM public.share_register_events e
        JOIN public.parties p ON p.id = e.to_party_id
        WHERE e.company_id = o.id AND p.kind = 'company'
      ))::int
      + (EXISTS (SELECT 1 FROM public.company_group_links g WHERE g.company_id = o.id))::int
      + (o.name ILIKE '%holding%')::int AS signals
    FROM uncovered o
  )
  SELECT s.id, s.org_key, s.provider_company_id, s.signals
  FROM scored s
  WHERE s.signals > 0
  ORDER BY s.signals DESC, (s.provider_company_id IS NOT NULL) DESC, s.created_at DESC
  LIMIT greatest(p_limit, 0)
$$;

COMMENT ON FUNCTION public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, integer) IS
  'The companies whose public ownership tree is worth fetching before anyone opens the group map: in use, showing a group, never fetched and not already in a tree their members see. Service role only.';

REVOKE ALL ON FUNCTION public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
