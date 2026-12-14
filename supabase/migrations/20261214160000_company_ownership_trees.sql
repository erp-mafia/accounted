-- The public ownership tree of a company, as the group map (Företaget >
-- Koncern) last fetched it from the public registers: who owns the company
-- and what it owns, with shares and sources. One row per company; the server
-- fetches it again after 30 days (lib/commitments/ownership-tree.ts).
--
-- Public register data only. The provider drops every personnummer before
-- the tree is written: persons are names, companies are org numbers.
--
-- Members read their companies' trees; only the service role writes them,
-- so a tree is always what the register said, never edited by hand. What a
-- person adds that the registers do not hold lives in company_group_links
-- and the aktiebok. No audit trigger: this is a cache of a public source,
-- replaced whole on every fetch.

CREATE TABLE IF NOT EXISTS public.company_ownership_trees (
  company_id  uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  source      text NOT NULL CHECK (source IN ('tic')),
  fetched_at  timestamptz NOT NULL,
  tree        jsonb NOT NULL CHECK (jsonb_typeof(tree) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.company_ownership_trees IS
  'The public ownership tree of a company as last fetched for the group map: nodes (companies by org number, persons by name, never a personnummer) and ownership links with shares and sources. Written by the service role only; refetched after 30 days.';

ALTER TABLE public.company_ownership_trees ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_ownership_trees TO service_role;
GRANT SELECT ON TABLE public.company_ownership_trees TO authenticated;
-- no-grant: anon on public.company_ownership_trees (members only)

CREATE POLICY "view own-company company_ownership_trees"
  ON public.company_ownership_trees FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));
-- No insert, update or delete policy: the service role writes a fetched tree.

CREATE TRIGGER set_updated_at_company_ownership_trees
  BEFORE UPDATE ON public.company_ownership_trees
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

NOTIFY pgrst, 'reload schema';
