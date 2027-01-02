/**
 * Bank transaction actions served through the machine doors (see ./types.ts):
 * delete an unbooked row typed in by hand, edit the working title or move a
 * row to another cash account, fill in a missing SEK rate, link a row to an
 * already-posted verifikat, allocate one payment across N invoices, and
 * book many rows as one samlingsverifikat.
 *
 * The link, the allocation and the bulk booking are also the MCP tools
 * gnubok_link_transaction_to_journal_entry, gnubok_match_batch_allocate and
 * gnubok_bulk_book_transactions, which stage the same input and whose
 * approval runs the same run(). The rules live in the services the
 * dashboard routes call:
 * lib/transactions/manage.ts, lib/transactions/link-journal-entry.ts,
 * lib/transactions/match-batch.ts, lib/transactions/bulk-book.ts.
 */
import { formatAmount } from '@/lib/utils'
import { z } from 'zod'
import {
  BulkBookSchema,
  LinkTransactionJournalEntrySchema,
  MatchBatchSchema,
  MoveTransactionCashAccountSchema,
  UpdateTransactionTitleSchema,
} from '@/lib/api/schemas'
import { deleteTransaction, refreshTransactionExchangeRate, updateTransaction } from '@/lib/transactions/manage'
import { linkTransactionToJournalEntry } from '@/lib/transactions/link-journal-entry'
import { matchTransactionBatch, type MatchBatchInput } from '@/lib/transactions/match-batch'
import { batchRotRutPayoutDoor } from '@/lib/invoices/batch-rot-rut-payouts'
import { checkBankHeldPayments, withBankHeldPaymentWarnings } from '@/lib/payments/orders/signed-payment'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import { bulkBookTransactions } from '@/lib/transactions/bulk-book'
import { personbilVatBulkBookWarning, personbilVatPreviewWarning } from '@/lib/transactions/personbil-vat-booking'
import { coveredDayReason, type CoveredFeedRows } from '@/lib/bookkeeping/feed-row-coverage'
import { unusableAccountsError } from '@/lib/bookkeeping/unusable-accounts'
import { hasScope, type ApiKeyScope } from '@/lib/auth/api-keys'
import { codedRefusal } from '@/lib/errors/refusal'
import { bankRowAlreadyBookedMessages } from '@/lib/errors/match-si-tx-already-booked'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import {
  describeExplainingSet,
  DUPLICATE_CHECK_FAILED_NOTE,
  type AlreadyExplainedDetails,
} from '@/lib/invoices/already-explained-guard'
import { defineOperation } from './types'
import { skippedBookingDuplicateNote, skippedBulkDuplicateNote } from '@/lib/pending-operations/skipped-duplicate-note'
import { datedAheadNote, previewWarningsNote } from './preview-warnings-note'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const TRANSACTION_ID = z
  .string()
  .uuid()
  .describe('The bank transaction id (transaction_id from GET /transactions).')

// ---------------------------------------------------------------------------
// transactions.delete
// ---------------------------------------------------------------------------

export const transactionsDelete = defineOperation({
  id: 'transactions.delete',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Delete an unbooked transaction that was added by hand (e.g. a duplicate you created).',
    description:
      'Hard-deletes one transaction the company created in Accounted (manual entry or POST /transactions/ingest). Bank-synced and bank-file rows are an external record of money that moved and are never deleted: ignore them (POST /transactions/{id}/ignore). A booked or matched row is räkenskapsinformation and is never deleted either: unlink it or reverse (storno) its verifikat. Idempotent. Dry-runnable.',
    useWhen: 'A manually added or API-ingested row is a mistake or a duplicate and has not been booked.',
    doNotUseFor:
      'Rows from the bank feed or a bank file (POST /transactions/{id}/ignore), booked rows (unlink, or reverse the verifikat), or undoing a whole bank file (POST /imports/bank/{id}/undo).',
    pitfalls: [
      'A booked or matched row returns 409 TRANSACTION_DELETE_BOOKED.',
      'A bank-synced or file-imported row returns 409 TRANSACTION_DELETE_IMPORTED: ignore it instead.',
      'A row with payment match history returns 409 TRANSACTION_DELETE_HAS_AUDIT_TRAIL at commit (the history is append-only); the dry run cannot see it.',
    ],
    example: {
      response: { data: { transaction_id: 'a8f1…', deleted: true }, meta: META },
    },
  },
  input: z.object({ transaction_id: TRANSACTION_ID }),
  output: z.object({ transaction_id: z.string().uuid(), deleted: z.literal(true) }),
  errorCodes: [
    'TX_CATEGORIZE_TX_NOT_FOUND',
    'TRANSACTION_DELETE_BOOKED',
    'TRANSACTION_DELETE_IMPORTED',
    'TRANSACTION_DELETE_HAS_AUDIT_TRAIL',
    'TRANSACTION_DELETE_FAILED',
  ],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/transactions/:id',
    pathParams: { id: 'transaction_id' },
  },
  run: (ctx, { transaction_id }, { dryRun }) => deleteTransaction(ctx, transaction_id, { dryRun }),
})

// ---------------------------------------------------------------------------
// transactions.update
// ---------------------------------------------------------------------------

export const transactionsUpdate = defineOperation({
  id: 'transactions.update',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Edit an unbooked transaction: its working title, or which bank account it belongs to.',
    description:
      'description replaces the working title (the bank\'s original stays in original_description; sending it back restores the "not edited" state). account_number (a BAS 19xx account of one of the company\'s cash accounts, as a string) moves the row to that account, for rows that landed on the wrong account or on none; a disabled, unconnected target is turned back on. Only rows that are neither booked nor matched. Idempotent. Dry-runnable.',
    useWhen:
      'A bank label is cryptic and the user wants a readable title before booking, or a row sits under the wrong bank account and can never be reconciled there.',
    doNotUseFor:
      'Booked rows (reverse the verifikat and rebook), changing the amount or date (bank data is never edited), or categorizing (POST /transactions/{id}/categorize).',
    pitfalls: [
      'Send at least one of description or account_number.',
      'A booked or matched row returns 409 TRANSACTION_TITLE_LOCKED (title) or TRANSACTION_MOVE_BOOKED (move); a row bulk-booked into a samlingsverifikat also returns TRANSACTION_MOVE_BOOKED for a move.',
      'account_number is a STRING like "1931", never a number; an account that is not one of the company\'s cash accounts returns 404 TRANSACTION_MOVE_UNKNOWN_ACCOUNT, one in another currency 400 TRANSACTION_MOVE_CURRENCY_MISMATCH.',
      'A row never moves between a bank account and a company card (400 TRANSACTION_MOVE_KIND_MISMATCH): a card stores purchases with the opposite sign of its statement; undo the import and import the file to the right account.',
      'A bank-feed row cannot move onto another bank account\'s cash account: 409 TRANSACTION_MOVE_OTHER_BANK_ACCOUNT names the account it was fetched from. To put a whole bank account on another ledger account, change it in the bank settings.',
    ],
    example: {
      request: { description: 'Lunch med kund' },
      response: {
        data: { id: 'a8f1…', description: 'Lunch med kund', title_edited_at: '2026-06-01T10:00:00Z', cash_account_id: '7f3a…' },
        meta: META,
      },
    },
  },
  input: z
    .object({
      transaction_id: TRANSACTION_ID,
      description: UpdateTransactionTitleSchema.shape.description.optional().describe('New working title (1-500 characters).'),
      account_number: MoveTransactionCashAccountSchema.shape.account_number
        .optional()
        .describe('Target cash account by its ledger account: BAS 19xx, e.g. "1931", or a company card\'s account for a row on a card.'),
    })
    .refine((body) => body.description !== undefined || body.account_number !== undefined, {
      message: 'Send description, account_number, or both.',
    }),
  output: z.object({
    id: z.string().uuid(),
    description: z.string().nullable(),
    title_edited_at: z.string().nullable(),
    cash_account_id: z.string().uuid().nullable(),
  }),
  errorCodes: [
    'TX_CATEGORIZE_TX_NOT_FOUND',
    'TRANSACTION_TITLE_LOCKED',
    'TRANSACTION_MOVE_BOOKED',
    'TRANSACTION_MOVE_UNKNOWN_ACCOUNT',
    'TRANSACTION_MOVE_KIND_MISMATCH',
    'TRANSACTION_MOVE_CURRENCY_MISMATCH',
    'TRANSACTION_MOVE_OTHER_BANK_ACCOUNT',
  ],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/transactions/:id',
    pathParams: { id: 'transaction_id' },
  },
  run: (ctx, { transaction_id, description, account_number }, { dryRun }) =>
    updateTransaction(ctx, transaction_id, { description, account_number }, { dryRun }),
})

// ---------------------------------------------------------------------------
// transactions.refresh-exchange-rate
// ---------------------------------------------------------------------------

const RateOut = z.object({
  transaction_id: z.string().uuid(),
  currency: z.string(),
  amount: z.number(),
  amount_sek: z.number().nullable(),
  exchange_rate: z.number().nullable(),
  exchange_rate_date: z.string().nullable(),
  refreshed: z.boolean().describe('False when nothing was needed (SEK, or the rate was already there).'),
})

