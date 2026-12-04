-- Match on arrival: a weaker proposal level, mojlig, and the reason a check
-- proposed nothing.
-- pg-test: skip (a CHECK widened, an additive nullable column and its CHECK: no trigger, function or policy)
--
-- mojlig is the amount alone, proposed only for a pair that is the only one
-- both ways: the document has exactly one open bank row with its amount near
-- its date, and that row could be no other open document's payment
-- (src/lib/documents/bank-match/decide.ts possibleBankMatch). Like every
-- level it is a proposal a person confirms, never a link or a booking.
--
-- bank_match_no_match_reason says why the last check proposed nothing, so a
-- person or an agent sees what is missing instead of an empty answer:
-- not_searchable, no_bank_row, several_bank_rows, other_underlag,
-- no_agreement (src/lib/documents/inbox-bank-match.ts). NULL while a proposal
-- stands and for an item never checked.
--
-- The evidence-level CHECK is replaced by one that also allows mojlig; every
-- value the old one allowed stays allowed. Both CHECKs are added NOT VALID and
-- validated in 20261204140100, in a separate transaction, as 20261017010000
-- did. Nothing is backfilled: the rules version in the stored key makes the
-- app look at each open item once more.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.invoice_inbox_items
  DROP CONSTRAINT invoice_inbox_items_bank_match_evidence_level_check,
  ADD CONSTRAINT invoice_inbox_items_bank_match_evidence_level_check CHECK (
    bank_match_evidence_level IN ('exakt', 'stark', 'trolig', 'mojlig')
  ) NOT VALID,
  ADD COLUMN bank_match_no_match_reason text,
  ADD CONSTRAINT invoice_inbox_items_bank_match_no_match_reason_check CHECK (
    bank_match_no_match_reason IN ('not_searchable', 'no_bank_row', 'several_bank_rows', 'other_underlag', 'no_agreement')
  ) NOT VALID;

COMMENT ON COLUMN public.invoice_inbox_items.bank_match_evidence_level IS
  'exakt (OCR and amount), stark (amount and payee giro), trolig (amount, date window and name), mojlig (the amount alone, for a pair that is the only one both ways). Never a score.';
COMMENT ON COLUMN public.invoice_inbox_items.bank_match_no_match_reason IS
  'Why the last match-on-arrival check proposed nothing: not_searchable, no_bank_row, several_bank_rows, other_underlag or no_agreement. NULL while a proposal stands and for an item never checked.';

NOTIFY pgrst, 'reload schema';
