-- link_invoice_to_voucher: a kontantmetod card sale links to its invoice.
-- pg-test: tests/pg/link-invoice-voucher-card-sale.pg.test.ts (the link) and
-- tests/pg/invoice-voucher-books-sale-parity.pg.test.ts (the SQL/TypeScript
-- parity of invoice_voucher_books_sale)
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
-- THE PAYOUT IN THE SAME VERIFIKAT, in invoice_voucher_books_sale(): the
-- settlement side sums every debit on a settling account and nets no
-- credit. A samlingsverifikat that books the card sale and its payout
-- together (Dr 1686 1250 / Cr 3001 1000 / Cr 2611 250 / Dr 1930 1220 /
-- Dr 6570 30 / Cr 1686 1250) would read 2470: the same money once on 1686
-- and again on 1930, enough to mark a second invoice paid whose sale was
-- never booked. So, the way a 2013 debit beside a 19xx credit is already
-- refused (#146), a verifikat that credits 1686 / 1580 while debiting 19xx
-- or 2013 (the claim paid out to the bank or to the owner) is no payment of
-- an invoice on the bank_debit side: LINK_VOUCHER_NO_SALE. A fee credited
-- to 1686 in the sale's own verifikat (no 19xx or 2013 debit) still links.
-- No bank_debit link in production had that shape when this was written.
--
-- What does not change: link_invoice_to_voucher reads both functions and is
-- not restated; only its comment is, to name the accounts. On the
-- bank_debit side it still books nothing and still asks
-- invoice_voucher_books_sale() (#146), so a payout (Dr 1930 / Cr 1686) or a
-- fee (Dr 6570 / Cr 1686) is no payment of the invoice: neither books its
-- sale. The payment row is dated on the linked verifikat's date, so an
-- invoice whose card sale fell in the closing year is paid on its last day
-- and the year-end cut-off (payment rows on or before period end) does not
-- carry it. No table change, no trigger touched, no row rewritten. Grants
-- are restated as 20261031225028 and 20261109060100 wrote them; the comment
-- of link_invoice_to_voucher is 20261126170500's with the two account
-- sentences extended.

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

CREATE OR REPLACE FUNCTION public.invoice_voucher_books_sale(
  p_lines jsonb,
  p_line_accounts text[]
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  WITH l AS (
    SELECT e ->> 'account_number' AS account_number,
           COALESCE((e ->> 'debit_amount')::numeric, 0) AS debit_amount,
           COALESCE((e ->> 'credit_amount')::numeric, 0) AS credit_amount
    FROM jsonb_array_elements(COALESCE(p_lines, '[]'::jsonb)) AS e
  )
  SELECT EXISTS (
           SELECT 1 FROM l
           WHERE l.credit_amount > 0
             AND (l.account_number LIKE '3%'
                  OR l.account_number LIKE '151%'
                  OR l.account_number = ANY (COALESCE(p_line_accounts, ARRAY[]::text[])))
         )
     AND NOT (
           EXISTS (SELECT 1 FROM l WHERE l.account_number = '2013' AND l.debit_amount > 0)
       AND EXISTS (SELECT 1 FROM l WHERE l.account_number LIKE '19%' AND l.credit_amount > 0)
     )
     -- The claim on the card acquirer paid out in the same verifikat: the
     -- 19xx or 2013 debit is that payout, not the customer's payment.
     AND NOT (
           EXISTS (SELECT 1 FROM l WHERE l.account_number IN ('1686', '1580') AND l.credit_amount > 0)
       AND EXISTS (SELECT 1 FROM l WHERE (l.account_number LIKE '19%' OR l.account_number = '2013')
                                     AND l.debit_amount > 0)
     )
$$;

REVOKE ALL ON FUNCTION public.invoice_voucher_books_sale(jsonb, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invoice_voucher_books_sale(jsonb, text[]) TO authenticated, service_role;

COMMENT ON FUNCTION public.invoice_voucher_books_sale(jsonb, text[]) IS
  'Whether a verifikat (p_lines: [{account_number, debit_amount, credit_amount}]) books the sale or the receivable of an invoice whose lines post to p_line_accounts (invoice_items.revenue_account): a credit on 3xxx, on 151x or on one of p_line_accounts, no 2013 debit beside a 19xx credit, and no 1686 / 1580 credit beside a 19xx or 2013 debit (the card claim paid out in the same verifikat, 20261206220000). Read by link_invoice_to_voucher on the bank_debit side (#146); the TypeScript twin is voucherBooksSale (lib/invoices/invoice-settlement-side.ts).';

COMMENT ON FUNCTION public.link_invoice_to_voucher(uuid, uuid, uuid, uuid, text, numeric, text, text, uuid[], text) IS
  'Link a posted verifikat to a customer invoice as its payment. The settlement side comes from invoice_settlement_side(): the debit on 19xx, on the owner''s 2013 (20261031225028) or on the claim on a card acquirer 1686 / 1580 (20261206220000), as invoice_settlement_line() names them, for a kontantmetod company''s invoice with no booking verifikat, the 151x credit otherwise (faktureringsmetoden, and a kontantmetod invoice carried over the year end or otherwise booked). The matched amount is resolved in the INVOICE''S currency: the raw ledger column on a SEK invoice, ABS(amount_in_currency) on a foreign one. A foreign invoice settled by a plain-SEK voucher (within 10% of remaining * exchange_rate) is treated as fully settled; on the 151x side the FX residual is booked as its own verifikat to 7960 (loss) / 3960 (gain), both lines carrying the invoice''s default_dimensions (coerce_dimensions_bag), on the 19xx side nothing is booked; every other unreadable case is refused. On the bank_debit side the verifikat must also book the invoice''s sale or receivable and must not pay a card claim (1686 / 1580) out to 19xx or 2013 in the same verifikat (invoice_voucher_books_sale(), #146, 20261206220000), else LINK_VOUCHER_NO_SALE. p_event_ids (the posting port''s sale.payment_received event) are linked to the kursdifferens verifikat before its number is drawn, when one is posted; p_event_mode strict makes a refused link fail the call, anything else logs it (20261018210300). On both sides the voucher''s settlement side is reduced by invoice_payments rows that already point at it for other invoices: one verifikat may settle several invoices, never for more than it holds. p_amount states this invoice''s share (invoice currency, bounded by the invoice''s remainder and by what the voucher has left; not on the SEK-booked fallback); without it what the voucher has left must fit inside the remainder (20261026007000). A SEK invoice whose issue verifikat booked the öresavrundning (151x at the rounded amount, the öre on 3740) is settled in full by a voucher that has exactly what 151x carries for it left (document_carried_sek): with no share, or with a share of the whole remainder or of what 151x carries; the payment row pays the whole remainder (20261126170500).';