export const transactionsRefreshExchangeRate = defineOperation({
  id: 'transactions.refresh-exchange-rate',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Fill in the Riksbanken rate and SEK amount of an unbooked foreign-currency transaction.',
    description:
      'For an unbooked non-SEK row with no amount_sek/exchange_rate, fetches the Riksbanken rate for the transaction date and stores amount_sek, exchange_rate and exchange_rate_date. A SEK row, or one that already has both, is answered unchanged with refreshed=false. Idempotent. Dry-runnable (the dry run does not call Riksbanken).',
    useWhen: 'A foreign-currency row shows no SEK amount (the rate lookup failed at ingest) and it is about to be booked.',
    doNotUseFor: 'Booked rows (the verifikat carries the rate; correct it with storno) or overriding a rate that is already set.',
    pitfalls: [
      'A booked row returns 409 TX_EXCHANGE_RATE_BOOKED.',
      'Riksbanken unavailable returns 502 TX_EXCHANGE_RATE_UNAVAILABLE (retryable).',
    ],
    example: {
      response: {
        data: {
          transaction_id: 'a8f1…',
          currency: 'EUR',
          amount: -100,
          amount_sek: -1150.4,
          exchange_rate: 11.504,
          exchange_rate_date: '2026-05-12',
          refreshed: true,
        },
        meta: META,
      },
    },
  },
  input: z.object({ transaction_id: TRANSACTION_ID }),
  output: RateOut,
  errorCodes: ['TX_CATEGORIZE_TX_NOT_FOUND', 'TX_EXCHANGE_RATE_BOOKED', 'TX_EXCHANGE_RATE_UNAVAILABLE'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/transactions/:id/refresh-exchange-rate',
    pathParams: { id: 'transaction_id' },
  },
  run: async (ctx, { transaction_id }, { dryRun }) => {
    const outcome = await refreshTransactionExchangeRate(ctx, transaction_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    const tx = outcome.data.transaction as {
      id: string
      currency: string
      amount: number
      amount_sek: number | null
      exchange_rate: number | null
      exchange_rate_date?: string | null
    }
    return {
      ok: true,
      data: {
        transaction_id: tx.id,
        currency: tx.currency,
        amount: tx.amount,
        amount_sek: tx.amount_sek ?? null,
        exchange_rate: tx.exchange_rate ?? null,
        exchange_rate_date: tx.exchange_rate_date ?? null,
        refreshed: outcome.data.refreshed,
      },
    }
  },
})

// ---------------------------------------------------------------------------
// transactions.link-journal-entry
// ---------------------------------------------------------------------------

const LinkOut = z.object({
  transaction_id: z.string().uuid(),
  journal_entry_id: z.string().uuid(),
  voucher_label: z.string().describe('Verifikat label, e.g. "A-12".'),
  invoice_id: z.string().uuid().nullable(),
  invoice_status: z.enum(['paid', 'partially_paid']).nullable(),
  paid_amount: z.number().nullable(),
  remaining_amount: z.number().nullable(),
  /** The sale verifikat the link booked first (defer_invoice_booking). */
  sale_journal_entry_id: z.string().uuid().optional(),
})

export const transactionsLinkJournalEntry = defineOperation({
  id: 'transactions.link-journal-entry',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Link a bank transaction to a verifikat that already books it (no new bookkeeping).',
    description:
      'Anchors the row to an existing POSTED journal entry: the row counts as booked and leaves the to-book list, and nothing new is posted. With invoice_id the customer invoice is also settled against that same verifikat (an invoice_payments row, status paid or partially_paid), same currency only. A dry run answers the result the link would produce. Idempotent. Dry-runnable.',
    useWhen:
      'The affärshändelse was already booked by hand (a manual verifikat, a payment registered before the bank row arrived) and the bank row must point at it instead of being booked twice.',
    doNotUseFor:
      'Booking the row (POST /transactions/{id}/categorize), matching it to an invoice with a new payment verifikat (POST /transactions/{id}/match-invoice), or one row against several vouchers (reconciliation links).',
    pitfalls: [
      'A row already linked to a posted verifikat returns 409 LINK_TX_TX_ALREADY_LINKED; a pointer left by a storno does not count.',
      'The verifikat must be posted: LINK_TX_JE_NOT_POSTED otherwise.',
      'invoice_id: the invoice must be open (sent, overdue, partially_paid), not a credit note, and in the transaction currency (LINK_TX_INVOICE_CURRENCY_MISMATCH); cross-currency payments go through match-invoice.',
      'invoice_id: a row larger than what the invoice still owes returns 400 MATCH_AMOUNT_EXCEEDS_REMAINING, on a dry run too: nothing is written.',
      'invoice_id: the verifikat must settle the invoice on its own side (LINK_TX_INVOICE_SETTLEMENT_SIDE): a 151x credit for a booked invoice, including a kontantmetod invoice carried over the year end, a 19xx debit for a kontantmetod invoice never booked.',
      'Faktureringsmetoden with defer_invoice_booking (Registrera men bokför inte): when the invoice was sent without its verifikat and the linked verifikat clears 151x, the invoices :book step books the sale first (dated on the invoice date); sale_journal_entry_id names it and the dry run returns it as sale_entry. A verifikat that books the revenue itself (no 151x credit) is refused with LINK_TX_INVOICE_SETTLEMENT_SIDE before any sale is planned. When the book step refuses (PERIOD_LOCKED on the invoice date, INVOICE_BOOK_NO_FISCAL_PERIOD, INVOICE_BOOK_INVALID_STATUS for a partially paid invoice), the link is refused with that code, details.sale_first is true, and nothing is written.',
    ],
    example: {
      request: { journal_entry_id: '4d2a…' },
      response: {
        data: {
          transaction_id: 'a8f1…',
          journal_entry_id: '4d2a…',
          voucher_label: 'A-12',
          invoice_id: null,
          invoice_status: null,
          paid_amount: null,
          remaining_amount: null,
        },
        meta: META,
      },
    },
  },
  input: LinkTransactionJournalEntrySchema.extend({ transaction_id: TRANSACTION_ID }),
  output: LinkOut,
  errorCodes: [
    'TX_CATEGORIZE_TX_NOT_FOUND',
    'LINK_TX_TX_ALREADY_LINKED',
    'LINK_TX_JE_NOT_FOUND',
    'LINK_TX_JE_NOT_POSTED',
    'LINK_TX_JE_NOT_BANK_MOVEMENT',
    'LINK_TX_INVOICE_NOT_FOUND',
    'LINK_TX_INVOICE_NOT_OPEN',
    'LINK_TX_INVOICE_CREDIT_NOTE',
    'LINK_TX_INVOICE_CURRENCY_MISMATCH',
    'LINK_TX_INVOICE_SETTLEMENT_SIDE',
    'LINK_TX_INVOICE_RACE',
    'MATCH_INVOICE_RECORD_PAYMENT_FAILED',
    'BANK_BOOKING_CURRENCY_MISMATCH',
    'PERIOD_LOCKED',
    'INVOICE_BOOK_NO_FISCAL_PERIOD',
    'INVOICE_BOOK_INVALID_STATUS',
    'INVOICE_BOOK_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/transactions/:id/link-journal-entry',
    pathParams: { id: 'transaction_id' },
  },
  mcp: {
    name: 'gnubok_link_transaction_to_journal_entry',
    title: 'Link Transaction to Verifikat',
    // Search-only: the account-keyed gnubok_reconcile_match covers the same
    // link (one pair) for bank AND skattekonto and is the listed tool.
    visibility: 'search',
    keywords: ['koppla transaktion', 'verifikat'],
    description:
      'Stage linking 1 bank tx to an already-posted verifikat (no new bokföring), for an affärshändelse the user booked by hand. Pass invoice_id to also settle a kundfaktura in the same currency.',
    stage: {
      pendingType: 'link_transaction_journal_entry',
      title: (input, preview) => {
        const tx = (preview?.transaction_description as string | null) || String(input.transaction_id).slice(0, 8)
        const voucher = String(preview?.voucher_label ?? '')
        if (!input.invoice_id) return stagedTitle('link_transaction_journal_entry')`Koppla ${tx} → verifikat ${voucher}`
        return stagedTitle('link_transaction_journal_entry_invoice')`Koppla ${tx} → verifikat ${voucher} + faktura ${(preview?.invoice_number as string | null) ?? String(input.invoice_id).slice(0, 8)}`
      },
      // Staged before the operation existed with invoice_id: null when none.
      upgradeParams: (params) => {
        if (params.invoice_id !== null) return params
        const { invoice_id: _none, ...rest } = params
        return rest
      },
      // The approval card's rows; the verifikat's own text stays out (it can
      // carry counterparty free text, and the label identifies it).
      preview: (_input, p) => ({
        transaction_description: p.transaction_description,
        transaction_amount: p.transaction_amount,
        transaction_currency: p.transaction_currency,
        transaction_date: p.transaction_date,
        voucher_label: p.voucher_label,
        voucher_date: p.voucher_date,
        invoice_id: p.invoice_id,
        invoice_number: p.invoice_number,
        invoice_remaining_after: p.remaining_amount,
        will_be_fully_paid: p.invoice_status == null ? null : p.invoice_status === 'paid',
        // The sale verifikat approval books first (defer_invoice_booking).
        ...(p.sale_entry ? { books_sale_first: true, sale_entry: p.sale_entry } : {}),
      }),
      extras: (input, p) => {
        const txDate = String(p.transaction_date ?? '')
        const jeDate = String(p.voucher_date ?? '')
        return {
          next: input.invoice_id
            ? {
                description: p.sale_entry
                  ? 'After approval the invoice\'s sale verifikat is booked first (preview.sale_entry, the Bokför step), then the tx attaches to the existing verifikat and the invoice flips to paid/partially_paid. Verify with gnubok_get_ar_ledger.'
                  : 'After approval the tx attaches to the existing verifikat and the invoice flips to paid/partially_paid. No new bokföring. Verify with gnubok_get_ar_ledger.',
                tool: 'gnubok_get_ar_ledger',
              }
            : {
                description: 'After approval the tx attaches to the existing verifikat. No new bokföring. Verify with gnubok_query_journal.',
                tool: 'gnubok_query_journal',
              },
          // The later of the two dates: a row in an open period linked to a
          // verifikat in a locked one must report the locked one.
          periodDate: jeDate > txDate ? jeDate : txDate,
        }
      },
    },
  },
  run: async (ctx, { transaction_id, journal_entry_id, invoice_id }, { dryRun }) => {
    const outcome = await linkTransactionToJournalEntry(
      ctx.supabase,
      ctx.userId,
      ctx.companyId,
      { transactionId: transaction_id, journalEntryId: journal_entry_id, invoiceId: invoice_id },
      { dryRun },
    )
    if (!outcome.ok) {
      if (outcome.code === 'LINK_TX_DB_ERROR') {
        return { ok: false, code: 'UNKNOWN_ERROR', error: new Error(String(outcome.details?.reason ?? 'Database error')) }
      }
      // Held back for a moment with nothing written: an approval stays
      // pending, so the same approval goes through shortly.
      if (outcome.code === 'TRANSIENT_ERROR') {
        return { ok: false, code: outcome.code, details: outcome.details, returnToPending: true }
      }
      return { ok: false, code: outcome.code, details: outcome.details }
    }
    const r = outcome.result
    const data = {
      transaction_id: r.transactionId,
      journal_entry_id: r.journalEntryId,
      voucher_label: r.voucherLabel,
      invoice_id: r.invoiceId,
      invoice_status: r.invoiceStatus,
      paid_amount: r.paidAmount,
      remaining_amount: r.remainingAmount,
      ...(r.saleJournalEntryId ? { sale_journal_entry_id: r.saleJournalEntryId } : {}),
    }
    if (outcome.dryRun) {
      const subject = outcome.subject
      return {
        ok: true,
        dryRun: true,
        preview: {
          ...data,
          transaction_description: subject.transactionDescription,
          transaction_amount: subject.transactionAmount,
          transaction_currency: subject.transactionCurrency,
          transaction_date: subject.transactionDate,
          voucher_date: subject.voucherDate,
          invoice_number: subject.invoiceNumber,
          // The sale verifikat the link books first (defer_invoice_booking).
          ...(subject.saleEntry ? { books_sale_first: true, sale_entry: subject.saleEntry } : {}),
        },
      }
    }
    return { ok: true, data, ...(outcome.warnings ? { warnings: outcome.warnings } : {}) }
  },
})

