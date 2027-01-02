/**
 * Approval-authority limit: what an API key may commit WITHOUT a human.
 *
 * This is not a write limit. Over the ceiling the operation stays staged and a
 * person approves it in /pending, so nothing is destroyed, no voucher number is
 * burned, and no löpnummer gap appears (BFL 5 kap. 7 §).
 *
 * ## What this control is, and is not
 *
 * It is a blast-radius cap on an agent that is looping, mis-prompted or
 * prompt-injected. It is NOT a security boundary: a per-entry ceiling is
 * defeated by splitting one large entry into several small ones, and an LLM
 * will discover that on its own, because "reduce the amount and retry" is the
 * obvious repair for "amount too large".
 *
 * That bypass is itself a compliance violation, since one affärshändelse is one
 * verifikat (BFL 5 kap. 6 §), which is why the UNATTENDED_COMMIT_LIMIT_EXCEEDED
 * remediation tells the agent not to split BEFORE it tells it anything else.
 * A rolling-window cumulative limit is the primitive that actually bounds
 * exposure; it is deliberately a separate change.
 */
import { isLedgerCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { roundOre } from '@/lib/money'

/**
 * Every operation type that posts money, with the preview_data field carrying
 * the amount it will post.
 *
 * An explicit allowlist, and every entry is verified against production rather
 * than guessed. Over the last 120 days each field below is present and numeric
 * on 100% of that type's staged rows:
 *
 *   create_voucher                    total_debit         1389 rows
 *   categorize_transaction            amount              2003 rows
 *   create_supplier_invoice_from_inbox total               228 rows
 *   link_transaction_journal_entry    transaction_amount  1369 rows
 *   bulk_book_transactions            tx_sum               273 rows (bulkBookPrice)
 *   link_supplier_invoice_voucher     payment_amount        55 rows
 *   match_batch_allocate              total_allocated       24 rows (a floor: batchAllocationPrice)
 *   mark_invoice_paid                 total                  3 rows
 *
 * A field stated in the currency of the invoice or the bank row is that
 * type's price in kronor only: in another currency FOREIGN_PRICES decides.
 *
 * The staged preview already carries the amount the operation intends to post,
 * because that is the number a human is shown when approving it. An earlier
 * draft of this file assumed the batch and settlement paths computed their
 * totals only inside SQL at dispatch and therefore left them unpriced; that was
 * wrong, and it left the four largest settlement paths able to post any amount
 * on a key with a ceiling.
 *
 * Types deliberately absent, and why:
 *   - reconciliation_match carries pair_count, a COUNT, not an amount. Pricing
 *     it off that number would compare pairs against kronor. It stays unpriced.
 *   - link_document_to_voucher and attach_document_to_transaction move no
 *     money; they attach räkenskapsinformation to something already booked.
 *   - create_customer, create_transaction and the rest of the registry post
 *     nothing to the ledger.
 *
 * Anything not listed is unpriceable and FAILS OPEN. That is the safe direction
 * for a control that can only ever narrow what a key does: a wrong guess at an
 * amount blocks a legitimate commit, and the failure mode of guessing high is
 * an agent that cannot work at all.
 */
const PRICEABLE_OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  create_voucher: ['total_debit'],
  // New 2026-12-11, no production rows yet: validateBalance's own number.
  post_draft_entry: ['total_debit'],
  categorize_transaction: ['amount'],
  create_supplier_invoice_from_inbox: ['total'],
  link_transaction_journal_entry: ['transaction_amount'],
  // bulk_book_transactions: PRICED_BY_PREVIEW below.
  // link_supplier_invoice_voucher: PRICED_BY_PREVIEW below.
  // match_batch_allocate: PRICED_BY_PREVIEW below.
  mark_invoice_paid: ['total'],
  create_self_billed_invoice: ['total_sek'],
  // Operation registry, wave 2. Dotted paths read a nested preview field.
  book_invoice: ['journal_entry.total_debit'],
  // bulk_book_invoices: PRICED_BY_PREVIEW below.
  // bulk_send_invoices: PRICED_BY_PREVIEW below.
  book_supplier_invoice: ['journal_entry.total_debit'],
  // mark_supplier_invoice_paid: PRICED_BY_PREVIEW below.
  set_off_supplier_credit: ['journal_entry.total_debit'],
  create_supplier_payment_batch: ['total_amount'],
  create_expense_claim: ['amount_sek'],
  record_expense_payout: ['total_sek'],
  match_expense_payout: ['total_sek'],
  link_expense_payout: ['total_sek'],
  // Operation registry, wave 3.
  redate_entry: ['total_debit'],
  correct_entry_lines_inline: ['changed_amount_sek'],
  book_vat_settlement: ['journal_entry.total_debit'],
  // Operation registry, wave 4.
  send_invoice_peppol: ['invoice.total'],
  set_opening_balances_manual: ['journal_entry.total_debit'],
  correct_opening_balances: ['journal_entry.total_debit'],
  // The IB split per project (#3313) is the same inline rättelse as
  // correct_entry_lines_inline, priced on the same basis (both sides counted).
  split_opening_balances_per_project: ['changed_amount_sek'],
  book_pos_sales_day: ['journal_entry.total_debit'],
  book_webshop_order: ['journal_entry.total_debit'],
  // Attest posts nothing, but it releases the invoice for payment, which is
  // what create_supplier_payment_batch is priced for. The staging tool
  // (gnubok_approve_supplier_invoice) writes total_sek, the invoice's total
  // in SEK; ops staged before it carried only total, read on an invoice in
  // SEK so they are not left unpriced.
  approve_supplier_invoice: ['total_sek', 'total'],
  book_webshop_day: ['journal_entry.total_debit'],
  book_spend_item: ['journal_entry.total_debit'],
  book_spend_items: ['total_debit'],
}

