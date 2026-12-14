-- group_tree_prefetch_candidates looks at the companies in batches.
--
-- 20261214160100 scored every company in use in one statement: one index
-- lookup in the ledger's day summaries per company, fiscal period and
-- account range. With a cold cache that ran past PostgREST's statement
-- timeout (8 s) on its first run. Each call now scores the next p_batch
-- companies after p_after (by id) and answers all of them, with 0 signs for
-- a company that shows none or is already in a tree a member sees, so the
-- caller (lib/commitments/tree-prefetch.ts) pages on with the last id and
-- picks the candidates itself. Fewer than p_batch rows: the end.
--
-- What makes a company a candidate is unchanged: a legal form that keeps an
-- aktiebok (p_entity_types), an org number that is a legal person's, in use
-- since p_active_since (a member signed in or a verifikat is dated), no tree
-- saved yet, and signs of a group: the books use an account for
-- koncernföretag (p_range_starts/p_range_ends), the aktiebok has a company
-- among its holders, a group link, a holding name.
--
-- SECURITY DEFINER: it reads auth.users for the last sign-in. Only the
-- service role may call it.

DROP FUNCTION IF EXISTS public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, integer);

CREATE FUNCTION public.group_tree_prefetch_candidates(
  p_entity_types   text[],
  p_range_starts   text[],
  p_range_ends     text[],
  p_active_since   timestamptz,
  p_after          uuid,
  p_batch          integer
)
RETURNS TABLE (company_id uuid, org_number text, provider_company_id text, created_at timestamptz, signals integer)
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
    WHERE c.id > p_after
      AND c.archived_at IS NULL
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
    ORDER BY c.id
    LIMIT greatest(p_batch, 0)
  )
  SELECT b.id, b.org_key, b.provider_company_id, b.created_at,
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM public.company_members m1
        JOIN public.company_members m2 ON m2.user_id = m1.user_id
        JOIN public.company_ownership_trees t ON t.company_id = m2.company_id
        WHERE m1.company_id = b.id
          AND t.tree->'nodes' @> jsonb_build_array(jsonb_build_object('key', 'org:' || b.org_key))
      ) THEN 0
      ELSE
        (EXISTS (
          SELECT 1
          FROM public.fiscal_periods fp
          CROSS JOIN unnest(p_range_starts, p_range_ends) AS r(range_start, range_end)
          CROSS JOIN LATERAL (
            SELECT 1 FROM public.ledger_account_days d
            WHERE d.company_id = b.id
              AND d.fiscal_period_id = fp.id
              AND d.account_number >= r.range_start
              AND d.account_number <= r.range_end
            LIMIT 1
          ) used
          WHERE fp.company_id = b.id
        ))::int
        + (EXISTS (
          SELECT 1 FROM public.share_register_events e
          JOIN public.parties p ON p.id = e.to_party_id
          WHERE e.company_id = b.id AND p.kind = 'company'
        ))::int
        + (EXISTS (SELECT 1 FROM public.company_group_links g WHERE g.company_id = b.id))::int
        + (b.name ILIKE '%holding%')::int
    END AS signals
  FROM base b
  ORDER BY b.id
$$;

COMMENT ON FUNCTION public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, uuid, integer) IS
  'The next p_batch companies after p_after that are in use and never had their public ownership tree fetched, each with its count of group signs (0 when none, or when a tree a member sees already covers it). The group map prefetch pages through them. Service role only.';

REVOKE ALL ON FUNCTION public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.group_tree_prefetch_candidates(text[], text[], text[], timestamptz, uuid, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
