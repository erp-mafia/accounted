-- categorization_templates: templates saved under a cut name get the whole one.
--
-- normalizeMerchantName (src/lib/documents/core-receipt-matcher.ts) takes the
-- legal form off a counterparty's name: ab, hb, kb, ek, för, stiftelse. It
-- told a word from a part of one without knowing å, ä, ö and é as letters, so
-- "Föräldraföreningen" lost its "för" and "Ekängen" its "ek". Its SQL mirror,
-- normalize_counterparty_key(), always kept them. A template saved under the
-- cut name was therefore never found by the ledger statistics or the other
-- readers that compute the key in SQL.
--
-- The TypeScript now draws the line where the SQL does. The mirror is not
-- changed. This gives each template saved under a cut name the key the mirror
-- computes from the names it was learned from (counterparty_aliases), and
-- keeps the cut name as an alias, as a rename by hand does: code that still
-- computes it finds the template by the alias.
--
-- Untouched: a template whose name is not what the old rule made of one of
-- its own aliases (a name a person gave it), and one whose company already
-- has a template under the whole name.
--
-- pg-test: covered-by tests/pg/counterparty-templates-whole-name.pg.test.ts

WITH suspects AS (
  -- Only a legal form next to å, ä, ö or é was cut. Asked first, so the key
  -- is computed for a few aliases and not for every one there is.
  SELECT t.id, t.company_id, t.counterparty_name, public.normalize_counterparty_key(a.alias) AS whole
    FROM public.categorization_templates t
   CROSS JOIN LATERAL unnest(t.counterparty_aliases) AS a(alias)
   WHERE a.alias ~* '[åäöé](ab|hb|kb|ek|för|stiftelse)|(ab|hb|kb|ek|för|stiftelse)[åäöé]'
), cut AS (
  SELECT DISTINCT ON (s.id) s.id, s.company_id, s.counterparty_name, s.whole
    FROM suspects s
   WHERE s.whole <> s.counterparty_name
     -- What the old rule made of the whole name.
     AND s.counterparty_name = btrim(regexp_replace(
           regexp_replace(s.whole, '(?<![a-z0-9_])(ab|hb|kb|ek|för|stiftelse)(?![a-z0-9_])', '', 'g'),
           '[[:space:]]+', ' ', 'g'))
   GROUP BY s.id, s.company_id, s.counterparty_name, s.whole
   ORDER BY s.id, count(*) DESC, s.whole
)
UPDATE public.categorization_templates t
   SET counterparty_name = c.whole,
       counterparty_aliases = CASE
         WHEN c.counterparty_name = ANY (t.counterparty_aliases) THEN t.counterparty_aliases
         ELSE t.counterparty_aliases || c.counterparty_name
       END
  FROM cut c
 WHERE t.id = c.id
   AND NOT EXISTS (
     SELECT 1 FROM public.categorization_templates other
      WHERE other.company_id = c.company_id AND other.counterparty_name = c.whole
   );