/**
 * Operation types priced by a function of the whole preview, where no single
 * field carries the amount that posts.
 */
const PRICED_BY_PREVIEW: Readonly<Record<string, (record: Record<string, unknown>) => number | null>> = {
  match_batch_allocate: batchAllocationPrice,
  bulk_send_invoices: bulkSendPrice,
  bulk_book_invoices: bulkBookInvoicesPrice,
  match_ready_supplier_payments: readySupplierPaymentsPrice,
  bulk_book_transactions: bulkBookPrice,
  mark_supplier_invoice_paid: supplierInvoicePaidPrice,
  link_supplier_invoice_voucher: supplierVoucherLinkPrice,
}

/**
 * The types above whose amount is in the currency of the invoice or the bank
 * row (`currency` names the preview field that says which), with what their
 * preview states in kronor when that is another currency: the verifikat it
 * posts, the SEK total, or the total at Riksbanken's rate. A preview without
 * one is over any ceiling, so a person approves it: 9 000 EUR is not 9 000 kr.
 * A preview without a currency is read as kronor. (A Peppol invoice is always
 * in kronor.)
 */
const FOREIGN_PRICES: Readonly<
  Record<string, { currency: string; sek: (record: Record<string, unknown>) => number | null }>
> = {
  mark_invoice_paid: { currency: 'currency', sek: (record) => readAmount(record, 'journal_entry_preview.total_debit') },
  categorize_transaction: { currency: 'currency', sek: (record) => linesDebitSide(record.lines) },
  create_supplier_invoice_from_inbox: { currency: 'currency', sek: totalAtFetchedRate },
  approve_supplier_invoice: { currency: 'currency', sek: (record) => readAmount(record, 'total_sek') },
  // A link posts nothing: no kronor on the card, as on a bulk link (bulkBookPrice).
  link_transaction_journal_entry: { currency: 'transaction_currency', sek: () => null },
}

/**
 * A preview's total at the rate it was staged with, or null without a rate
 * from Riksbanken: one the caller supplied (source 'supplied' from the MCP
 * tool, no observation date from v1) would let the key set its own price.
 */
function totalAtFetchedRate(record: Record<string, unknown>): number | null {
  if (record.exchange_rate_source !== 'riksbanken' && typeof record.exchange_rate_date !== 'string') return null
  const total = readAmount(record, 'total')
  const rate = readAmount(record, 'exchange_rate')
  return total === null || !rate ? null : sekOfForeign(total, rate)
}

/**
 * The price of an amount that cannot be stated in SEK, for a type that must
 * be priced: over any ceiling (fail closed). Unlike null, which leaves an
 * unpriceable type unchecked.
 */
