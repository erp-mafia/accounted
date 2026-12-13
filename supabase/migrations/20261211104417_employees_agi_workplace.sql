-- employees: where the employee works, for the arbetsgivardeklaration.
--
-- SFL 26 kap. 19 a § första stycket 7 (from 2023): the individuppgift states
-- "arbetsplatsens adress, om betalningsmottagaren har haft endast en
-- arbetsplats i en och samma anställning under redovisningsperioden".
-- Skatteverket's Fältlista 1.1.18.1, fält 245 ArbetsplatsensGatuadress and
-- 246 ArbetsplatsensOrt (TEXT50): "Här fyller du i gatuadressen till den
-- arbetsplats där betalningsmottagaren haft sitt tjänsteställe under
-- redovisningsperioden. Finns ingen gatuadress fyller du i annan
-- lägesangivelse. Om betalningsmottagaren haft flera tjänsteställen hos er
-- under redovisningsperioden ska fältet utelämnas." Kontroller S_186 and
-- S_187: both or neither. Fält 060 Arbetsställenummer (0-99999): "Arbetsgivare
-- som bedriver verksamhet vid fler än ett arbetsställe ska fylla i
-- arbetsställenummer."
--
-- Which address is a remote, hybrid or travelling employee's tjänsteställe is
-- the employer's to say: Accounted never guesses one.
--   workplace_street, workplace_city: the one tjänsteställe; both or neither.
--   workplace_several: the employee had several tjänsteställen; no address.
--   Neither: not answered yet, and the individuppgift leaves the fields out.
--   arbetsstallenummer: the SCB number of the arbetsställe; null: none.
--
-- New columns with their CHECKs on a table of a few thousand rows: nothing
-- to fail yet. employees is written by every employee edit: fail the
-- migration job instead of queueing those writes behind a long lock.
--
-- pg-test: covered-by tests/pg/employees-agi-workplace.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS workplace_street text
    CONSTRAINT employees_workplace_street_format_check
      CHECK (workplace_street = btrim(workplace_street) AND char_length(workplace_street) BETWEEN 1 AND 50 AND workplace_street !~ '[<>]'),
  ADD COLUMN IF NOT EXISTS workplace_city text
    CONSTRAINT employees_workplace_city_format_check
      CHECK (workplace_city = btrim(workplace_city) AND char_length(workplace_city) BETWEEN 1 AND 50 AND workplace_city !~ '[<>]'),
  ADD COLUMN IF NOT EXISTS workplace_several boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS arbetsstallenummer integer
    CONSTRAINT employees_arbetsstallenummer_range_check
      CHECK (arbetsstallenummer BETWEEN 0 AND 99999);

ALTER TABLE public.employees
  ADD CONSTRAINT employees_workplace_both_or_neither_check
    CHECK ((workplace_street IS NULL) = (workplace_city IS NULL)),
  ADD CONSTRAINT employees_workplace_several_no_address_check
    CHECK (NOT workplace_several OR workplace_street IS NULL);

COMMENT ON COLUMN public.employees.workplace_street IS
  'AGI fält 245 ArbetsplatsensGatuadress: the street (or other lägesangivelse) of the employee''s one tjänsteställe. Set with workplace_city. Null: several tjänsteställen or not answered.';
COMMENT ON COLUMN public.employees.workplace_city IS
  'AGI fält 246 ArbetsplatsensOrt: the ort (or nearest tätort or kommun) of the employee''s one tjänsteställe. Set with workplace_street.';
COMMENT ON COLUMN public.employees.workplace_several IS
  'The employee had several tjänsteställen: AGI fält 245 and 246 are left out (Fältlista 1.1.18.1).';
COMMENT ON COLUMN public.employees.arbetsstallenummer IS
  'AGI fält 060 Arbetsställenummer (SCB), for an employer with more than one arbetsställe. Null: none.';

NOTIFY pgrst, 'reload schema';
