import type { Skill } from '../types'

const body = `# Bank Reconciliation: Accounted

Reconcile the company's bank statements against the bookkeeping ledger so that the cash position in the books matches the bank. Run at month-end and before VAT close.

## When to use

- "Stäm av banken"
- "Reconcile the bank account"
- "Why doesn't my 1930 balance match the bank?"
- Mid-month spot-check before tax filings

## Choosing the right matching/linking tool

Accounted has several reconciliation tools because the *right* one depends on what
you already have in hand. Decide along two axes (**what you're connecting** and
**whether a verifikat already exists**) then pick:

| You have… | …and the entry is | Use |
|---|---|---|
| One bank tx + one customer invoice | not yet booked | \`gnubok_match_transaction_to_invoice\` |
| One bank receipt in SEK covering many invoices (customer **or** supplier) | not yet booked | \`gnubok_match_batch_allocate\` (samlingsbetalning, BFL 5 kap 6§) |
| A whole period of unmatched income to clear | not yet booked | \`gnubok_auto_match_period\` (run \`dry_run=true\` first) |
| One bank tx whose affärshändelse you already posted manually | already booked | \`gnubok_link_transaction_to_journal_entry\` |
| A customer invoice you know is paid, payment already in a verifikat | already booked | \`gnubok_find_voucher_candidates_for_invoice\` → \`gnubok_link_invoice_to_voucher\` |
| A supplier invoice paid, payment already in a verifikat | already booked | \`gnubok_find_voucher_candidates_for_supplier_invoice\` → \`gnubok_link_supplier_invoice_to_voucher\` |
| One supplier payment that covered several debts, booked as ONE verifikat | already booked | \`gnubok_link_supplier_invoice_to_voucher\` once per invoice, with \`amount\` = that invoice's share (the candidate's \`link_amount\`). The rest stays on the verifikat; a debt with no invoice here (e.g. part of an SIE opening balance on 2440) is left unlinked. Never storno a correct verifikat to split it |
| A receipt/document to file against a tx (no new bokföring) | n/a | \`gnubok_attach_document_to_transaction\` |
| Income you're sure is paid but with no bank line to point at | not yet booked | \`gnubok_mark_invoice_as_paid\` |

Rule of thumb: **match_\*** creates the payment bokföring; **link_\*** attaches to
bokföring that already exists (no new verifikat). Every one of these stages a
pending operation: the user approves before anything posts. A bank row in a
foreign currency is matched to one invoice at a time: the batch refuses it
(\`BATCH_FOREIGN_CURRENCY\`).

### Kontantmetoden vs faktureringsmetoden

The settlement posting differs by the company's \`accounting_method\` (read it from
\`gnubok_get_agent_briefing\`: \`accrual\` = faktureringsmetoden, \`cash\` =
kontantmetoden; null defaults to accrual):

- **Faktureringsmetoden (accrual):** revenue was booked at invoice time against
  kundfordran **1510**. Payment **credits 1510** and debits the bank (19xx). The
  link/match tools settle 1510.
- **Kontantmetoden (cash):** no receivable was raised at invoice time. Payment
  **debits 19xx** and books the revenue + moms now. Exception: an invoice still
  open at a year end is carried over it (årsomföring) and linked to that
  verifikat; its payment credits 1510 (or debits 2440) with no moms, exactly
  like faktureringsmetoden. A 1510 clearing in the preview of such an invoice is
  correct, revenue and moms would declare the moms twice.

You usually don't pass the method explicitly: the tools resolve it from company
settings, but knowing it lets you sanity-check the staged preview's accounts
before approving (1510 movement under accrual; revenue/moms under cash).

## Workflow

### Step 1: Pull the reconciliation status

\`gnubok_get_reconciliation_status\` returns the current state per bank account:
matched count, unmatched count, latest bank balance, and ledger balance for the
asset account (typically 1930). If \`unmatched_count = 0\` and the balances agree,
the account is reconciled: skip to Step 5.

### Step 2: Categorize the uncategorized side

Unmatched usually means *bank rows without journal entries* (incoming PSD2
transactions) AND *journal rows without bank lines* (manually-posted entries
the agent might already have created via \`gnubok_create_voucher\`).

For the bank-side gap:

1. \`gnubok_list_uncategorized_transactions(limit=20)\`. Page through if needed.
2. For each, decide: is this an income payment for a known invoice, or an expense?
3. **Income** that matches an open invoice: \`gnubok_match_transaction_to_invoice\`: keeps AR clean.
4. **Income** without a matching invoice (refund, deposit, owner contribution): \`gnubok_categorize_transaction\` with the appropriate category.
5. **Expense**: \`gnubok_suggest_categories\` first (uses counterparty templates + history): accept the top suggestion if confidence is high. Otherwise pick from the category list manually.
6. **Owner draw / private withdrawal** (EF only): category \`private\` posts to 2013.

Each call stages a pending operation: the user approves in the web app.

### Step 3: Resolve duplicates / dead entries

If the bank shows a transaction that was already booked (e.g. manually entered via \`gnubok_create_voucher\`):

- \`gnubok_match_transaction_to_invoice\` won't help here.
- The cleanest path: reverse the manual entry via \`gnubok_reverse_journal_entry\` (storno) and then categorize the bank transaction normally so the trail is "bank → ledger" rather than "ledger → bank → orphan".

If the ledger shows a phantom entry with no bank counterpart (a payment that
was never actually sent), it must be reversed: \`gnubok_reverse_journal_entry\`.

### Step 4: Re-check status

\`gnubok_get_reconciliation_status\` should now report \`unmatched_count = 0\`
and matching balances. If the balances still disagree:

- A historical opening balance might be wrong. Compare \`gnubok_get_trial_balance\` for the period start against the bank's opening statement.
- An entry might sit in a closed period that wasn't fully reconciled before locking. Check \`gnubok_list_fiscal_periods\` and walk backwards.
- A bank account in a foreign currency (EUR, USD) is compared in its own currency, so no exchange rate explains a difference on it. \`not_reconcilable_reason: "gl_lines_missing_currency_amount"\` means a verifikat line on the account carries no amount in that currency and no bank row of the account books its verifikat. \`gnubok_query_journal\` on the account lists its lines with their \`currency\`: a line that is not in the account's currency is such a line. An own transfer booked from the SEK row (account_override on the currency account) books its line there in kronor: link the currency account's own row to that verifikat (\`gnubok_reconcile_match\`) and the line counts as that row's amount. Never ignore that row instead: an ignored row leaves the bank side. Show any other such line to the user. \`gnubok_run_currency_revaluation\` changes nothing here: it values the account's kronor on balansdagen and moves nothing in its currency.

### Step 5: Document the reconciliation

For each fiscal period, Accounted stores the reconciliation state automatically.
For a printed audit trail (BFL 8 kap), generate the supplier ledger and AR
ledger after reconciliation:

- \`gnubok_get_ar_ledger\` (via \`gnubok_call_tool\`): open customer balances should match unpaid invoices
- \`gnubok_get_supplier_ledger\` (via \`gnubok_call_tool\`): open supplier balances should match unpaid leverantörsfakturor

## Critical rules

- **Never delete a bank transaction**, even if it looks wrong. The PSD2 feed is the source of truth. If the bank made a mistake, the bank reverses it via a new transaction.
- **Never edit a posted entry to "make it match"**: use \`gnubok_correct_entry\` or \`gnubok_reverse_journal_entry\`. BFL 5 kap 5 § forbids in-place edits.
- **Reconcile BEFORE locking the period.** After the lock a correction is dated in the first open period, so a difference in the locked period stays in its figures.
- **A foreign-currency bank account is reconciled in its own currency.** A difference on it is real, never an exchange-rate effect that a revaluation clears: work it like any other. \`gnubok_run_currency_revaluation\` values open customer and supplier invoices in foreign currency (1510/2440 against 3960/7960) at the closing rate, and the kronor of every foreign-currency bank account that is avstämd through that date (19xx against 8331/8336). It moves nothing in the account's currency, so it never clears a difference against the bank, and an account that is not avstämd is left at its kronor: reconcile it first. It does not revalue a loan in foreign currency.

## Common errors

- *"Balances disagree by exactly N"*: usually a single rounding entry at year-end (öresavrundning, BAS 3740) wasn't booked. Verify with \`gnubok_get_general_ledger\` filtered to the rounding account.
- *"Unmatched count is 0 but balances disagree"*: opening balance issue. Check the previous period's UB matches this period's IB via \`gnubok_get_trial_balance(period=prev)\` vs \`gnubok_get_trial_balance(period=current, opening=true)\`.
- *"Same transaction shows twice"*: either two PSD2 feeds (manual + Enable Banking) imported the same row, or the user manually created a voucher AND the bank imported the row. Reverse the duplicate via \`gnubok_reverse_journal_entry\`.

## Tools

- \`gnubok_get_reconciliation_status\` (single source of truth: call first and last)
- \`gnubok_list_uncategorized_transactions\`
- \`gnubok_suggest_categories\`
- \`gnubok_categorize_transaction\`
- \`gnubok_match_transaction_to_invoice\`, \`gnubok_match_batch_allocate\` (one receipt → many invoices; its staged preview carries \`expected_lines\`, the verifikat rows approval posts: show them before approving)
- \`gnubok_auto_match_period\` (bulk matcher with confidence thresholds: use for big backlogs)
- \`gnubok_link_transaction_to_journal_entry\`, \`gnubok_link_invoice_to_voucher\`, \`gnubok_link_supplier_invoice_to_voucher\` (attach to an existing verifikat: no new bokföring)
- \`gnubok_find_voucher_candidates_for_invoice\`, \`gnubok_find_voucher_candidates_for_supplier_invoice\` (read-only: run before the link_\* tools)
- \`gnubok_attach_document_to_transaction\` (file a receipt against a tx)
- \`gnubok_reverse_journal_entry\` (storno)
- \`gnubok_run_currency_revaluation\` (open invoices in foreign currency, and the kronor of an avstämt currency account; moves nothing in its currency)

A staged write your client does not list in tools/list (gnubok_search_tools shows callable_via \"stage_tool\") is staged through \`gnubok_stage_tool({ tool, arguments })\` and approved as usual; an unlisted read goes through \`gnubok_call_tool\`.
- \`gnubok_get_trial_balance\`, \`gnubok_get_ar_ledger\`, \`gnubok_get_supplier_ledger\` (verification; the two ledgers via \`gnubok_call_tool\`)
`

export const bankReconciliationSkill: Skill = {
  slug: 'bank-reconciliation',
  name: 'Bank Reconciliation',
  summary: 'Stämma av banken: pick the right match/link tool, categorize PSD2 rows, handle kontant- vs faktureringsmetoden, resolve duplicates, verify with ledger reports.',
  tags: ['monthly', 'reconciliation', 'bank', 'verification', 'matching'],
  body,
  tier: 'workflow',
  applicability: { entity_type: 'both' },
}