const UNKNOWN_PRICE = Number.POSITIVE_INFINITY

/**
 * bulk_send_invoices (gnubok_bulk_send_invoices): the drafts' total in SEK,
 * total_sek, which the staging writes for every batch and leaves null when a
 * draft's amount in kronor is unknown (a foreign draft without a rate,
 * lib/invoices/bulk-send-price.ts). A batch that emails customers and issues
 * invoices is never sent by a key on a guess: an unknown or missing total is
 * over any ceiling, so a person approves it. At dispatch the batch is priced
 * again on the drafts as they are then (commit.ts, bulkSendPriceAtDispatch).
 */
function bulkSendPrice(record: Record<string, unknown>): number {
  return readAmount(record, 'total_sek') ?? UNKNOWN_PRICE
}

/**
 * bulk_book_invoices (gnubok_bulk_book_invoices): what the batch posts,
 * total_debit, which the dry run writes for every batch. At dispatch it is
 * priced again on what it would post then (commit.ts, bulkBookPriceAtDispatch),
 * null when the batch cannot be read: over any ceiling, as for a batch send.
 */
function bulkBookInvoicesPrice(record: Record<string, unknown>): number {
  return readAmount(record, 'total_debit') ?? UNKNOWN_PRICE
}

/**
 * mark_supplier_invoice_paid (gnubok_mark_supplier_invoice_as_paid): the
 * payment verifikat it posts. One without a readable total is over any
 * ceiling, so a person approves it. The registration verifikat of an invoice
 * that is not booked yet is counted by bookedFirstPrice.
 */
function supplierInvoicePaidPrice(record: Record<string, unknown>): number {
  return readAmount(record, 'journal_entry.total_debit') ?? UNKNOWN_PRICE
}

/**
 * link_supplier_invoice_voucher (gnubok_link_supplier_invoice_to_voucher): the
 * part of the invoice the link settles, payment_amount, in the invoice's
 * currency. In another currency it has no price in kronor here, so it is over
 * any ceiling, as a bulk link of such rows is (bulkBookPrice). A preview
 * without a currency is read as kronor.
 */
function supplierVoucherLinkPrice(record: Record<string, unknown>): number | null {
  if (typeof record.invoice_currency === 'string' && !isLedgerCurrency(record.invoice_currency)) return UNKNOWN_PRICE
  return readAmount(record, 'payment_amount')
}

/**
 * A credit of an invoice that is not booked yet books the invoice first, on
 * its own date: original_journal_entry on a supplier credit. A customer credit
 * names no verifikat, only the invoice's total. In kronor that is what the
 * verifikat debits, less a rabatt row booked on the debit side of its own.
 */
function originalBookedFirstPrice(record: Record<string, unknown>): number {
  if ('original_journal_entry' in record) return readAmount(record, 'original_journal_entry.total_debit') ?? UNKNOWN_PRICE
  if (typeof record.currency !== 'string' || !isLedgerCurrency(record.currency)) return UNKNOWN_PRICE
  return readAmount(record, 'total') ?? UNKNOWN_PRICE
}

/**
 * The verifikat an approval books before its own: under "Registrera men
 * bokför inte" (defer_invoice_booking) an invoice that is not booked yet gets
 * its registration or its sale first, for the whole invoice also when the
 * payment is a small part of it. The previews name them the same way whatever
 * the type: registration_entry or sale_entry for one invoice,
 * registration_entries or sale_entries (a journal_entry each) for a batch,
 * whose sum is counted, as a bulk Bokför of the same invoices is. A credit
 * names it books_original_first (originalBookedFirstPrice).
 *
 * Null when the approval books none. One that is announced without a readable
 * total is over any ceiling, so a person approves it.
 */
