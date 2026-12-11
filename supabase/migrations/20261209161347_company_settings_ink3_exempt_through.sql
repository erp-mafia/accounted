-- An ideell förening's befrielse from särskild uppgift.
--
-- Skatteverket may exempt a förening that is undantagen från skattskyldighet
-- from the särskild uppgift of SFL 33 kap. 3 §: "Skatteverket får besluta om
-- undantag från skyldigheten att lämna särskilda uppgifter enligt 3 § om
-- uppgifterna inte behövs för kontroll av undantag från skattskyldigheten.
-- Ett beslut om undantag ska avse en viss tid och får återkallas." (33 kap.
-- 4 §). The förening applies on SKV 2501; Skatteverket: "Föreningen får ingen
-- deklaration på fem år om Skatteverket godkänner ansökan."
--
-- company_settings.ink3_exempt_through: the last day of the time the
-- decision covers. The deadline generator (src/lib/tax/deadline-config.ts,
-- ink3FilingDates) creates no Inkomstdeklaration 3 deadline for a
-- räkenskapsår that ends on or before it. NULL: no decision, every
-- räkenskapsår gets its deadline, as before.
--
-- A plain nullable date, like preliminary_tax_first_due_date: the doors
-- validate it with the shared sane-date schema. No CHECK on entity_type:
-- correcting the legal form rewrites entity_type alone, and only the INK3
-- deadline reads the column. company_settings policies and grants cover the
-- new column as they cover the table.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS ink3_exempt_through date;

COMMENT ON COLUMN public.company_settings.ink3_exempt_through IS
  'Last day of Skatteverket''s befrielse from särskild uppgift (SFL 33 kap. 4 §, SKV 2501). No Inkomstdeklaration 3 deadline for a räkenskapsår ending on or before it. NULL: none.';

NOTIFY pgrst, 'reload schema';