// ---------------------------------------------------------------------------
// transactions.match-batch
// ---------------------------------------------------------------------------

const BatchAllocationOut = z.object({
  kind: z.enum(['customer_invoice', 'supplier_invoice']),
  invoice_id: z.string().uuid().optional(),
  supplier_invoice_id: z.string().uuid().optional(),
  payment_id: z.string().uuid(),
  status: z.enum(['paid', 'partially_paid']),
  paid_amount: z.number(),
  remaining_amount: z.number(),
  amount: z.number(),
})

export const transactionsMatchBatch = defineOperation({
  id: 'transactions.match-batch',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book one bank payment against several customer invoices, or several supplier invoices, in one verifikat.',
    description:
      'Allocates the transaction across N invoices of one kind: one samlingsverifikation (bank against 1510 or 2440, kursdifferens on 3960/7960 for foreign invoices, öresavrundning on 3740, a payment service\'s fees on their own cost lines) and one payment row per invoice, atomically. The allocations, less the fees for customer invoices or plus the fees for supplier invoices, must sum to the transaction amount. The dry run answers the exact lines (expected_lines) the verifikat would carry. Idempotent. Dry-runnable.',
    useWhen: 'One incoming payment covers several customer invoices, or one outgoing transfer pays several supplier invoices.',
    doNotUseFor:
      'One invoice (POST /transactions/{id}/match-invoice or match-supplier-invoice), mixing customer and supplier invoices, or several supplier invoices never booked under kontantmetoden.',
    pitfalls: [
      'A bank row in a foreign currency returns 400 BATCH_FOREIGN_CURRENCY: the verifikat is in kronor and this door does not read the row\'s SEK. Match it to one invoice at a time (match-invoice, match-supplier-invoice). A SEK row against foreign invoices works: state each allocation in kronor, within 10 % of what the invoice is booked at (BATCH_FX_DEVIATION_TOO_LARGE).',
      'The allocation amounts must sum to |amount| of the transaction: BATCH_AMOUNT_EXCEEDS_TX / BATCH_AMOUNT_BELOW_TX otherwise.',
      'fees books a payment service\'s fee on the row: a payout net of Stripe\'s or a card acquirer\'s fee (customer invoices: allocations - fees = |amount|) or a bank\'s charge added to a payment (supplier invoices: allocations + fees = |amount|). Each invoice is allocated what it owed. At most 5 rows, each a debit on an active BAS class 6 account (6570 Bankkostnader, 6040 Kontokortsavgifter) with no VAT, since a payment service is exempt (ML 10 kap. 33 §): BATCH_FEE_ACCOUNT_INVALID otherwise. The fees must be smaller than the invoices (BATCH_FEE_TOO_LARGE). A platform\'s commission is a taxable service, not a fee row: book it from the platform\'s invoice.',
      'supplier_debts books the part of a supplier payment that pays invoices registered before the company kept its books here (a SIE import carries the 2440 balance, not the invoices): a debit on an active 244x account (2440 Leverantörsskulder), no VAT, since the moms was booked with the invoice. Supplier invoices only (BATCH_DEBT_SUPPLIER_ONLY); allocations + fees + supplier_debts = |amount|. Not a fee: it may be larger than the invoices. At most 5 fee and debt rows together (BATCH_DEBT_INVALID); another account returns BATCH_DEBT_ACCOUNT_INVALID.',
      'rot_rut_payouts books Skatteverket\'s ROT/RUT payout that arrived in the same deposit as the customers\' payments (a Bankgirot row): one row per begäran (request_id, amount), each exactly what Skatteverket decided (decided_total, else requested_total; BATCH_ROT_RUT_AMOUNT otherwise). The verifikat books the payout\'s own lines, as the payout match books them: 1513 Skattereduktion rot/rut, 3740 for the öre a fully paid begäran clears, and under kontantmetoden the deferred share\'s försäljning and utgående moms; the begäran is marked paid (or partially_paid on a lower beslut). Customer invoices only (BATCH_ROT_RUT_CUSTOMER_ONLY), at most 10, at most 200 lines per begäran (BATCH_ROT_RUT_TOO_MANY_LINES); allocations - fees + customer_receivables + rot_rut_payouts = |amount|. Refused: a begäran already settled, cancelled or rejected (BATCH_ROT_RUT_REQUEST_NOT_OPEN), one of its invoices in the same batch (BATCH_ROT_RUT_INVOICE_IN_BATCH), and a 1513 line beside the kontantmetoden sale of an invoice with a deduction whose own lines leave its share unbooked (BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE). For those two the row is booked in three steps: the payout as its own verifikat (gnubok_create_voucher, the bank account against 1513) linked to the begäran (gnubok_link_rot_rut_payout_voucher), each invoice marked paid (gnubok_mark_invoice_as_paid), then the row linked to those verifikat (gnubok_reconcile_match).',
      'customer_receivables is the customer side: the part of an incoming payment (a Bankgirot deposit that also pays invoices issued in the bookkeeping kept before, which a SIE import carries only as the 1510 balance) booked as a credit on an active 151x account (1510 Kundfordringar), no VAT. Customer invoices only (BATCH_RECEIVABLE_CUSTOMER_ONLY); allocations - fees + customer_receivables = |amount|. It may be larger than the invoices. At most 5 fee and receivable rows together (BATCH_RECEIVABLE_INVALID); another account returns BATCH_RECEIVABLE_ACCOUNT_INVALID. total_debts in the answer is these rows together.',
      'A row that posted vouchers already explain (each invoice marked paid by hand) returns 409 BATCH_TX_POSSIBLE_DUPLICATE with the vouchers: link the row to them instead. force=true needs expected_journal_entry_ids naming exactly that set.',
      'A payment that is booked already from another copy of its bank row, or that a samlingsverifikat covering the day seems to hold, returns 409 TRANSACTION_BOOK_POSSIBLE_DUPLICATE with the verifikat in details.candidate, on a dry run too. A row that the person agrees is a copy of a booked one is ignored (POST /transactions/{id}/ignore): linking it is refused with VOUCHER_BANK_LEG_CONSUMED while the booked row holds the whole amount. A verifikat with no bank row of its own, or a samlingsverifikat with a part left, is linked to (POST /transactions/{id}/link-journal-entry). Only when the person says it is another payment, resend with force=true and expected_duplicate_journal_entry_id; that is recorded in the behandlingshistorik.',
      'A supplier batch on a row the bank itself names as another payment of the company\'s (the id of a payment made through Betala via banken) returns 409 BANK_ROW_NAMES_OTHER_PAYMENT with the payment in details (payment_order_id, supplier_invoice_id, supplier_invoice_number, amount), on a dry run too: allocate the row to that invoice instead. When a person knows the bank is wrong, send expected_payment_order_id with that id; the dry run then says so in preview.names_other_payment. force does not answer for it.',
      'Kontantmetoden: unbooked SEK customer invoices paid in full book their revenue and moms here (all or none, BATCH_CASH_LINES_MIXED). One unbooked supplier invoice allocated the whole row (no fees) is booked as match-supplier-invoice books it: cost and moms at payment, its lines in the dry run. Others return 400 BATCH_CASH_METHOD_UNBOOKED_INVOICE.',
      'Faktureringsmetoden with defer_invoice_booking (Registrera men bokför inte): each supplier invoice registered without its verifikat is booked first by the supplier-invoices :book step (dated on its invoice date), then the samlingsverifikation clears its 2440; registration_journal_entry_ids names them and the dry run shows them as registration_entries. A refusal of the book step (PERIOD_LOCKED on an invoice date, SI_BOOK_NO_FISCAL_PERIOD, SI_ACCRUED_COST_PERIOD_LOCKED, SI_BOOK_INVALID_STATUS for a partially paid invoice, 409 SI_BOOK_NO_ROWS for an invoice without rows) refuses the batch with that code and details.registration_first, before anything is booked.',
      'Faktureringsmetoden with defer_invoice_booking (Registrera men bokför inte): each customer invoice sent without its verifikat gets its sale booked first by the invoices :book step (dated on its invoice date), then the samlingsverifikation clears its 1510; sale_journal_entry_ids names them and the dry run shows them as sale_entries. A refusal of the book step (PERIOD_LOCKED on an invoice date, INVOICE_BOOK_NO_FISCAL_PERIOD, INVOICE_BOOK_INVALID_STATUS for a partially paid invoice) refuses the batch with that code and details.sale_first, before anything is booked.',
      'Proformas and quotes return 400 MATCH_INVOICE_NOT_INVOICE_TYPE.',
      'A supplier invoice with a payment the bank holds (Betala via banken) is not refused: the row may be that payment. The dry run\'s preview.bank_payments names each such order (payment_order_id, status, signed, requested_execution_date, amount) and preview.warnings says it, as the answer\'s meta.warnings does, each warning naming the order (payment_order_id) and the invoice (supplier_invoice_id): SI_SIGNED_BANK_PAYMENT when a payment that is signed or being signed still goes out on its date, so unless this row is that payment the supplier is paid twice (cancel the order first with POST /payment-orders/{id}/cancel, or match another row); SI_UNSIGNED_BANK_PAYMENT when it waits unsigned: it never executes, and the status sync asks the bank to cancel it once the invoice no longer needs paying; SI_BANK_PAYMENT_CHECK_FAILED when the orders could not be read. Both are part of the preview a Preview-Token pins: an order that moves (signed, cancelled, executed) between the dry run and a commit or staging that sends its Preview-Token answers 409 PREVIEW_STALE with the preview as it now stands.',
    ],
    example: {
      request: {
        allocations: [
          { kind: 'customer_invoice', invoice_id: '2b1c…', amount: 500 },
          { kind: 'customer_invoice', invoice_id: '3c2d…', amount: 750 },
        ],
      },
      response: {
        data: {
          journal_entry_id: '4d2a…',
          voucher_series: 'A',
          voucher_number: 12,
          allocations: [],
          total_allocated: 1250,
          leftover: 0,
        },
        meta: META,
      },
    },
  },
  // safeExtend keeps the body's refinements and runs each check once (a
  // re-parse of the body inside a superRefine reported every field twice).
  input: MatchBatchSchema.safeExtend({ transaction_id: TRANSACTION_ID }),
  output: z.object({
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string(),
    voucher_number: z.number(),
    allocations: z.array(BatchAllocationOut),
    total_allocated: z.number(),
    leftover: z.number(),
    /** The fee rows together; absent without fees. */
    total_fees: z.number().optional(),
    /** The rows from before together (supplier_debts or customer_receivables); absent without them. */
    total_debts: z.number().optional(),
    /** What Skatteverket paid on the begäran the row carried, together; absent without rot_rut_payouts. */
    total_rot_rut_payouts: z.number().optional(),
    /** Each begäran the verifikat settled; absent without rot_rut_payouts. */
    rot_rut_payouts: z
      .array(z.object({ request_id: z.string().uuid(), status: z.enum(['paid', 'partially_paid']), amount: z.number() }))
      .optional(),
    /** Supplier invoice id to the registration verifikat booked first (defer_invoice_booking). */
    registration_journal_entry_ids: z.record(z.string(), z.string().uuid()).optional(),
    /** Customer invoice id to the sale verifikat booked first (defer_invoice_booking). */
    sale_journal_entry_ids: z.record(z.string(), z.string().uuid()).optional(),
  }),
  errorCodes: [
    'MATCH_INVOICE_NOT_INVOICE_TYPE',
    'BATCH_TX_POSSIBLE_DUPLICATE',
    'BATCH_TX_EXPLAINED_CHECK_FAILED',
    'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
    'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
    'BANK_ROW_NAMES_OTHER_PAYMENT',
    'BATCH_CASH_METHOD_UNBOOKED_INVOICE',
    'BATCH_CASH_INSTALLMENT_UNSUPPORTED',
    'BATCH_CASH_INSTALLMENT_CHANGED',
    'BATCH_CASH_LINES_INVALID',
    'BATCH_CASH_LINES_MIXED',
    'BATCH_TX_NOT_FOUND',
    'BATCH_TX_ALREADY_BOOKED',
    'BANK_ROW_IGNORED',
    'BANK_ROW_READ_FAILED',
    'BATCH_FOREIGN_CURRENCY',
    'BATCH_TX_ZERO_AMOUNT',
    'BATCH_DIRECTION_MISMATCH',
    'BATCH_INVOICE_NOT_FOUND',
    'BATCH_SUPPLIER_INVOICE_NOT_FOUND',
    'BATCH_INVOICE_NOT_OPEN',
    'BATCH_SUPPLIER_INVOICE_NOT_OPEN',
    'BATCH_AMOUNT_EXCEEDS_TX',
    'BATCH_AMOUNT_BELOW_TX',
    'BATCH_FX_DEVIATION_TOO_LARGE',
    'BATCH_FEE_INVALID',
    'BATCH_FEE_ACCOUNT_INVALID',
    'BATCH_FEE_TOO_LARGE',
    'BATCH_DEBT_INVALID',
    'BATCH_DEBT_ACCOUNT_INVALID',
    'BATCH_DEBT_SUPPLIER_ONLY',
    'BATCH_RECEIVABLE_INVALID',
    'BATCH_RECEIVABLE_ACCOUNT_INVALID',
    'BATCH_RECEIVABLE_CUSTOMER_ONLY',
    'BATCH_ROT_RUT_CUSTOMER_ONLY',
    'BATCH_ROT_RUT_INVALID',
    'BATCH_ROT_RUT_REQUEST_NOT_FOUND',
    'BATCH_ROT_RUT_REQUEST_NOT_OPEN',
    'BATCH_ROT_RUT_AMOUNT',
    'BATCH_ROT_RUT_INVOICE_IN_BATCH',
    'BATCH_ROT_RUT_ACCOUNT_INVALID',
    'BATCH_ROT_RUT_TOO_MANY_LINES',
    'BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE',
    'VOUCHER_POSTED_NOT_LINKED',
    'ROT_RUT_SETTLE_DEDUCTION_SPLIT_UNKNOWN',
    'BATCH_PERIOD_LOCKED',
    'BATCH_RPC_FAILED',
    'BATCH_NO_FISCAL_PERIOD',
    'PERIOD_LOCKED',
    'SI_BOOK_NO_FISCAL_PERIOD',
    'SI_BOOK_INVALID_STATUS',
    'SI_BOOK_NO_ROWS',
    'SI_BOOK_FAILED',
    'INVOICE_BOOK_NO_FISCAL_PERIOD',
    'INVOICE_BOOK_INVALID_STATUS',
    'INVOICE_BOOK_FAILED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/transactions/:id/match-batch',
    pathParams: { id: 'transaction_id' },
  },
  mcp: {
    name: 'gnubok_match_batch_allocate',
    title: 'Batch-Allocate Payment',
    visibility: 'default',
    keywords: ['klumpbetalning', 'fördela betalning', 'matcha betalningar'],
    description:
      'Stage a SEK bank row vs customer/supplier invoices, 1 verifikat. fees: -customer, +supplier. supplier_debts/customer_receivables: old 244x/151x +. rot_rut_payouts: SKV +. Posts preview.expected_lines.',
    stage: {
      pendingType: 'match_batch_allocate',
      title: (input, preview) => {
        const count = ((input.allocations as unknown[]) ?? []).length
        const summary =
          preview?.allocations_kind === 'supplier_invoice'
            ? count === 1
              ? stagedTitle('supplier_invoice_count_one')`${count} leverantörsfaktura`
              : stagedTitle('supplier_invoice_count')`${count} leverantörsfakturor`
            : count === 1
              ? stagedTitle('customer_invoice_count_one')`${count} kundfaktura`
              : stagedTitle('customer_invoice_count')`${count} kundfakturor`
        return stagedTitle('match_batch_allocate')`Fördela: ${(preview?.transaction_description as string | null) || String(input.transaction_id)} → ${summary}`
      },
      // GDPR Art.25: the row's text identifies it for the approver; the
      // invoice ids stay in params (the audit trail), and the lines carry
      // neutral descriptions ("Kundfaktura 1 av 3").
      preview: (input, p) => ({
        transaction_description: p.transaction_description || input.transaction_id,
        transaction_amount: p.transaction_amount,
        transaction_currency: p.transaction_currency,
        transaction_date: p.transaction_date,
        allocations_count: p.allocations_count,
        allocations_kind: p.allocations_kind,
        total_allocated: p.total_allocated,
        ...(p.total_fees ? { total_fees: p.total_fees } : {}),
        ...(p.total_debts ? { total_debts: p.total_debts } : {}),
        ...(p.total_rot_rut_payouts
          ? { total_rot_rut_payouts: p.total_rot_rut_payouts, rot_rut_payouts: p.rot_rut_payouts }
          : {}),
        expected_entry_date: p.expected_entry_date,
        expected_description: p.expected_description,
        expected_lines: p.expected_lines,
        expected_lines_balanced: p.expected_lines_balanced,
        expected_fx: p.expected_fx,
        // The registration verifikat approval books first per supplier
        // invoice (defer_invoice_booking), before the samlingsverifikation.
        ...(p.registration_entries ? { books_registration_first: true, registration_entries: p.registration_entries } : {}),
        // The sale verifikat approval books first per customer invoice
        // (defer_invoice_booking), before the samlingsverifikation.
        ...(p.sale_entries ? { books_sale_first: true, sale_entries: p.sale_entries } : {}),
      }),
      extras: (_input, p) => {
        // Never silent: an honoured override names the vouchers it books
        // over (each of the two checks its own), and a check that could not
        // run says so. So does a payment the bank holds for one of the
        // supplier invoices (preview.warnings), before the approver approves.
        const notes = [
          p.already_explained_by
            ? `Bokförs trots att ${String(p.already_explained_by)} redan förklarar raden (force=true).`
            : null,
          p.skipped_duplicate_check
            ? skippedBookingDuplicateNote(p.skipped_duplicate_check as Parameters<typeof skippedBookingDuplicateNote>[0], 'SEK')
            : null,
          p.duplicate_check_failed ? DUPLICATE_CHECK_FAILED_NOTE : null,
          p.names_other_payment
            ? `Bokförs trots bankens uppgift. ${bankRowAlreadyBookedMessages('BANK_ROW_NAMES_OTHER_PAYMENT', p.names_other_payment)?.message_sv ?? ''}`.trim()
            : null,
          ...(Array.isArray(p.warnings) ? p.warnings : []).map((warning: unknown) =>
            typeof (warning as { message_sv?: unknown } | null)?.message_sv === 'string'
              ? (warning as { message_sv: string }).message_sv
              : null,
          ),
        ].filter((note): note is string => !!note)
        return {
          next: {
            description:
              'After approval the combined verifikat is created exactly as preview.expected_lines and each invoice is advanced. Verify with gnubok_get_ar_ledger (customer) or gnubok_get_supplier_ledger.',
            tool: p.allocations_kind === 'supplier_invoice' ? 'gnubok_get_supplier_ledger' : 'gnubok_get_ar_ledger',
          },
          periodDate: p.transaction_date as string | undefined,
          ...(notes.length > 0 ? { complianceNote: notes.join(' ') } : {}),
        }
      },
      refusal: (failure, _input, keyScopes) => {
        if (failure.code === 'BATCH_TX_POSSIBLE_DUPLICATE' && failure.details) {
          return alreadyExplainedRefusal(failure.details as unknown as AlreadyExplainedRefusalDetails, keyScopes)
        }
        if (failure.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' && failure.details?.candidate) {
          return bookedDuplicateRefusal(failure.details as unknown as Parameters<typeof bookedDuplicateRefusal>[0])
        }
        if (failure.code === 'BANK_ROW_NAMES_OTHER_PAYMENT') {
          // The MCP envelope carries no details: both ids are in the message.
          const named = (failure.details ?? {}) as { payment_order_id?: string; supplier_invoice_id?: string | null }
          return codedRefusal(
            failure.code,
            `${bankRowAlreadyBookedMessages(failure.code, failure.details)?.message_sv ?? getErrorEntry(failure.code)?.message_sv ?? failure.code}` +
              (named.supplier_invoice_id ? ` Fakturan: supplier_invoice_id="${named.supplier_invoice_id}".` : '') +
              ` Endast om användaren säger att banken har fel: anropa igen med expected_payment_order_id="${named.payment_order_id}".`,
          )
        }
        if (failure.code === 'BATCH_FOREIGN_CURRENCY') {
          return codedRefusal(
            failure.code,
            `${getErrorEntry(failure.code)?.message_sv ?? failure.code}` +
              ' Kundfaktura: gnubok_match_transaction_to_invoice. Leverantörsfaktura: be användaren matcha betalningen mot fakturan i Accounted; inget MCP-verktyg bokför den än.',
          )
        }
        if (failure.code === 'BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE' || failure.code === 'BATCH_ROT_RUT_TOO_MANY_LINES') {
          // The three steps, by tool: the dashboard's page names mean nothing to an agent.
          return codedRefusal(
            failure.code,
            `${getErrorEntry(failure.code)?.message_sv ?? failure.code}` +
              ' Med verktygen: gnubok_create_voucher (bankkontot mot 1513) och gnubok_link_rot_rut_payout_voucher för utbetalningen,' +
              ' gnubok_mark_invoice_as_paid per faktura, sedan gnubok_reconcile_match för att koppla transaktionen till verifikaten.',
          )
        }
        if (failure.code === 'BATCH_CASH_METHOD_UNBOOKED_INVOICE') {
          const unbooked = (failure.details?.invoices as Array<{ id: string; kind?: string; invoice_number?: string | null }> | undefined) ?? []
          const numbers = unbooked.map((u) => u.invoice_number ?? u.id).join(', ')
          // crm#1510: gnubok_match_transaction_to_invoice takes incoming rows
          // and customer invoices only. PH 243: one supplier invoice per call
          // books here, as the dashboard's single match books it.
          const supplier = unbooked.some((u) => u.kind === 'supplier_invoice')
          return codedRefusal(
            failure.code,
            `${getErrorEntry(failure.code)?.message_sv ?? failure.code}` +
              ` Obokförda fakturor: ${numbers}.` +
              (supplier
                ? ' Leverantörsfakturor: anropa gnubok_match_batch_allocate med en enda allocation per faktura, på hela transaktionens belopp och utan fees; då bokförs kostnad och moms vid betalningen.'
                : ' En faktura som ensam motsvarar beloppet: gnubok_match_transaction_to_invoice.' +
                  ' Flera fakturor: markera varje faktura som betald (gnubok_mark_invoice_as_paid), sedan gnubok_reconcile_match för att koppla transaktionen till verifikaten.'),
          )
        }
        return undefined
      },
    },
  },
  volatilePreviewKeys: ['skipped_duplicate_check'],
  run: async (ctx, { transaction_id, ...body }, { dryRun }) => {
    const input = body as MatchBatchInput
    // A payment the bank holds for one of the supplier invoices (Betala via
    // banken) stops nothing: the row may be that payment. It may as well be
    // another debit, and a signed payment still goes out on its date, so the
    // dry run (and with it the staged proposal) and the answer say so. Read
    // before anything is written. Here, where the operations wire the blocks
    // together: the transactions block sits below payments.
    const supplierInvoiceIds = input.allocations.flatMap((a) =>
      a.kind === 'supplier_invoice' && a.supplier_invoice_id ? [a.supplier_invoice_id] : [],
    )
    const bankPayments =
      supplierInvoiceIds.length > 0
        ? await checkBankHeldPayments(ctx.supabase, ctx.companyId, supplierInvoiceIds, 'bank_row')
        : null
    if (bankPayments?.failed) {
      ctx.log.warn('match-batch: bank payment orders could not be read', bankPayments.error, { transactionId: transaction_id })
    }
    // A ROT/RUT payout row is planned by the invoicing block, wired in here.
    const outcome = await matchTransactionBatch(ctx, transaction_id, input, {
      dryRun,
      via: 'api_force',
      rotRutPayouts: batchRotRutPayoutDoor,
    })
    return bankPayments ? withBankHeldPaymentWarnings(outcome, bankPayments) : outcome
  },
})