function bookedFirstPrice(record: Record<string, unknown>): number | null {
  const amounts: number[] = []
  for (const [flag, single, batch] of [
    ['books_registration_first', 'registration_entry', 'registration_entries'],
    ['books_sale_first', 'sale_entry', 'sale_entries'],
  ] as const) {
    if (record[flag] !== true && record[single] == null && record[batch] == null) continue
    const entries = record[batch]
    if (Array.isArray(entries) && entries.length > 0) {
      for (const entry of entries) {
        amounts.push(readAmount({ entry }, 'entry.journal_entry.total_debit') ?? UNKNOWN_PRICE)
      }
    } else {
      amounts.push(readAmount(record, `${single}.total_debit`) ?? UNKNOWN_PRICE)
    }
  }
  if (record.books_original_first === true) amounts.push(originalBookedFirstPrice(record))
  if (amounts.length === 0) return null
  return amounts.includes(UNKNOWN_PRICE) ? UNKNOWN_PRICE : roundOre(amounts.reduce((sum, amount) => sum + amount, 0))
}

/**
 * bulk_book_transactions (gnubok_bulk_book_transactions): the rows' signed
 * sum, tx_sum, in the preview's currency. Rows in another currency (only
 * ever a link to a posted verifikat) have no price in kronor here, so they
 * are over any ceiling and a person approves them. A preview staged before
 * it carried a currency was kronor.
 */
function bulkBookPrice(record: Record<string, unknown>): number | null {
  if (typeof record.currency === 'string' && !isLedgerCurrency(record.currency)) return UNKNOWN_PRICE
  return readAmount(record, 'tx_sum')
}

/**
 * match_ready_supplier_payments (gnubok_match_ready_supplier_payments): the
 * bank rows it books, each counted with the row's amount. Their sum
 * when every one is in SEK; a pair in another currency, or one without an
 * amount, has no price in kronor here and puts the whole proposal over any
 * ceiling (a person approves it). A pair whose invoice is registered in the
 * same approval (registration_total_sek) counts with the larger of its two
 * verifikat, as priceOperation counts one invoice; null, a registration that
 * could not be worked out, is over any ceiling too.
 */
function readySupplierPaymentsPrice(record: Record<string, unknown>): number | null {
  const payments = Array.isArray(record.payments) ? record.payments : []
  const booked = payments.filter(
    (row): row is Record<string, unknown> => row !== null && typeof row === 'object' && (row as Record<string, unknown>).outcome === 'match',
  )
  if (booked.length === 0) return null
  let total = 0
  for (const row of booked) {
    const amount = readAmount(row, 'amount')
    if (typeof row.currency !== 'string' || !isLedgerCurrency(row.currency) || amount === null) return UNKNOWN_PRICE
    const registration = 'registration_total_sek' in row ? readAmount(row, 'registration_total_sek') : 0
    if (registration === null) return UNKNOWN_PRICE
    total = roundOre(total + Math.max(amount, registration))
  }
  return total
}

/**
 * match_batch_allocate posts one samlingsverifikation, and its staged preview
 * carries the lines approval posts (expected_lines). The price is that
 * verifikat's debit side, as the engine prices any verifikat
 * (lib/bookkeeping/unattended-ceiling.ts): the invoices, a fee row, a supplier
 * debt row (244x, no invoice), a kursdifferens on a foreign invoice,
 * öresavrundning and a kontantmetoden invoice's moms all count.
 *
 * The two sums the lines are built from are the floor, and the whole price of
 * a row staged without lines: on a supplier payment the bank amount
 * (allocations + fees + supplier debts = |transaction_amount|), on a customer
 * payment the larger of the invoices and the deposit (allocations - fees +
 * customer receivables = |transaction_amount|).
 * total_allocated alone left a supplier payment's fee and debt rows out.
 */
function batchAllocationPrice(record: Record<string, unknown>): number | null {
  const amounts = [
    linesDebitSide(record.expected_lines),
    readAmount(record, 'total_allocated'),
    readAmount(record, 'transaction_amount'),
  ].filter((amount): amount is number => amount !== null)
  return amounts.length > 0 ? Math.max(...amounts) : null
}

/**
 * The debit side of a preview's lines ({ debit, credit } or { debit_amount,
 * credit_amount } each) as the verifikat stores them, or null when no line
 * carries a readable debit.
 */
function linesDebitSide(lines: unknown): number | null {
  if (!Array.isArray(lines)) return null
  const { totalDebit } = lineBalance(
    lines
      .filter((line): line is Record<string, unknown> => line !== null && typeof line === 'object')
      .map((line) => line.debit ?? line.debit_amount)
      .map((debit) => ({ debit_amount: typeof debit === 'number' || typeof debit === 'string' ? debit : 0 })),
  )
  return Number.isFinite(totalDebit) && totalDebit > 0 ? totalDebit : null
}

