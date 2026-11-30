-- =============================================================================
-- k10_owner_inputs: three answers a delägare gives for the K10 underlag of an
-- inkomstår, under IL 57 kap. as amended by SFS 2025:1361.
--
--   1. spouse_party_id: the other delägare in the same company the owner was
--      married to at the start of the inkomstår. 57:16 andra stycket: the
--      lönebaserat utrymme is computed jointly for the makar's shares and
--      split equally per share. The code writes the pair on both rows.
--   2. other_holdings_pct: the owner's holdings of kvalificerade andelar in
--      other fåmansföretag, summed in percent. 57:11 a: one grundbelopp per
--      owner in all, split in proportion to the holdings when the shares'
--      grundbelopp together would exceed it. NULL: no such holdings.
--   3. qualified: whether the owner's shares are kvalificerade (57:4). NULL
--      while unanswered.
--
-- uses_basic_amount stays for the rows saved before this migration: false
-- there reads as holdings in another company whose size is not given yet.
--
-- pg-test: tests/pg/owner-tax.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.k10_owner_inputs
  ADD COLUMN IF NOT EXISTS spouse_party_id uuid,
  ADD COLUMN IF NOT EXISTS other_holdings_pct numeric(7, 2),
  ADD COLUMN IF NOT EXISTS qualified boolean;

ALTER TABLE public.k10_owner_inputs
  DROP CONSTRAINT IF EXISTS k10_owner_inputs_spouse_not_self;
ALTER TABLE public.k10_owner_inputs
  ADD CONSTRAINT k10_owner_inputs_spouse_not_self
  CHECK (spouse_party_id IS NULL OR spouse_party_id <> party_id);

ALTER TABLE public.k10_owner_inputs
  DROP CONSTRAINT IF EXISTS k10_owner_inputs_spouse_same_company;
ALTER TABLE public.k10_owner_inputs
  ADD CONSTRAINT k10_owner_inputs_spouse_same_company
  FOREIGN KEY (spouse_party_id, company_id) REFERENCES public.parties(id, company_id) ON DELETE SET NULL (spouse_party_id);

ALTER TABLE public.k10_owner_inputs
  DROP CONSTRAINT IF EXISTS k10_owner_inputs_other_holdings_pct_range;
ALTER TABLE public.k10_owner_inputs
  ADD CONSTRAINT k10_owner_inputs_other_holdings_pct_range
  CHECK (other_holdings_pct IS NULL OR (other_holdings_pct >= 0 AND other_holdings_pct <= 10000));

CREATE INDEX IF NOT EXISTS idx_k10_owner_inputs_spouse
  ON public.k10_owner_inputs (spouse_party_id) WHERE spouse_party_id IS NOT NULL;

COMMENT ON COLUMN public.k10_owner_inputs.spouse_party_id IS
  'The other delägare in this company the owner was married to at the start of the inkomstår (IL 57:16 andra stycket). Written on both rows of the pair.';
COMMENT ON COLUMN public.k10_owner_inputs.other_holdings_pct IS
  'The owner''s holdings of kvalificerade andelar in other fåmansföretag, summed in percent (IL 57:11 a). NULL: none.';
COMMENT ON COLUMN public.k10_owner_inputs.qualified IS
  'Whether the owner''s shares are kvalificerade andelar (IL 57:4). NULL while unanswered.';

NOTIFY pgrst, 'reload schema';