/**
 * The booked-duplicate refusal for gnubok_match_batch_allocate: the MCP
 * envelope carries no details, so the verifikat, the ways on and the word past
 * the question are in the message.
 */
function bookedDuplicateRefusal({ candidate, transaction_id }: { candidate: BookedDuplicateCandidate; transaction_id: string }): Error {
  const voucher = `verifikat ${candidate.voucher_label} (${candidate.entry_date})`
  const found = candidate.covering
    ? `transaction ${transaction_id} falls in the period of samlingsverifikat ${candidate.voucher_label} (${candidate.entry_date}), which still has ${candidate.covering.unlinked} SEK that no transaction is linked to`
    : `transaction ${transaction_id} looks already booked by ${voucher}`
  const link = `gnubok_link_transaction_to_journal_entry, journal_entry_id ${candidate.journal_entry_id}`
  // A verifikat with a bank row of its own takes no copy of it: that row holds
  // the bank leg (VOUCHER_BANK_LEG_CONSUMED, voucher-bank-leg.ts).
  const wayOn =
    candidate.transaction_id !== null && !candidate.covering
      ? 'Once the user agrees that this row is a copy of the bank row that verifikat is booked from, ignore it (gnubok_ignore_transaction). ' +
        `Link it to that verifikat (${link}) only when the verifikat books more on the account than its own bank row, such as one payment made in two transfers: the link is refused when nothing is left. `
      : `If it is the same payment, link the row to that verifikat (${link}), or ignore the row once the user agrees that it is a copy (gnubok_ignore_transaction). `
  return codedRefusal(
    'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
    `Possible double booking: ${found}. Nothing was booked. ${wayOn}` +
      `Call again with force=true and expected_duplicate_journal_entry_id ${candidate.journal_entry_id} only after the user confirms it is another payment.`,
  )
}

