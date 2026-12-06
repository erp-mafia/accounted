-- link_invoice_to_voucher: a kontantmetod card sale links to its invoice.
-- pg-test: tests/pg/link-invoice-voucher-card-sale.pg.test.ts
--
-- THE GAP: under kontantmetoden an invoice that was never booked is settled
-- by the verifikat that booked its sale at payment, read on its debit side
-- (invoice_settlement_side() = 'bank_debit'). invoice_settlement_line()
-- counted a debit on 19xx (the firm's liquid funds) or 2013 (the owner's
-- private funds, 20261031225028) and nothing else. A sale paid by card
-- (Stripe, a card terminal, Klarna) is booked when the card is charged on
-- the claim on the card acquirer until its payout: Dr 1686 Fordringar för
-- kontokort och kuponger / Cr 30xx + 26xx (swedish-daily-bookkeeping,
-- payment-providers §2 and §9; 1580 is the same account's number in BAS
-- 2025, still booked on in a ledger kept on that chart or moved in from
-- another system). The customer has paid and is discharged, so that
-- verifikat is the sale's whole booking, but an invoice made for it
-- afterwards could not be linked to it (LINK_VOUCHER_NO_AR_CREDIT). The
-- invoice stayed unpaid, and the year-end cut-off then carried it as a
-- kundfordran with revenue and moms a second time.
--
-- THE RULE NOW, in invoice_settlement_line(side, account): on the bank_debit
-- side a line settles when it is on 19xx, on 2013, or on 1686 / 1580. On the
-- ar_credit side nothing changes: 151x. The TypeScript candidate matcher and
-- validator read the twin (lib/invoices/invoice-settlement-side.ts,
-- settlesOnAccount, CARD_ACQUIRER_RECEIVABLE_ACCOUNTS), pinned to this
-- function by a pg-real parity test.
--
-- What does not change: link_invoice_to_voucher reads this function and is
-- not restated. On the bank_debit side it still books nothing and still asks
-- invoice_voucher_books_sale() (#146), so a payout (Dr 1930 / Cr 1686) or a
-- fee (Dr 6570 / Cr 1686) is no payment of the invoice: neither books its
-- sale. The payment row is dated on the linked verifikat's date, so an
-- invoice whose card sale fell in the closing year is paid on its last day
-- and the year-end cut-off (payment rows on or before period end) does not
-- carry it. No table change, no trigger touched, no row rewritten. Grants
-- are restated as 20261031225028 wrote them.

CREATE OR REPLACE FUNCTION public.invoice_settlement_line(
  p_settlement_side text,
  p_account_number text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT CASE
    WHEN p_settlement_side = 'bank_debit'
      THEN p_account_number LIKE '19%' OR p_account_number IN ('2013', '1686', '1580')
    ELSE p_account_number LIKE '151%'
  END
$$;

REVOKE ALL ON FUNCTION public.invoice_settlement_line(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invoice_settlement_line(text, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.invoice_settlement_line(text, text) IS
  'Whether a verifikat line on p_account_number is on the settlement side invoice_settlement_side() names: bank_debit (a kontantmetod invoice never booked) = 19xx liquid funds, 2013 Övriga egna uttag (the customer paid the owner privately, 20261031225028), or 1686 / 1580 Fordringar för kontokort och kuponger (a card sale booked when the card was charged; 1580 is the BAS 2025 number, 20261206220000); ar_credit = 151x. Read by link_invoice_to_voucher; the TypeScript twin is settlesOnAccount (lib/invoices/invoice-settlement-side.ts).';
