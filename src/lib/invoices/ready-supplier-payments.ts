/**
 * Att bokföra's ready-made supplier payments for an agent: the open bank rows
 * that pay a supplier invoice exactly, as Accounted itself proposed it,
 * matched under one approval. The operation
 * supplier-invoices.match-ready-payments (lib/operations/supplier-ready-payments.ts),
 * which gnubok_match_ready_supplier_payments is generated from.
 *
 * Before it an agent could book a supplier payment from a bank row only with
 * gnubok_match_batch_allocate, one row per proposal and high risk each, so an
 * accounting firm's agent matching a month of supplier payments that
 * Accounted had already proposed to the öre left one proposal and one
 * approval per row. In the app, Att bokföra's "färdigt förslag: matcha" does
 * the same rows in one press.
 *
 * Which rows: the same selection as that press, nothing looser
 * (lib/transactions/ready-matches.ts, selectReadyMatches and
 * applyReadyMatchChecks), on the same reads made here on the server: the open
 * bank rows (open_bank_rows), the supplier invoice each one points at, read
 * again (an invoice still owed, in the company), and the payment orders the
 * bank holds for those invoices (checkBankHeldPayments, via bank_row). A row
 * is ready when the payment is to the öre what the invoice still owes in its
 * own currency, no other open row points at the same invoice, and the bank
 * holds no payment order for it. A customer invoice the row also points at
 * comes first, as on the row. Everything else is left out with the reason:
 * a part payment, an excess, another currency, two rows for one invoice, a
 * bank-held payment, a pointer gone stale, a check that could not run. Those
 * stay with the row's own match dialog, and a payment split over several
 * invoices stays gnubok_match_batch_allocate, one proposal per row.
 *
 * Booking: each pair through bookSupplierBankMatch, the booking behind the
 * row's own match door (POST /api/transactions/[id]/match-supplier-invoice)
 * and its v1 twin, with that door's own refusals first, one pair after the
 * other, oldest bank row first. A pair that is refused or fails never stops
 * the others and never undoes the ones before it.
 *
 * The dry run (the staging preview) books nothing and names the pairs; the
 * staging pins exactly those (`matches`). At approval the selection is made
 * again on fresh reads and only a pinned pair that is still ready with the
 * same invoice is booked: a row matched elsewhere, an invoice paid in part
 * or a payment order the bank came to hold since is left out on its row.
 */