type AlreadyExplainedRefusalDetails = AlreadyExplainedDetails & {
  transaction_id: string
  cash_account_id: string | null
}

/**
 * The already-explained refusal for gnubok_match_batch_allocate, coded
 * BATCH_TX_POSSIBLE_DUPLICATE (the code every door answers). The MCP error
 * envelope carries no `details`, so the vouchers, the link call that
 * resolves the row and the exact force binding are all in the message: that
 * is what the agent reads. One voucher is also linkable through
 * gnubok_link_transaction_to_journal_entry (which can settle a kundfaktura
 * at the same time); several need the bank 1:N pair on gnubok_reconcile_match.
 *
 * `keyScopes` is the calling key's grant (undefined outside the dispatcher).
 * Without reconciliation:write, gnubok_reconcile_match is not callable, so
 * the refusal says so and points where the key can go: one voucher through
 * gnubok_link_transaction_to_journal_entry (transactions:write, which this
 * tool already needs), several through a person on the Avstämning page or a
 * reconnected connector. Keys minted before the reconciliation scopes existed
 * (#1833) never gain them (feedback seqs 817176, 817189).
 */
function alreadyExplainedRefusal(details: AlreadyExplainedRefusalDetails, keyScopes?: readonly ApiKeyScope[]): Error {
  const set = details
  const transactionId = details.transaction_id
  const ids = set.vouchers.map((v) => v.journal_entry_id)
  const accountKey = `bank:${details.cash_account_id ?? '<cash_account_id>'}`
  const canReconcile = !keyScopes || hasScope([...keyScopes], 'reconciliation:write')
  const linkOne = `gnubok_link_transaction_to_journal_entry (transaction_id="${transactionId}", journal_entry_id="${ids[0]}", invoice_id om en kundfaktura ska markeras betald samtidigt)`
  const missingScope =
    'den här API-nyckeln saknar behörigheten reconciliation:write, så gnubok_reconcile_match går inte att anropa med den'
  const link = !canReconcile
    ? ids.length === 1
      ? `${linkOne}. Obs: ${missingScope}; användaren kan också koppla raden på sidan Avstämning i Accounted, eller koppla om connectorn så att den nya nyckeln får behörigheten`
      : `användaren kopplar den på sidan Avstämning i Accounted, eller kopplar om connectorn så att den nya nyckeln får behörigheten (${missingScope})`
    : ids.length === 1
      ? `${linkOne} eller gnubok_reconcile_match (account_key "${accountKey}", pairs [{ external_ids: ["${transactionId}"], journal_entry_ids: ["${ids[0]}"] }])`
      : `gnubok_reconcile_match (account_key "${accountKey}", pairs [{ external_ids: ["${transactionId}"], journal_entry_ids: ${JSON.stringify(ids)}, allocations: [{ journal_entry_id, amount }] per verifikat, summan = radens belopp })`
  const message = details.force_rejected
    ? `force=true avvisad: expected_journal_entry_ids är inte exakt de verifikat som förklarar raden just nu (${describeExplainingSet(set)}). ` +
      `Koppla raden till dem i stället: ${link}. Om raden verkligen är en separat affärshändelse: anropa igen med force=true och expected_journal_entry_ids=${JSON.stringify(ids)}.`
    : `Transaktionen ser redan ut att vara bokförd som ${describeExplainingSet(set)}: bokförda verifikat utan bankkoppling på kontot summerar exakt till beloppet. ` +
      `Bokför inte igen; koppla raden till dem: ${link}. Endast om raden verkligen är en separat affärshändelse: anropa igen med force=true och expected_journal_entry_ids=${JSON.stringify(ids)}.`
  // The registry hint names gnubok_reconcile_match; a key that cannot call it
  // gets one it can act on.
  const remediation = canReconcile
    ? undefined
    : ids.length === 1
      ? {
          description:
            'This key lacks the reconciliation:write scope, so gnubok_reconcile_match is not callable. Link the row to the one voucher with gnubok_link_transaction_to_journal_entry (reach it through gnubok_stage_tool when it is not in tools/list). Do not book the row again.',
          tool: 'gnubok_link_transaction_to_journal_entry',
          args: { transaction_id: transactionId, journal_entry_id: ids[0] },
        }
      : {
          description:
            'This key lacks the reconciliation:write scope, and one bank row against several vouchers links only through gnubok_reconcile_match. Ask the user to link the row to the listed vouchers on the Avstämning page in Accounted, or to reconnect the connector so its new key carries reconciliation:write. Do not book the row again.',
        }
  return codedRefusal('BATCH_TX_POSSIBLE_DUPLICATE', message, remediation)
}

