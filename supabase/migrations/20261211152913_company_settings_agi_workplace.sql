-- company_settings: the company's tjänsteställe for the arbetsgivardeklaration.
--
-- SFL 26 kap. 19 a § första stycket 7 (from 2023): the individuppgift states
-- "arbetsplatsens adress, om betalningsmottagaren har haft endast en
-- arbetsplats i en och samma anställning under redovisningsperioden".
-- Skatteverket's Fältlista 1.1.18.1, fält 245 ArbetsplatsensGatuadress and
-- 246 ArbetsplatsensOrt (TEXT50); kontroller S_186 and S_187: both or
-- neither.
--
-- Each employee answers where they work (employees.workplace_street,
-- workplace_city, workplace_several; migration 20261211104417). A company
-- whose employees mostly work in one place states that place once here:
-- "our employees work here unless their own page says otherwise". It is the
-- answer for an employee without one of their own; an employee's own answer
-- (another tjänsteställe, or several) always wins. NULL: the company has
-- stated none, and nothing is assumed: Accounted never guesses an address.
--
-- Same TEXT50 shape as the employee columns: trimmed, 1 to 50 characters,
-- no < or >, and the street and ort together or neither. company_settings
-- policies and grants cover the new columns as they cover the table.
--
-- pg-test: covered-by tests/pg/company-settings-agi-workplace.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS agi_workplace_street text
    CONSTRAINT company_settings_agi_workplace_street_format_check
      CHECK (agi_workplace_street = btrim(agi_workplace_street) AND char_length(agi_workplace_street) BETWEEN 1 AND 50 AND agi_workplace_street !~ '[<>]'),
  ADD COLUMN IF NOT EXISTS agi_workplace_city text
    CONSTRAINT company_settings_agi_workplace_city_format_check
      CHECK (agi_workplace_city = btrim(agi_workplace_city) AND char_length(agi_workplace_city) BETWEEN 1 AND 50 AND agi_workplace_city !~ '[<>]');

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_agi_workplace_both_or_neither_check
    CHECK ((agi_workplace_street IS NULL) = (agi_workplace_city IS NULL));

COMMENT ON COLUMN public.company_settings.agi_workplace_street IS
  'AGI fält 245 ArbetsplatsensGatuadress for an employee without an answer of their own: the street (or other lägesangivelse) of the company''s tjänsteställe. Set with agi_workplace_city. Null: none stated, nothing assumed.';
COMMENT ON COLUMN public.company_settings.agi_workplace_city IS
  'AGI fält 246 ArbetsplatsensOrt for an employee without an answer of their own. Set with agi_workplace_street.';

NOTIFY pgrst, 'reload schema';