/**
 * The magnitude of one preview field, or null when it is missing or not a
 * number. A dotted path reads a nested field.
 */
function readAmount(record: Record<string, unknown>, field: string): number | null {
  let raw: unknown = record
  for (const key of field.split('.')) {
    raw = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined
  }
  if (raw === null || raw === undefined) return null
  // jsonb numerics can arrive as strings; parse rather than trusting
  // comparison coercion.
  const parsed = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(parsed) ? Math.abs(parsed) : null
}

/**
 * The SEK amount this operation would post, or null when it cannot be priced
 * before dispatch.
 *
 * Null always means "do not enforce". Every parse failure, missing field and
 * unknown operation type lands here on purpose. The one exception is a type
 * whose price function fails closed (bulk_send_invoices, say): its unknown amount
 * is Infinity, over any ceiling.
 *
 * A verifikat the approval books first (bookedFirstPrice) counts for every
 * type, one without a price of its own included: its amount is on the card.
 */
export function priceOperation(
  operationType: string,
  previewData: unknown,
): number | null {
  if (previewData === null || typeof previewData !== 'object') return null
  const record = previewData as Record<string, unknown>

  // The larger of the two, as the engine would hold each verifikat to the
  // ceiling: the payment settles what the first one booked, not more money.
  const own = ownPrice(operationType, record)
  const bookedFirst = bookedFirstPrice(record)
  if (bookedFirst === null) return own
  return Math.max(own ?? 0, bookedFirst)
}

/** The price of what the operation itself posts or settles, without what is booked first. */
function ownPrice(operationType: string, record: Record<string, unknown>): number | null {
  const priceByPreview = PRICED_BY_PREVIEW[operationType]
  if (priceByPreview) return priceByPreview(record)
  const foreign = FOREIGN_PRICES[operationType]
  const currency = foreign && record[foreign.currency]
  if (typeof currency === 'string' && !isLedgerCurrency(currency)) return foreign.sek(record) ?? UNKNOWN_PRICE
  for (const field of PRICEABLE_OPERATIONS[operationType] ?? []) {
    const amount = readAmount(record, field)
    if (amount !== null) return amount
  }
  return null
}

/**
 * The ceiling that binds this actor: its positive limit when it is a key
 * credential (api_key; mcp_oauth: an OAuth access token is itself a minted
 * key; service_account: a service account's key), else null.
 *
 * Null means "do not enforce", so the control can only ever narrow what an
 * API key does unattended and can never touch a human, a cron or an in-app
 * approval. Every check of the ceiling starts here: the operation price below
 * and the engine's check of each verifikat (lib/bookkeeping/unattended-ceiling.ts).
 */
export function unattendedCeiling(
  actorType: string | undefined,
  limit: number | null | undefined,
): number | null {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return null
  const isKeyCredential = actorType === 'api_key' || actorType === 'mcp_oauth' || actorType === 'service_account'
  return isKeyCredential ? limit : null
}

/**
 * True when this commit needs a human first.
 *
 * Written NULL-first in every clause. Absence of a limit, absence of a price,
 * and any actor that is not a key credential (unattendedCeiling) all return
 * false. An amount a fail-closed type cannot state in SEK is over the
 * ceiling, answered with attempted null: no number to show.
 */
export function exceedsUnattendedLimit(params: {
  actorType: string | undefined
  limit: number | null | undefined
  operationType: string
  previewData: unknown
}): { exceeded: boolean; attempted: number | null; limit: number | null } {
  const limit =
    typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
      ? params.limit
      : null

  const ceiling = unattendedCeiling(params.actorType, limit)
  if (ceiling === null) {
    return { exceeded: false, attempted: null, limit }
  }

  const attempted = priceOperation(params.operationType, params.previewData)
  if (attempted === null) return { exceeded: false, attempted: null, limit: ceiling }

  return { exceeded: attempted > ceiling, attempted: Number.isFinite(attempted) ? attempted : null, limit: ceiling }
}