// ---------------------------------------------------------------------------
// transactions.bulk-book
// ---------------------------------------------------------------------------

export const transactionsBulkBook = defineOperation({
  id: 'transactions.bulk-book',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book several SEK bank transactions as one samlingsverifikat, or link them (in SEK or one other currency) to one posted verifikat.',
    description:
      'Puts up to 200 transactions on ONE verifikat (samlingsverifikation, BFL 5 kap 6 §), in exactly one of three ways: existing_journal_entry_id links them to an already-posted voucher whose bank net equals their sum (nothing new is posted; the rows may be of several dates, e.g. a month of Stripe fee rows settled by the verifikat of Stripe\'s monthly fee invoice); template_id + mode + entry_description expands a booking template per row (one_line_per_tx) or on the sum (sum_per_account); manual_lines + entry_description posts caller-built balanced lines. A new verifikat needs rows of one date and SEK. A link may carry rows of one other currency (a Stripe balance in USD): they are measured against the verifikat\'s lines on their account in that currency (amount_in_currency), so every such line must state it. The dry run answers the lines and the signed sum (tx_sum, in the rows\' currency). Idempotent. Dry-runnable.',
    useWhen:
      'Many small same-day rows of one kind (Swish sales, card fees, a daily settlement) should be one verifikat, or one posted verifikat settles rows of several days (a samlingsfaktura of at most a month, such as Stripe\'s monthly fee invoice).',
    doNotUseFor:
      'A new verifikat over rows of several dates (a monthly samlingsverifikat is not legal: one per date), a new verifikat over foreign-currency rows (book them one by one), or one row against invoices (POST /transactions/{id}/match-batch).',
    pitfalls: [
      'All rows must share one direction and one currency, and one date unless they are linked to an existing verifikat: BULK_BOOK_DATE_MISMATCH / BULK_BOOK_DIRECTION_MISMATCH / BULK_BOOK_MIXED_CURRENCY otherwise. A new verifikat takes SEK rows only (BULK_BOOK_FOREIGN_CURRENCY).',
      'Rows in another currency link only to a verifikat whose lines on their account state the amount in that currency, and the amounts must equal the rows\' sum in it: BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT / BULK_BOOK_AMOUNT_MISMATCH otherwise.',
      'A row that looks already booked returns 409 TRANSACTION_BOOK_POSSIBLE_DUPLICATE naming it; resend with force=true only after reviewing the candidate (each dismissal is logged in behandlingshistorik).',
      'manual_lines accounts must be active in the company\'s chart (BULK_BOOK_INVALID_ACCOUNT) and balance; amounts are kronor, account numbers strings. Staged with ?stage=true, the lines (and a template\'s) may name a standard BAS 2026 account the chart lacks: the preview lists it in will_activate_accounts, and it is added when a person approves.',
      'For SEK rows the lines on 1900-1999 must net to the rows\' sum (BULK_BOOK_AMOUNT_MISMATCH), so a transfer between two own cash accounts is refused: categorize the row with account_override set to the other cash account, then link the other row with POST /transactions/{id}/link-journal-entry. Rows in another currency are measured on their own settlement account only, in that currency.',
      'default_dimensions tag the business lines only: the bank side and the moms lines stay untagged. A line\'s own dimensions are kept as given.',
      'A posted samlingsverifikat is permanent: undo with storno (POST /journal-entries/{id}/reverse).',
      'Lines that deduct more than half the VAT on leasing or hiring a personbil (5615, 5820; ML 13 kap. 22 §), or take back more than half on a refund of one, are still booked, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF: show the user its text, which says when all the VAT may be deducted. A staged proposal says it to the person who approves it. Reverse charge is not judged.',
    ],
    example: {
      request: {
        tx_ids: ['a8f1…', 'b9e2…'],
        template_id: '5e4f…',
        mode: 'sum_per_account',
        entry_description: 'Swish-försäljning 2026-05-12',
      },
      response: {
        data: {
          mode: 'create_new',
          journal_entry_id: '4d2a…',
          voucher_series: 'A',
          voucher_number: 57,
          linked_tx_count: 2,
          tx_sum: 1250,
          docs_linked: 0,
        },
        meta: META,
      },
    },
  },
  input: BulkBookSchema,
  output: z.object({
    mode: z.enum(['link_existing', 'create_new']),
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string().nullable(),
    voucher_number: z.number().nullable(),
    linked_tx_count: z.number(),
    tx_sum: z.number().describe("Signed sum of the booked rows, in their currency (SEK unless a link of rows in another currency)."),
    docs_linked: z.number(),
  }),
  errorCodes: [
    'BULK_BOOK_TXS_NOT_FOUND',
    'BULK_BOOK_MIXED_CURRENCY',
    'BULK_BOOK_FOREIGN_CURRENCY',
    'BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT',
    'BULK_BOOK_TX_AMOUNT_DECIMALS',
    'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
    'BULK_BOOK_INVALID_ACCOUNT',
    'BULK_BOOK_TEMPLATE_NOT_FOUND',
    'BULK_BOOK_TEMPLATE_PER_LINE',
    'IMPORT_VAT_WITHOUT_BASE',
    'BULK_BOOK_TX_ALREADY_BOOKED',
    'BANK_ROW_IGNORED',
    'BANK_ROW_READ_FAILED',
    'BULK_BOOK_TX_ZERO_AMOUNT',
    'BULK_BOOK_DATE_MISMATCH',
    'BULK_BOOK_DIRECTION_MISMATCH',
    'BULK_BOOK_VOUCHER_NOT_FOUND',
    'BULK_BOOK_VOUCHER_NOT_POSTED',
    'LINK_TX_JE_NOT_BANK_MOVEMENT',
    'BULK_BOOK_AMOUNT_MISMATCH',
    'VOUCHER_BANK_LEG_CONSUMED',
    'BULK_BOOK_UNBALANCED',
    'BULK_BOOK_PERIOD_LOCKED',
    'BULK_BOOK_RPC_FAILED',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/transactions/bulk-book' },
  mcp: {
    name: 'gnubok_bulk_book_transactions',
    title: 'Bulk-Book Transactions',
    visibility: 'default',
    keywords: ['bokför', 'kontera', 'massbokföring', 'banktransaktioner'],
    description:
      'Stage N same-direction bank txs: 1 SEK samlingsverifikat of one date (template or manual_lines) or a link (any dates, one currency) to a posted one. Refuses own-account transfers: categorize. Dimensions: code or name.',
    stage: {
      pendingType: 'bulk_book_transactions',
      // The queue title is what a reviewer approves from (often on a phone):
      // amount, direction, date and the first row's counterparty
      // (feedback seq 261545); preview_data stays aggregate-only.
      title: (input, p) => {
        const count = (input.tx_ids as unknown[]).length
        const sum = Number(p?.tx_sum ?? 0)
        const amount =
          `${p?.direction === 'income' ? '+' : '-'}` +
          `${formatAmount(Math.abs(sum))} ` +
          `${String(p?.currency ?? 'SEK')}`
        const lead = String(p?.lead_description ?? '')
        const rest = count > 1 ? stagedTitle('more_rows')` (+${count - 1} till)` : ''
        const dates = p?.tx_date_to
          ? stagedTitle('date_range_through')`${String(p?.tx_date ?? '')} t.o.m. ${String(p.tx_date_to)}`
          : String(p?.tx_date ?? '')
        return input.existing_journal_entry_id
          ? stagedTitle('bulk_link_transactions')`Koppla ${count} transaktioner ${amount} ${dates} till verifikat: ${lead}${rest}`
          : stagedTitle('bulk_book_transactions')`Samlingsverifikat ${amount} ${String(p?.tx_date ?? '')}: ${lead}${rest}`
      },
      // Staged before the operation existed: new_entry {description, lines}
      // for a new verifikat and allow_duplicate for the reviewed override.
      upgradeParams: (params) => {
        if (!('new_entry' in params) && !('allow_duplicate' in params)) return params
        const { new_entry, allow_duplicate, existing_journal_entry_id, ...rest } = params as {
          new_entry?: { description?: string; lines?: unknown[] } | null
          allow_duplicate?: boolean
          existing_journal_entry_id?: string | null
        } & Record<string, unknown>
        return {
          ...rest,
          ...(existing_journal_entry_id ? { existing_journal_entry_id } : {}),
          ...(new_entry ? { entry_description: new_entry.description, manual_lines: new_entry.lines } : {}),
          ...(allow_duplicate === true ? { force: true } : {}),
        }
      },
      // What the approver saw is what posts: manual lines staged with the
      // dimension codes the names resolved to and the account rules applied,
      // a template's default bag with the resolved codes.
      pinParams: (input, p) => {
        const lines = p.lines as Array<Record<string, unknown>> | undefined
        if (input.manual_lines && lines) {
          const { default_dimensions: _merged, ...rest } = input
          return {
            ...rest,
            manual_lines: lines.map((l) => ({
              account_number: l.account_number,
              debit_amount: l.debit_amount,
              credit_amount: l.credit_amount,
              currency: l.currency,
              ...(l.line_description ? { line_description: l.line_description } : {}),
              ...(l.dimensions && Object.keys(l.dimensions as object).length > 0 ? { dimensions: l.dimensions } : {}),
            })),
          }
        }
        const defaults = input.default_dimensions as Record<string, string> | undefined
        const firstBag = lines?.[0]?.dimensions as Record<string, string> | undefined
        if (defaults && firstBag) {
          const pinned = Object.fromEntries(Object.keys(defaults).map((k) => [k, firstBag[k] ?? defaults[k]!]))
          return { ...input, default_dimensions: pinned }
        }
        return input
      },
      // The approval card's rows (BulkBookPreview): aggregates and the
      // kontering, named; no per-row texts or counterparty ids.
      preview: (_input, p) => ({
        tx_count: p.tx_count,
        tx_date: p.tx_date,
        ...(p.tx_date_to ? { tx_date_to: p.tx_date_to } : {}),
        tx_sum: p.tx_sum,
        currency: p.currency,
        direction: p.direction,
        mode: p.mode,
        ...(Array.isArray(p.lines)
          ? {
              entry_description: p.entry_description ?? null,
              lines: (p.lines as Array<Record<string, unknown>>).map((l) => ({
                account_number: l.account_number,
                account_name: l.account_name ?? null,
                debit_amount: l.debit_amount,
                credit_amount: l.credit_amount,
                line_description: l.line_description ?? null,
              })),
            }
          : {}),
        ...(p.dimension_resolutions ? { dimension_resolutions: p.dimension_resolutions } : {}),
        // BAS accounts the approval adds to the chart (crm#1501), as gnubok_create_voucher shows them.
        ...(p.will_activate_accounts ? { will_activate_accounts: p.will_activate_accounts } : {}),
      }),
      extras: (_input, p) => {
        // The latest row date: a link may carry rows of several dates.
        const txDate = String(p.tx_date_to ?? p.tx_date ?? '')
        const jeDate = String(p.existing_entry_date ?? '')
        // A new samlingsverifikat dated after today, or with more than half
        // the moms on leasing or hiring a personbil: the approver reads what
        // the dashboard asks. A link posts nothing.
        const notes = p.mode === 'create_new' ? [datedAheadNote(p.tx_date), previewWarningsNote(p)] : []
        // Either way, force goes past the duplicate warning: what it was about.
        const skipped = p.skipped_duplicate_check as Parameters<typeof skippedBulkDuplicateNote>[0] | undefined
        const complianceNote = [
          ...(skipped ? [skippedBulkDuplicateNote(skipped, Number(p.tx_count))] : []),
          ...notes.flatMap((note) => note.complianceNote ?? []),
        ].join(' ')
        return {
          next: {
            description:
              'After approval the verifikat carries the combined business event. Verify with gnubok_query_journal or gnubok_get_reconciliation_status.',
            tool: 'gnubok_query_journal',
          },
          // The later of the two dates: rows in an open period linked to a
          // verifikat in a locked one must report the locked one.
          periodDate: jeDate > txDate ? jeDate : txDate,
          ...(complianceNote ? { complianceNote } : {}),
        }
      },
      // The legal limits read as legal limits, with the split that works: a
      // reader who takes them for technical ones proposes a monthly
      // samlingsverifikat next (feedback seq 378710 / 382660).
      refusal: (failure) => {
        switch (failure.code) {
          // The ids, not "one or more": 13 sessions in 30 days got only that.
          case 'BULK_BOOK_TXS_NOT_FOUND': {
            const missing = (failure.details as { missing_tx_ids?: string[] } | undefined)?.missing_tx_ids
            if (!missing) return undefined
            return codedRefusal(
              failure.code,
              missing.length > 0
                ? `Not among this company's bank transactions: ${missing.join(', ')}. Drop or correct those tx_ids ` +
                    '(gnubok_list_uncategorized_transactions lists the unbooked ones), then stage again.'
                : 'tx_ids names the same transaction more than once: send each id once.',
            )
          }
          case 'BULK_BOOK_DATE_MISMATCH':
            return codedRefusal(
              failure.code,
              'All transactions must share the same date: BFL 5 kap 6 § tredje stycket allows a gemensam verifikation only for likartade affärshändelser on the same day, ' +
                'so a monthly samlingsverifikat is not a legal option. Group the tx_ids by date and call gnubok_bulk_book_transactions once per date. ' +
                'Rows that one document covers (a samlingsfaktura such as Stripe\'s monthly fee invoice) may be of several dates: book the document as its own verifikat and link them with existing_journal_entry_id.',
            )
          case 'BULK_BOOK_DIRECTION_MISMATCH':
            return codedRefusal(
              failure.code,
              'All transactions must share the same direction (all income or all expense): BFL 5 kap 6 § tredje stycket allows a gemensam verifikation only for likartade affärshändelser, ' +
                'and an inflow and an outflow are not alike. Call gnubok_bulk_book_transactions once for the income rows and once for the expense rows.',
            )
          case 'BULK_BOOK_MIXED_CURRENCY':
            return codedRefusal(
              failure.code,
              'All transactions must share the same currency. Book a foreign-currency row on its own; a SEK row against foreign invoices goes through gnubok_match_batch_allocate (which handles the FX diff on 7960/3960).',
            )
          case 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE': {
            const details = failure.details as
              | {
                  transaction_id?: string
                  candidate?: {
                    voucher_label?: string
                    entry_date?: string
                    amount_verified?: boolean
                    account_number?: string | null
                    covering?: { unlinked: number }
                  }
                }
              | undefined
            const dup = details?.candidate
            if (!dup) return undefined
            if (dup.covering) {
              // Issue #101: a samlingsverifikat already holds the row's day.
              return codedRefusal(
                failure.code,
                `Possible double booking: transaction ${details?.transaction_id} falls in the period of samlingsverifikat ${dup.voucher_label} (${dup.entry_date}), ` +
                  `which still has ${dup.covering.unlinked} SEK on ${dup.account_number ?? 'the account'} that no transaction is linked to. ` +
                  'Link the transaction to that verifikat (gnubok_reconcile_match; existing_journal_entry_id links several at once only when they sum to its net on the account), or ignore it once the user agrees that it is a copy (gnubok_ignore_transaction). ' +
                  'Call again with force=true only after the user confirms it is not part of that verifikat.',
              )
            }
            return codedRefusal(
              failure.code,
              `Possible double booking: transaction ${details?.transaction_id} looks already booked by verifikat ${dup.voucher_label} (${dup.entry_date})` +
                `${dup.amount_verified ? '' : ', though the amounts could not be compared in SEK'}. ` +
                'Link the transaction to that verifikat instead. Call again with force=true only after the user confirms it is a genuinely separate business event.',
            )
          }
          // The staging dry run asks the RPC's bank net (crm#1501): name the
          // account and both amounts, or for a transfer between own cash
          // accounts the doors that book it.
          case 'BULK_BOOK_AMOUNT_MISMATCH': {
            const d = (failure.details ?? {}) as {
              tx_sum?: number
              lines_bank_net?: number
              account?: string
              account_tx_sum?: number
              account_net?: number
              bank_accounts?: string[]
              transfer_accounts?: string[]
              link_existing?: boolean
              /** A link of rows in another currency: both amounts are in it. */
              currency?: string
            }
            if (!d.bank_accounts) return undefined
            if (d.transfer_accounts) {
              const own = d.bank_accounts.join(', ')
              const other = d.transfer_accounts.join(', ')
              return codedRefusal(
                failure.code,
                `A transfer between the company's own cash accounts (${own} and ${other}) cannot be bulk-booked or bulk-linked: the bank net counts every 1900-1999 line, so the other end cancels the row. ` +
                  (d.link_existing
                    ? 'Link each row to the verifikat with gnubok_link_transaction_to_journal_entry.'
                    : `Book the row with gnubok_categorize_transaction (account_override "${d.transfer_accounts[0]}"), then link the row on ${other} to that verifikat with gnubok_link_transaction_to_journal_entry.`),
              )
            }
            const unit = d.currency ? ` ${d.currency}` : ''
            return codedRefusal(
              failure.code,
              `The lines must move the rows' own bank account ${d.account ?? d.bank_accounts.join(', ')} by ${d.account_tx_sum ?? d.tx_sum}${unit} (debit in, credit out); they move it by ${d.account_net ?? d.lines_bank_net}${unit}.`,
            )
          }
          case 'BULK_BOOK_INVALID_ACCOUNT': {
            const d = (failure.details ?? {}) as { inactive_accounts?: string[]; not_in_chart?: string[] }
            if (!d.inactive_accounts && !d.not_in_chart) return undefined
            return unusableAccountsError(failure.code, { missing: d.not_in_chart, inactive: d.inactive_accounts })
          }
          // Which rows, through which day and what holds it (crm#1901): the
          // registry sentence named none of them, so an agent probed day by
          // day for the boundary. One verifikat is all or nothing, so the
          // answer names the rows a retry may carry instead of booking them.
          case 'BULK_BOOK_LEDGER_DAY_COVERED': {
            const d = (failure.details ?? {}) as { coverage?: CoveredFeedRows[]; uncovered_transaction_ids?: string[] }
            if (!d.coverage?.length) return undefined
            const rest = d.uncovered_transaction_ids ?? []
            return codedRefusal(
              failure.code,
              'Nothing was staged. ' +
                d.coverage.map((c) => `${coveredDayReason(c).en} Refused for that reason: ${c.transaction_ids.join(', ')}.`).join(' ') +
                ' A new samlingsverifikat over those rows would book the same money twice, and force does not lift this refusal: ' +
                'link them to the verifikat that holds them (existing_journal_entry_id; they must sum to its net on the account), or ignore them once the user agrees that they are copies (gnubok_ignore_transaction). ' +
                (rest.length > 0
                  ? `Not affected: ${rest.join(', ')}. Stage those in a call of their own.`
                  : 'No row in the call is unaffected.') +
                ' If the user says no verifikat holds the refused rows, tell them the day and what sets it: this tool cannot tell and has no override.',
            )
          }
          default:
            return undefined
        }
      },
    },
  },
  // What the skipped check found moves when other rows are booked or a read
  // fails; the booking is the same (./preview-token.ts).
  volatilePreviewKeys: ['skipped_duplicate_check'],
  // More than half the moms on leasing or hiring a personbil: the dashboard
  // asks first, an agent or an integration reads it in the answer. Asked
  // before the booking: a template's lines come from a dry run of its own,
  // which reads the rows unbooked.
  run: async (ctx, input, { dryRun }) => {
    const booking = dryRun ? null : await personbilVatBulkBookWarning(ctx, input)
    const outcome = await bulkBookTransactions(ctx, input, { dryRun, via: 'api_force', nameSkippedDuplicates: true })
    if (!outcome.ok) return outcome
    const warning = outcome.dryRun ? personbilVatPreviewWarning(outcome.preview) : booking
    if (!warning) return outcome
    return outcome.dryRun ? { ...outcome, preview: { ...outcome.preview, warnings: [warning] } } : { ...outcome, warnings: [...(outcome.warnings ?? []), warning] }
  },
})