import { MATCHABLE_INVOICE_STATUSES, MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { ToBookBankRow } from '@/lib/bookkeeping/to-book'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { bookSupplierBankMatch } from '@/lib/invoices/book-supplier-bank-match'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { checkBankHeldPayments } from '@/lib/payments/orders/signed-payment'
import { createStartBudget } from '@/lib/pending-operations/bulk-commit-budget'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import {
  applyReadyMatchChecks,
  selectReadyMatches,
  type ReadyCounterpartInvoice,
  type ReadyMatch,
  type ReadyMatchLeftOut,
} from '@/lib/transactions/ready-matches'
import { planRegistrationsBeforeBatchSettlement } from '@/lib/supplier-invoices/registration-first'
import type { SupplierInvoice } from '@/types'

type Ctx = Pick<OperationContext, 'supabase' | 'companyId' | 'userId' | 'log'>

/**
 * Pairs per approval. Each is a booking of its own (a payment verifikat, and
 * under defer_invoice_booking the registration first), so one approval stays
 * well inside the time an approval request has.
 */
export const READY_SUPPLIER_PAYMENTS_MAX = 50

/**
 * How long one approval keeps starting bookings. The bulk approval leaves 120 s
 * for the last proposal it starts (lib/pending-operations/bulk-commit-budget.ts),
 * and this one also reads the selection before and books its last pair after;
 * a pair not started in time is answered not_started and is staged again.
 */
const START_BUDGET_MS = 60_000

/**
 * Rows left out that an answer lists, after the pairs: with no rows named,
 * every open row with a supplier proposal is asked about, and the count says
 * how many there were in all.
 */
const LEFT_OUT_LISTED_MAX = 100

/**
 * What became of a bank row:
 *   - match / matched: the dry run's pair, and the booked one;
 *   - left_out: not a ready match (code: the reason, below);
 *   - refused: the match door refused it (code: its structured error code);
 *   - failed: the booking did not answer; the row stays open;
 *   - not_started: the approval ran out of time before this pair; stage again.
 * Left-out codes: not_ready (the row has no supplier proposal, or is not
 * open), stale, amount_differs, shared, held_payment, unchecked, changed (the
 * pinned invoice is no longer the row's ready match), over_limit (beyond
 * READY_SUPPLIER_PAYMENTS_MAX in this call).
 */
export const READY_SUPPLIER_PAYMENT_OUTCOMES = ['match', 'matched', 'left_out', 'refused', 'failed', 'not_started'] as const
export type ReadySupplierPaymentOutcome = (typeof READY_SUPPLIER_PAYMENT_OUTCOMES)[number]

export interface ReadySupplierPaymentRow {
  transaction_id: string
  date: string | null
  description: string | null
  amount: number | null
  currency: string | null
  supplier_invoice_id: string | null
  supplier_name: string | null
  supplier_invoice_number: string | null
  outcome: ReadySupplierPaymentOutcome
  code: string | null
  journal_entry_id: string | null
  /**
   * Dry run only: what the invoice's registration verifikat debits, when the
   * approval books it before the payment (defer_invoice_booking). Null on
   * every pair when the registrations could not be worked out.
   */
  registration_total_sek?: number | null
}

export interface ReadySupplierPaymentsResult {
  matched_count: number
  skipped_count: number
  payments: ReadySupplierPaymentRow[]
}

export interface ReadySupplierPaymentsRequest {
  /** Only these bank rows; all open rows otherwise. */
  transaction_ids?: readonly string[]
  /** The pairs the staging pinned: only these, and only while each is still the row's ready match. */
  matches?: ReadonlyArray<{ transaction_id: string; supplier_invoice_id: string }>
}

// One literal, so the client reads the row type from it.
const OPEN_ROW_COLUMNS =
  'id, date, description, merchant_name, amount, currency, cash_account_id, document_id, journal_entry_id, is_ignored, invoice_id, supplier_invoice_id, potential_invoice_id, potential_supplier_invoice_id, potential_journal_entry_id, potential_match_confidence'

interface OpenRow extends ToBookBankRow {
  merchant_name: string | null
}

interface CounterpartRead {
  id: string
  number: string | null
  date: string | null
  remaining_amount: number | string
  currency: string
  party: { name?: string | null } | null
}

function counterpart(row: CounterpartRead): ReadyCounterpartInvoice {
  return {
    id: row.id,
    number: row.number,
    counterparty: row.party?.name ?? null,
    date: row.date,
    remaining: Number(row.remaining_amount),
    currency: row.currency,
  }
}

type Read<T> = { ok: true; value: T } | { ok: false; error: unknown }

/**
 * Att bokföra's selection of the open rows that point at a supplier invoice:
 * the ready pairs, oldest bank row first, and every other such row with the
 * reason it is left out.
 */
async function selectReadySupplierPayments(
  { supabase, companyId, log }: Pick<Ctx, 'supabase' | 'companyId' | 'log'>,
): Promise<
  Read<{ rows: Map<string, OpenRow>; ready: ReadyMatch[]; leftOut: Map<string, ReadyMatchLeftOut>; heldUnread: boolean }>
> {
  let rows: OpenRow[]
  try {
    rows = await fetchAllRows<OpenRow>(({ from, to }) =>
      supabase
        .from('open_bank_rows')
        .select(OPEN_ROW_COLUMNS)
        .eq('company_id', companyId)
        .not('potential_supplier_invoice_id', 'is', null)
        .order('date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (error) {
    return { ok: false, error }
  }

  // A row already matched to an invoice is not suggested one again (as on the row).
  const customerIds = [...new Set(rows.flatMap((r) => (!r.invoice_id && r.potential_invoice_id ? [r.potential_invoice_id] : [])))]
  const supplierIds = [
    ...new Set(rows.flatMap((r) => (!r.supplier_invoice_id && r.potential_supplier_invoice_id ? [r.potential_supplier_invoice_id] : []))),
  ]
  // The pointers are never revisited once written: only an invoice still owed counts (fetchPotentialMatches).
  const [customers, suppliers] = await Promise.all([
    readInSlices<CounterpartRead>(customerIds, (slice) =>
      supabase
        .from('invoices')
        .select('id, number:invoice_number, date:invoice_date, remaining_amount, currency, party:customers(name)')
        .eq('company_id', companyId)
        .in('id', slice)
        .in('status', [...MATCHABLE_INVOICE_STATUSES])
        .gt('remaining_amount', 0),
    ),
    readInSlices<CounterpartRead>(supplierIds, (slice) =>
      supabase
        .from('supplier_invoices')
        .select('id, number:supplier_invoice_number, date:invoice_date, remaining_amount, currency, party:suppliers(name)')
        .eq('company_id', companyId)
        .in('id', slice)
        .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
        .gt('remaining_amount', 0),
    ),
  ])
  if (customers.error) return { ok: false, error: customers.error }
  if (suppliers.error) return { ok: false, error: suppliers.error }

  const invoices = new Map(customers.data.map((i) => [i.id, counterpart(i)]))
  const supplierInvoices = new Map(suppliers.data.map((i) => [i.id, counterpart(i)]))
  const found = {
    invoices: new Map<string, { number: string | null }>(),
    supplierInvoices: new Map<string, { number: string | null }>(),
  }
  for (const row of rows) {
    const invoice = !row.invoice_id && row.potential_invoice_id ? invoices.get(row.potential_invoice_id) : undefined
    if (invoice) found.invoices.set(row.id, { number: invoice.number })
    const supplier = !row.supplier_invoice_id && row.potential_supplier_invoice_id ? supplierInvoices.get(row.potential_supplier_invoice_id) : undefined
    if (supplier) found.supplierInvoices.set(row.id, { number: supplier.number })
  }

  const selection = selectReadyMatches(rows, found, { invoices, supplierInvoices, vouchers: new Map() })
  // Only the supplier payments: a customer invoice a row shows first is the row's own match.
  const candidates = selection.ready.filter((m) => m.kind === 'supplier_invoice')
  const held = await checkBankHeldPayments(
    supabase,
    companyId,
    candidates.map((m) => m.counterpartId),
    'bank_row',
  )
  // Its rows are left out (unchecked), as in the app: never booked past a payment the bank may still make.
  if (held.failed) log.warn('ready supplier payments: bank payment orders could not be read', { error: held.error })
  const checked = applyReadyMatchChecks(
    { ready: candidates, leftOut: selection.leftOut },
    {
      bankHeldSupplierInvoices: held.failed ? null : new Set(held.payments.map((p) => p.supplier_invoice_id)),
      // Asked only of a verifikat proposal, and there is none here.
      voucherHolders: new Map(),
      voucherLines: [],
      cashAccounts: [],
    },
  )
  // Oldest bank row first, as the bank paid them.
  const ready = [...checked.ready].sort((a, b) => (a.date === b.date ? (a.transactionId < b.transactionId ? -1 : 1) : a.date < b.date ? -1 : 1))
  return {
    ok: true,
    value: {
      rows: new Map(rows.map((r) => [r.id, r])),
      ready,
      leftOut: new Map(checked.leftOut.map((l) => [l.transactionId, l.reason])),
      heldUnread: held.failed,
    },
  }
}

function rowOf(row: OpenRow | undefined, id: string, match: ReadyMatch | undefined): ReadySupplierPaymentRow {
  return {
    transaction_id: id,
    date: row?.date ?? null,
    description: row ? row.merchant_name || row.description : null,
    amount: row ? Number(row.amount) : null,
    currency: row ? (row.currency ?? 'SEK') : null,
    supplier_invoice_id: match?.counterpartId ?? row?.potential_supplier_invoice_id ?? null,
    supplier_name: match?.counterparty ?? null,
    supplier_invoice_number: match?.reference ?? null,
    outcome: 'left_out',
    code: null,
    journal_entry_id: null,
  }
}

/** One pair through the row's own match door: its refusals, then bookSupplierBankMatch. */
type PairOutcome = { ok: true; journalEntryId: string; warnings: OperationWarning[] } | { ok: false; code: string; failed?: true; error?: unknown }

async function bookPair(ctx: Ctx, match: ReadyMatch): Promise<PairOutcome> {
  const { supabase, companyId, userId, log } = ctx
  const pairLog = log.child({ transactionId: match.transactionId, supplierInvoiceId: match.counterpartId })
  const { data: transaction, error: txError } = await supabase
    .from('transactions')
    .select('*')
    .eq('id', match.transactionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (txError) return { ok: false, code: 'UNKNOWN_ERROR', failed: true }
  if (!transaction) return { ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' }
  if (Number(transaction.amount) >= 0) return { ok: false, code: 'MATCH_SI_NOT_EXPENSE' }
  if (transaction.supplier_invoice_id) return { ok: false, code: 'MATCH_SI_TX_ALREADY_LINKED' }

  const { data: invoice, error: invoiceError } = await supabase
    .from('supplier_invoices')
    .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
    .eq('id', match.counterpartId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (invoiceError) return { ok: false, code: 'UNKNOWN_ERROR', failed: true }
  if (!invoice) return { ok: false, code: 'MATCH_SI_NOT_FOUND' }
  if (invoice.status === 'paid' || invoice.status === 'credited') return { ok: false, code: 'MATCH_SI_ALREADY_PAID' }

  // As a person confirming the suggestion on the row: the approval is theirs.
  const outcome = await bookSupplierBankMatch(supabase, {
    transaction,
    invoice: invoice as SupplierInvoice,
    userId,
    companyId,
    log: pairLog,
    match: { action: 'matched', method: 'manual_confirm', confidence: 1.0 },
    linkBasis: { basis: 'user_confirmed' },
  })
  if (outcome.ok) return { ok: true, journalEntryId: outcome.journalEntryId, warnings: outcome.warnings }
  // An error beside the code (a review rule, an account missing from the
  // chart, a write that threw), or a code the registry answers with a 5xx (a
  // read or a write that did not answer, which the door undid), is a failure,
  // not the door's judgment on the pair.
  if (outcome.error !== undefined || (getErrorEntry(outcome.code)?.httpStatus ?? 500) >= 500) {
    pairLog.error('ready supplier payment: booking failed', outcome.error, { code: outcome.code })
    return { ok: false, code: outcome.code, failed: true, ...(outcome.error !== undefined ? { error: outcome.error } : {}) }
  }
  return { ok: false, code: outcome.code }
}

/**
 * What each registration the approval books first debits, per supplier
 * invoice, from the Bokför step's own dry run; null when one of them could
 * not be worked out. The payment verifikat alone does not say what is booked:
 * an invoice with omvänd betalningsskyldighet debits its moms on top.
 */
async function registrationTotals(ctx: Ctx, matches: readonly ReadyMatch[]): Promise<Map<string, number> | null> {
  const planned = await planRegistrationsBeforeBatchSettlement(
    ctx,
    matches.map((m) => m.counterpartId),
    { settlementDate: async () => null },
  )
  return planned.ok ? new Map(planned.plans.map((plan) => [plan.supplierInvoiceId, plan.entry.total_debit])) : null
}

/**
 * A read before any write failed at approval: nothing was booked, so the
 * proposal goes back to pending and the same approval can be given again.
 */
const readFailedAtApproval = { ok: false, code: 'UNKNOWN_ERROR', returnToPending: true } as const

export async function matchReadySupplierPayments(
  ctx: Ctx,
  request: ReadySupplierPaymentsRequest,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<ReadySupplierPaymentsResult>> {
  const { log } = ctx
  const selected = await selectReadySupplierPayments(ctx)
  if (!selected.ok) {
    if (dryRun) return { ok: false, code: 'UNKNOWN_ERROR', error: selected.error }
    log.error('ready supplier payments: the selection could not be read at approval', selected.error)
    return readFailedAtApproval
  }
  const { rows, ready, leftOut, heldUnread } = selected.value
  // At approval every pair would be left out unchecked, and the approver told
  // that no row has a ready proposal: the read failed, not the proposal.
  if (heldUnread && !dryRun) return readFailedAtApproval
  const readyByRow = new Map(ready.map((m) => [m.transactionId, m]))

  // The rows asked about: the pinned pairs, the named rows, or every row with a proposal.
  const pinned = request.matches ? new Map(request.matches.map((m) => [m.transaction_id, m.supplier_invoice_id])) : null
  const named = request.transaction_ids ? new Set(request.transaction_ids) : null
  const asked = (pinned ? [...pinned.keys()] : named ? [...named] : [...rows.keys()]).filter((id) => !named || named.has(id))
  const askedSet = new Set(asked)
  // The ready rows first, oldest bank row first (the order they are booked in, and
  // the ones a cap keeps), then the rest as asked.
  const ordered = [
    ...ready.filter((m) => askedSet.has(m.transactionId)).map((m) => m.transactionId),
    ...asked.filter((id) => !readyByRow.has(id)),
  ]

  const answers = new Map<string, ReadySupplierPaymentRow>()
  const toBook: ReadyMatch[] = []
  for (const id of ordered) {
    const match = readyByRow.get(id)
    const row = rowOf(rows.get(id), id, match)
    if (!match) {
      answers.set(id, { ...row, code: leftOut.get(id) ?? 'not_ready' })
      continue
    }
    if (pinned && pinned.get(id) !== match.counterpartId) {
      answers.set(id, { ...row, supplier_invoice_id: pinned.get(id) ?? null, supplier_name: null, supplier_invoice_number: null, code: 'changed' })
      continue
    }
    if (toBook.length >= READY_SUPPLIER_PAYMENTS_MAX) {
      answers.set(id, { ...row, code: 'over_limit' })
      continue
    }
    toBook.push(match)
    answers.set(id, { ...row, outcome: 'match' })
  }
  // In booking order, then the rows left out (the first LEFT_OUT_LISTED_MAX).
  const booking = new Set(toBook.map((m) => m.transactionId))
  const notBooking = ordered.filter((id) => !booking.has(id))
  const order = [...booking, ...notBooking.slice(0, LEFT_OUT_LISTED_MAX)]

  if (toBook.length === 0) {
    return { ok: false, code: 'SUPPLIER_READY_PAYMENTS_NONE', details: { payments: order.map((id) => answers.get(id)!) } }
  }

  if (dryRun) {
    const registrations = await registrationTotals(ctx, toBook)
    for (const { transactionId, counterpartId } of toBook) {
      const total = registrations ? registrations.get(counterpartId) : null
      if (total !== undefined) answers.set(transactionId, { ...answers.get(transactionId)!, registration_total_sek: total })
    }
    return {
      ok: true,
      dryRun: true,
      preview: {
        match_count: toBook.length,
        ...(notBooking.length > 0 ? { skip_count: notBooking.length } : {}),
        payments: order.map((id) => answers.get(id)!),
      },
    }
  }

  const budget = createStartBudget(START_BUDGET_MS)
  let matched = 0
  // One of a kind: ten pairs with the same thing left undone say it once.
  const warnings = new Map<string, OperationWarning>()
  const refusals: Extract<PairOutcome, { ok: false }>[] = []
  for (const match of toBook) {
    const answer = answers.get(match.transactionId)!
    if (!budget.tryStart()) {
      answers.set(match.transactionId, { ...answer, outcome: 'not_started' })
      continue
    }
    try {
      const booked = await bookPair(ctx, match)
      if (booked.ok) {
        matched += 1
        for (const warning of booked.warnings) warnings.set(warning.message_sv, warning)
        answers.set(match.transactionId, { ...answer, outcome: 'matched', journal_entry_id: booked.journalEntryId })
      } else {
        refusals.push(booked)
        answers.set(match.transactionId, { ...answer, outcome: booked.failed ? 'failed' : 'refused', code: booked.code })
      }
    } catch (error) {
      log.error('ready supplier payment: booking threw', error, { transactionId: match.transactionId })
      refusals.push({ ok: false, code: 'UNKNOWN_ERROR', failed: true, error })
      answers.set(match.transactionId, { ...answer, outcome: 'failed', code: 'UNKNOWN_ERROR' })
    }
  }

  const payments = order.map((id) => answers.get(id)!)
  // Nothing booked. A pair that failed decides before one the door refused,
  // whichever came first: an error is handed on, so a review rule or an
  // account missing from the chart hands the proposal back to pending
  // (lib/pending-operations/commit.ts) as it does a single match; a read or a
  // write that did not answer, undone by the door, gives it back too. Only
  // when the door refused every pair is the proposal answered as refused.
  if (matched === 0 && refusals.length > 0) {
    const withError = refusals.find((r) => r.error !== undefined)
    if (withError) return { ok: false, code: withError.code, error: withError.error }
    const failed = refusals.find((r) => r.failed)
    if (failed) return { ok: false, code: failed.code, details: { payments }, returnToPending: true }
    return { ok: false, code: refusals[0].code, details: { payments } }
  }
  return {
    ok: true,
    data: { matched_count: matched, skipped_count: toBook.length - matched + notBooking.length, payments },
    ...(warnings.size > 0 ? { warnings: [...warnings.values()] } : {}),
  }
}
