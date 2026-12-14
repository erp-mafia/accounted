-- =============================================================================
-- ink2_declaration_inputs.share_sales: the company's answer, per sale, to what
-- it sold, for INK2S 4.7 Avyttring av delägarrätter (and 4.8 a/c for an andel
-- i handelsbolag)
--
-- Skatteverket taxes a sale by the character of what was sold (SKV 294,
-- "Aktier och andelar"): a vinst on näringsbetingade aktier is not taxed and a
-- förlust not deducted (IL 25 a kap. 5 §), a vinst on kapitalplaceringsaktier
-- is taxed and a förlust deducted only against vinster on delägarrätter
-- (IL 48 kap. 26 §), and a sold handelsbolagsandel is adjusted at punkt 4.8.
-- The books cannot tell which, so the company answers for each verifikat that
-- books a result on a share-sale account, and nothing is assumed.
--
-- share_sales maps a journal entry id (the verifikat) to the answer:
--   naringsbetingad              näringsbetingade andelar
--   naringsbetingad_inom_ett_ar  näringsbetingade, marknadsnoterade andelar sold
--                                before a year as näringsbetingade (25 a kap. 6 §)
--   kapitalplacering             kapitalplaceringsaktier and other delägarrätter
--                                that are not näringsbetingade
--   handelsbolagsandel           an andel i handelsbolag (punkt 4.8)
--   annat                        no delägarrätt held as kapitaltillgång
-- The CHECK holds the shape; which verifikat is a sale is read from the books
-- by the app (lib/reports/ink2/share-sales.ts), and an answer for a verifikat
-- that no longer books a sale is ignored.
--
-- The column rides on the table's RLS, writer-role, stay-put, audit and
-- updated_at triggers (20261210014800).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.ink2_declaration_share_sales_valid(p_values jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_values) IS DISTINCT FROM 'object' THEN false
    ELSE (SELECT count(*) FROM jsonb_object_keys(p_values)) <= 10000
      AND NOT EXISTS (
        SELECT 1
          FROM jsonb_each(p_values) AS e
         WHERE e.key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR jsonb_typeof(e.value) IS DISTINCT FROM 'string'
            OR (e.value #>> '{}') NOT IN (
                 'naringsbetingad',
                 'naringsbetingad_inom_ett_ar',
                 'kapitalplacering',
                 'handelsbolagsandel',
                 'annat'
               )
      )
  END
$$;

COMMENT ON FUNCTION public.ink2_declaration_share_sales_valid(jsonb) IS
  'CHECK helper for ink2_declaration_inputs.share_sales: an object of journal entry ids (lower-case uuid) to the answer for that sale (INK2S 4.7 and 4.8 a/c).';

ALTER TABLE public.ink2_declaration_inputs
  ADD COLUMN share_sales jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT ink2_declaration_inputs_share_sales_check
    CHECK (public.ink2_declaration_share_sales_valid(share_sales));

COMMENT ON COLUMN public.ink2_declaration_inputs.share_sales IS
  'Per verifikat that books a result on a share-sale account: what was sold (näringsbetingade andelar, kapitalplacering, handelsbolagsandel, other), the company''s answer for INK2S 4.7 and 4.8 a/c.';

NOTIFY pgrst, 'reload schema';
