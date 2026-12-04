-- Begränsat avdrag under omvänd skattskyldighet on a supplier invoice row.
--
-- Under omvänd skattskyldighet the buyer owes the whole self-assessed moms
-- (ML 2023:200 16 kap.) and reports it in ruta 30-32, but deducts it as
-- ingående moms only to the extent the purchase is used in its taxed
-- transactions (13 kap. 6 and 29 §§; Skatteverket: the self-assessed moms is
-- deducted "helt eller delvis" in ruta 48). A company with blandad
-- verksamhet therefore books 2614 (2624, 2634) whole, 2645 (2647 domestic)
-- only the deductible share, and the rest as cost on the row's account.
--
-- A domestic row's limited deduction is stored in the row itself (its
-- line_total grows by the non-deductible moms, its vat_amount is the
-- deductible part). A reverse-charge row cannot do that: the fiktiv moms is
-- computed on line_total, the supplier's net, so the share needs its own
-- column. The registration, the kontantmetoden payment, the utlägg and the
-- kontantmetoden carry read it through one rule
-- (reverseChargeNonDeductibleVat in
-- src/lib/bookkeeping/supplier-invoice-registration-lines.ts).
--
-- NULL = the row deducts all of its fiktiv moms (every row before this
-- column, and every row on an invoice without reverse charge). A share of 1
-- is stored as NULL, so 0 up to (not including) 1 is the only other state.

ALTER TABLE public.supplier_invoice_items
  ADD COLUMN IF NOT EXISTS reverse_charge_deduction_share numeric
    CONSTRAINT supplier_invoice_items_reverse_charge_deduction_share_range
    CHECK (
      reverse_charge_deduction_share IS NULL
      OR (reverse_charge_deduction_share >= 0 AND reverse_charge_deduction_share < 1)
    );

COMMENT ON COLUMN public.supplier_invoice_items.reverse_charge_deduction_share IS
  'Under omvänd skattskyldighet: the share (0 to below 1) of the row''s self-assessed moms deducted on 2645/2647 (ML 2023:200 13 kap. 29 §). The output moms (2614/2624/2634) stays whole and the rest is booked as cost on the row''s account. NULL = all of it deducted. See reverseChargeNonDeductibleVat in src/lib/bookkeeping/supplier-invoice-registration-lines.ts.';

NOTIFY pgrst, 'reload schema';
