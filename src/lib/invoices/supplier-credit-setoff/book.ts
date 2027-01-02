/**
 * Set a supplier's credit off against the same supplier's open invoices.
 *
 * The credit is a supplier invoice below zero, registered on its own (Dr 2440
 * / Cr cost and ingående moms); Kreditera (lib/supplier-invoices/credit.ts) credits one whole
 * registered invoice and settles it at once, so a partial credit, or a credit
 * of an invoice from before the SIE import, comes in this way instead. Until
 * here it could only be settled by a verifikat made by hand.
 *
 * Nothing new is written to settle it: one verifikat on leverantörsskulder
 * (2440 debited for each invoice, credited for the credit, so the account
 * does not move), with each side linked to it as any supplier invoice is
 * linked to a verifikat. The verifikat and every link are one database
 * transaction (commit_supplier_credit_setoff, migration 20261228112000), so
 * a credit is never used up while an invoice it paid stays open. No moms: the
 * registration of the credit booked it. The verifikat is a samlingsverifikat (supplier_invoice_paid with
 * no source_id), so its storno puts every invoice and the credit back
 * (lib/bookkeeping/payment-sync.ts).
 *
 * The rules are ./plan.ts's. The app's button and an agent's proposal
 * (gnubok_set_off_supplier_credit) book through here; the proposal is staged
 * with previewCreditSetoff, which asks the same rules and writes nothing.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { invoiceBookingMoment } from '@/lib/bookkeeping/booking-mode'
import { checkBookingPeriod, fiscalPeriodForBooking } from '@/lib/bookkeeping/booking-period'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { coerceDimensionsBag } from '@/lib/bookkeeping/dimension-resolver'
import { assertEntryLinesPostable, type SupplierCreditSetoffCommit } from '@/lib/bookkeeping/engine'
import { toEntryPreview } from '@/lib/bookkeeping/entry-preview'
import { failedBeforeDraft, isBookkeepingError } from '@/lib/bookkeeping/errors'
import { MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { FiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { supplierInvoicePaymentBusinessEvent } from '@/lib/bookkeeping/supplier-invoice-business-events'
import { buildSupplierDescription, supplierInvoiceReference } from '@/lib/bookkeeping/supplier-invoice-description'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { paymentInFlightSupplierInvoiceIds } from '@/lib/invoices/counterparty-setoff/state'
import { afterSupplierInvoiceLinked } from '@/lib/invoices/supplier-voucher-matching'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { postingPort } from '@/lib/posting/port'
import { ORE_TOLERANCE, roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput, SupplierInvoice } from '@/types'
import {
  creditSetoffIneligibility,
  isStandaloneSupplierCredit,
  planCreditSetoff,
  type CreditSetoffAllocation,
  type CreditSetoffFacts,
  type CreditSetoffPlan,
  type CreditSetoffReason,
} from './plan'

/** How many of the supplier's open invoices the dialog offers, oldest due first. */
export const OFFERED_INVOICES_MAX = 200

type CreditSetoffRow = Pick<
  SupplierInvoice,
  | 'id'
  | 'supplier_id'
  | 'supplier_invoice_number'
  | 'arrival_number'
  | 'status'
  | 'is_credit_note'
  | 'currency'
  | 'total'
  | 'remaining_amount'
  | 'invoice_date'
  | 'due_date'
  | 'registration_journal_entry_id'
  | 'bank_entered_at'
  | 'default_dimensions'
  | 'vat_amount_sek'
  | 'vat_treatment'
>

export interface CreditSetoffInvoiceView {
  supplier_invoice_id: string
  number: string | null
  arrival_number: number | null
  invoice_date: string
  due_date: string | null
  /** What is left to settle, above zero on the credit too. */
  remaining_amount: number
  /** Why it cannot take part; null when it can. */
  ineligible_reason: CreditSetoffReason | null
}

export interface CreditSetoffView {
  credit: CreditSetoffInvoiceView
  invoices: CreditSetoffInvoiceView[]
}

export interface BookCreditSetoffInput {
  creditId: string
  allocations: readonly CreditSetoffAllocation[]
  /** The verifikat date; today in Sweden when omitted. */
  setoffDate?: string | null
  /** The fingerprint of the preview a proposal was approved on. Refused when it no longer holds. */
  expectedFingerprint?: string | null
}

export interface CreditSetoffBooked {
  journal_entry_id: string
  voucher_series: string
  voucher_number: number
  setoff_date: string
  amount: number
  credit: { supplier_invoice_id: string; status: string; remaining_amount: number }
  invoices: Array<{ supplier_invoice_id: string; amount: number; status: string; remaining_amount: number }>
}

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

async function readSupplierInvoices(
  supabase: SupabaseClient,
  companyId: string,
  ids: readonly string[],
): Promise<{ rows: CreditSetoffRow[]; error: unknown }> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select(
      'id, supplier_id, supplier_invoice_number, arrival_number, status, is_credit_note, currency, total, remaining_amount, invoice_date, due_date, registration_journal_entry_id, bank_entered_at, default_dimensions, vat_amount_sek, vat_treatment',
    )
    .eq('company_id', companyId)
    .in('id', [...ids])
  return { rows: (data ?? []) as unknown as CreditSetoffRow[], error }
}

/**
 * Whether a credit note is worth registering on its own: a kontantmetod
 * company books it only when the money moves, and the set-off is in kronor,
 * so there its verifikat is still made by hand.
 */
export function takesOwnCredit(currency: string | null, settings: Parameters<typeof invoiceBookingMoment>[0]): boolean {
  return isLedgerCurrency(currency) && invoiceBookingMoment(settings) !== 'payment'
}

/** takesOwnCredit for a credit note in the inbox. Unreadable settings offer nothing. */
export async function canRegisterOwnCredit(
  supabase: SupabaseClient,
  companyId: string,
  reading: Record<string, unknown> | null,
): Promise<boolean> {
  const read = (reading?.invoice as { currency?: unknown } | null | undefined)?.currency
  const currency = typeof read === 'string' ? read : null
  if (!isLedgerCurrency(currency)) return false
  const { data: settings, error } = await supabase
    .from('company_settings')
    .select('accounting_method, defer_invoice_booking')
    .eq('company_id', companyId)
    .maybeSingle()
  return !error && takesOwnCredit(currency, settings)
}

interface Registration {
  id: string
  entry_date: string
  source_type: string | null
  status: string
}

/** The verifikat the rows' registration links name, by id. */
async function readRegistrations(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly CreditSetoffRow[],
): Promise<Map<string, Registration>> {
  const ids = rows.map((row) => row.registration_journal_entry_id).filter((id): id is string => !!id)
  if (ids.length === 0) return new Map()
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, entry_date, source_type, status')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw error
  return new Map(((data ?? []) as Registration[]).map((entry) => [entry.id, entry]))
}

/**
 * The first day the invoice can be settled. Carried over a year end under
 * kontantmetoden it stood unpaid on the carry's date, which the database
 * holds payment rows to (guard_kontantmetod_carried_payment_row).
 */
function settleableFrom(row: CreditSetoffRow, registration: Registration | undefined): string {
  return registration?.source_type === 'year_end' ? addDaysIso(registration.entry_date, 1) : row.invoice_date
}

/** The rows as the rules read them: booked in this company's accounting method, no payment on its way. */
async function toFacts(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly CreditSetoffRow[],
): Promise<CreditSetoffFacts[]> {
  const { data: settings, error } = await supabase
    .from('company_settings')
    .select('accounting_method, defer_invoice_booking')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw error
  // A missing registration link means unbooked only where the company books
  // in a separate step or at payment. A company that books at registration
  // has invoices without one whose registration came with an imported journal.
  const bookedAtRegistration = invoiceBookingMoment(settings) === 'issue'
  const inFlight = await paymentInFlightSupplierInvoiceIds(supabase, companyId, rows)
  const registrations = await readRegistrations(supabase, companyId, rows)
  return rows.map((row) => {
    const registration = registrations.get(row.registration_journal_entry_id ?? '')
    return {
      id: row.id,
      supplierId: row.supplier_id,
      number: row.supplier_invoice_number,
      arrivalNumber: row.arrival_number,
      status: row.status,
      isCreditNote: !!row.is_credit_note,
      currency: row.currency,
      total: Number(row.total),
      remaining: Number(row.remaining_amount),
      invoiceDate: row.invoice_date,
      settleableFrom: settleableFrom(row, registration),
      dueDate: row.due_date,
      // A reversed registration took the skuld off 2440 again.
      booked: registration?.status !== 'reversed' && (!!row.registration_journal_entry_id || bookedAtRegistration),
      paymentInFlight: inFlight.has(row.id),
    }
  })
}

function toView(facts: CreditSetoffFacts): CreditSetoffInvoiceView {
  return {
    supplier_invoice_id: facts.id,
    number: facts.number,
    arrival_number: facts.arrivalNumber,
    invoice_date: facts.invoiceDate,
    due_date: facts.dueDate,
    remaining_amount: Math.abs(facts.remaining),
    ineligible_reason: creditSetoffIneligibility(facts),
  }
}

/** A read that failed before anything was written: a proposal keeps waiting. */
function failed(error: unknown): Refusal {
  return { ok: false, code: 'UNKNOWN_ERROR', error, returnToPending: true }
}

/** The credit and the supplier's open invoices it can be set off against. Reads only. */
export async function readCreditSetoff(
  ctx: OperationContext,
  creditId: string,
): Promise<{ ok: true; data: CreditSetoffView } | Refusal> {
  const { supabase, companyId } = ctx
  const read = await readSupplierInvoices(supabase, companyId, [creditId])
  if (read.error) return failed(read.error)
  const credit = read.rows[0]
  if (!credit) return { ok: false, code: 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND' }
  if (!isStandaloneSupplierCredit(credit)) return { ok: false, code: 'SI_SETOFF_NOT_A_CREDIT' }

  const { data: open, error } = await supabase
    .from('supplier_invoices')
    .select('id')
    .eq('company_id', companyId)
    .eq('supplier_id', credit.supplier_id)
    .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
    .gt('total', 0)
    .gt('remaining_amount', 0)
    .order('due_date', { ascending: true })
    .order('id', { ascending: true })
    .limit(OFFERED_INVOICES_MAX)
  if (error) return failed(error)
  const ids = ((open ?? []) as Array<{ id: string }>).map((row) => row.id)
  const invoices = ids.length > 0 ? await readSupplierInvoices(supabase, companyId, ids) : { rows: [], error: null }
  if (invoices.error) return failed(invoices.error)

  try {
    const facts = await toFacts(supabase, companyId, [credit, ...invoices.rows])
    const byId = new Map(facts.map((f) => [f.id, f]))
    return {
      ok: true,
      data: {
        credit: toView(byId.get(credit.id)!),
        invoices: ids
          .map((id) => byId.get(id))
          .filter((f): f is CreditSetoffFacts => !!f && !f.isCreditNote)
          .map(toView),
      },
    }
  } catch (err) {
    return failed(err)
  }
}

function setoffEntryInput(
  plan: CreditSetoffPlan,
  rows: ReadonlyMap<string, CreditSetoffRow>,
  fiscalPeriodId: string,
  supplierName: string | undefined,
): CreateJournalEntryInput {
  const payable = resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable')
  const line = (facts: CreditSetoffFacts, side: { debit: number; credit: number }, prefix: string): CreateJournalEntryLineInput => {
    const dimensions = coerceDimensionsBag(rows.get(facts.id)?.default_dimensions)
    return {
      account_number: payable,
      debit_amount: side.debit,
      credit_amount: side.credit,
      line_description: buildSupplierDescription(prefix, supplierInvoiceReference(facts.number, facts.arrivalNumber), supplierName),
      ...(dimensions ? { dimensions: { ...dimensions } } : {}),
    }
  }
  return {
    fiscal_period_id: fiscalPeriodId,
    entry_date: plan.setoffDate,
    description: buildSupplierDescription(
      'Kvittning kreditfaktura',
      supplierInvoiceReference(plan.credit.number, plan.credit.arrivalNumber),
      supplierName,
    ),
    source_type: 'supplier_invoice_paid',
    lines: [
      ...plan.settled.map(({ invoice, amount }) => line(invoice, { debit: amount, credit: 0 }, 'Leverantörsfaktura')),
      line(plan.credit, { debit: 0, credit: plan.total }, 'Kreditfaktura'),
    ],
  }
}

interface PreparedSetoff {
  credit: CreditSetoffRow
  rows: ReadonlyMap<string, CreditSetoffRow>
  plan: CreditSetoffPlan
  supplierName: string | undefined
  /** Without a fiscal_period_id ('') when the set-off opens its year. */
  entryInput: CreateJournalEntryInput
  opensFiscalYear: FiscalYearRange | undefined
  fingerprint: string
}

/**
 * What the approver is shown and the approval must still find: the verifikat,
 * and what is left of the credit and of each invoice. Without what is left,
 * the same set-off made in the app or staged twice would be booked again
 * while the credit has room for it. An attest in between changes nothing here,
 * and the year has no say: one the set-off opens may have been opened since.
 */
function setoffFingerprint(plan: CreditSetoffPlan, entryInput: CreateJournalEntryInput): string {
  const left = [plan.credit, ...plan.settled.map((s) => s.invoice)].map((facts) => [facts.id, facts.remaining])
  return createHash('sha256').update(JSON.stringify([left, { ...entryInput, fiscal_period_id: undefined }]), 'utf8').digest('hex')
}

/**
 * What a link leaves of an amount still open, to the öre as the database
 * works it out (link_supplier_invoice_to_voucher). Rounded before it is
 * subtracted from: an old remainder that ends in half an öre would otherwise
 * land one öre beside what the database leaves, which reads as a change.
 */
function leftAfter(open: number, amount: number): number {
  return roundOre(roundOre(open) - amount)
}

/** The set-off as the booking posts it, every rule asked first. Reads only. */
async function prepareCreditSetoff(
  ctx: OperationContext,
  input: BookCreditSetoffInput,
): Promise<{ ok: true; prepared: PreparedSetoff } | Refusal> {
  const { supabase, companyId } = ctx
  const read = await readSupplierInvoices(supabase, companyId, [
    ...new Set([input.creditId, ...input.allocations.map((a) => a.supplierInvoiceId)]),
  ])
  if (read.error) return failed(read.error)
  const rows = new Map(read.rows.map((row) => [row.id, row]))
  const credit = rows.get(input.creditId)
  if (!credit) return { ok: false, code: 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND' }

  let facts: CreditSetoffFacts[]
  try {
    facts = await toFacts(supabase, companyId, read.rows)
  } catch (err) {
    return failed(err)
  }
  const today = todayIsoStockholm()
  const planned = planCreditSetoff({
    credit: facts.find((f) => f.id === credit.id)!,
    invoices: facts.filter((f) => f.id !== credit.id),
    allocations: input.allocations,
    setoffDate: input.setoffDate ?? today,
    today,
  })
  if (!planned.ok) return planned
  const { plan } = planned

  // A payment of one of them that the books already hold: the set-off would
  // settle the same skuld a second time.
  try {
    const standing = await unlinkedVerifikatRefusal(supabase, companyId, [...rows.keys()], 'supplier_payment')
    if (standing) return { ok: false, code: standing.code, details: { ...standing.details } }
  } catch (err) {
    return failed(err)
  }

  const lock = await checkBookingPeriod(supabase, companyId, plan.setoffDate)
  if (lock.reason === 'lookup_failed') return failed(new Error('the period lock could not be read'))
  if (lock.locked) {
    return { ok: false, code: 'SETOFF_PERIOD_LOCKED', details: { setoff_date: plan.setoffDate, reason: lock.reason } }
  }
  if (!lock.fiscal_period_id && !lock.opens_fiscal_year) return noFiscalYear(plan)

  // The name goes into the text of a verifikat that cannot be changed after it is posted.
  const { data: supplier, error: supplierError } = await supabase
    .from('suppliers')
    .select('name')
    .eq('company_id', companyId)
    .eq('id', credit.supplier_id)
    .maybeSingle()
  if (supplierError) return failed(supplierError)

  const supplierName = (supplier as { name: string } | null)?.name
  const entryInput = setoffEntryInput(plan, rows, lock.fiscal_period_id ?? '', supplierName)
  try {
    // What the generic commit refuses for, asked before the draft: the SQL
    // function that posts it knows no dimension rules.
    await assertEntryLinesPostable(supabase, companyId, entryInput)
  } catch (err) {
    // A rule that refuses the lines is a typed error; rules that could not be read are not.
    return isBookkeepingError(err) ? bookingFailed(ctx, credit.id, err) : failed(err)
  }
  const fingerprint = setoffFingerprint(plan, entryInput)
  if (input.expectedFingerprint && input.expectedFingerprint !== fingerprint) {
    return { ok: false, code: 'SI_SETOFF_PROPOSAL_CHANGED', details: { supplier_invoice_id: credit.id } }
  }
  return { ok: true, prepared: { credit, rows, plan, supplierName, entryInput, opensFiscalYear: lock.opens_fiscal_year, fingerprint } }
}

function noFiscalYear(plan: CreditSetoffPlan): Refusal {
  return { ok: false, code: 'SETOFF_NO_FISCAL_PERIOD', details: { setoff_date: plan.setoffDate } }
}

function bookingFailed({ log }: OperationContext, creditId: string, err: unknown): Refusal {
  log.error('supplier credit set-off: the verifikat was refused', err as Error, { supplierInvoiceId: creditId })
  return { ok: false, code: 'SETOFF_BOOKING_FAILED', error: err }
}

/**
 * What bookCreditSetoff would post, for a proposal: the verifikat, and what
 * is left of the credit and of each invoice after it. Writes nothing.
 */
export async function previewCreditSetoff(
  ctx: OperationContext,
  input: BookCreditSetoffInput,
): Promise<{ ok: true; dryRun: true; preview: Record<string, unknown> } | Refusal> {
  const outcome = await prepareCreditSetoff(ctx, input)
  if (!outcome.ok) return outcome
  const { credit, plan, supplierName, entryInput, opensFiscalYear, fingerprint } = outcome.prepared
  return {
    ok: true,
    dryRun: true,
    preview: {
      supplier_invoice_id: credit.id,
      supplier_invoice_number: credit.supplier_invoice_number,
      arrival_number: credit.arrival_number,
      supplier_name: supplierName ?? null,
      currency: credit.currency,
      setoff_date: plan.setoffDate,
      amount: plan.total,
      // The card states texts, not lists of objects: each invoice with its amount.
      set_off_against: plan.settled.map(
        ({ invoice, amount }) => `${supplierInvoiceReference(invoice.number, invoice.arrivalNumber)}: ${formatCurrency(amount)}`,
      ),
      credit_remaining_after: leftAfter(-plan.credit.remaining, plan.total),
      invoices: plan.settled.map(({ invoice, amount }) => ({
        supplier_invoice_id: invoice.id,
        supplier_invoice_number: invoice.number,
        arrival_number: invoice.arrivalNumber,
        status: invoice.status,
        amount,
        remaining_after: leftAfter(invoice.remaining, amount),
      })),
      ...(opensFiscalYear ? { opens_fiscal_year: opensFiscalYear } : {}),
      journal_entry: toEntryPreview(entryInput),
      fingerprint,
    },
  }
}

/** Book the set-off. Nothing is posted unless every rule holds first. */
export async function bookCreditSetoff(
  ctx: OperationContext,
  input: BookCreditSetoffInput,
): Promise<{ ok: true; data: CreditSetoffBooked } | Refusal> {
  const { supabase, companyId, userId, log } = ctx
  const outcome = await prepareCreditSetoff(ctx, input)
  if (!outcome.ok) return outcome
  const { credit, rows, plan, entryInput } = outcome.prepared
  // The credit first: what two bookings of the same credit would both reach
  // for, so the second one stops before it settles an invoice.
  const links = [
    { supplierInvoiceId: credit.id, amount: plan.total, remainingAfter: 0 - leftAfter(-plan.credit.remaining, plan.total) },
    ...plan.settled.map((s) => ({ supplierInvoiceId: s.invoice.id, amount: s.amount, remainingAfter: leftAfter(s.invoice.remaining, s.amount) })),
  ]
  let committed: SupplierCreditSetoffCommit
  try {
    const fiscalPeriodId = entryInput.fiscal_period_id || (await fiscalPeriodForBooking(supabase, companyId, plan.setoffDate))
    if (!fiscalPeriodId) return noFiscalYear(plan)
    const draft = await postingPort.draftJournalEntry({
      supabase,
      companyId,
      userId,
      event: () =>
        supplierInvoicePaymentBusinessEvent(
          credit,
          entryInput,
          { paymentAccount: null, generated: false, bankLine: false },
          { settledAmount: plan.total, linkBasis: linkBasisColumns('user_created') },
        ),
      input: { ...entryInput, fiscal_period_id: fiscalPeriodId },
    })
    committed = await postingPort.commitSqlPosting({
      supabase,
      companyId,
      userId,
      fn: 'commit_supplier_credit_setoff',
      args: [draft, links],
    })
  } catch (err) {
    // A read that failed before the draft was written: nothing is posted, and a proposal keeps waiting.
    return failedBeforeDraft(err) ? failed(err) : bookingFailed(ctx, credit.id, err)
  }
  if (committed.outcome === 'refused') {
    // Settled or changed since the plan read it. Nothing was posted.
    log.warn('supplier credit set-off: an invoice could no longer be settled', {
      supplierInvoiceId: committed.supplierInvoiceId,
      code: committed.code,
    })
    return {
      ok: false,
      code: 'SI_SETOFF_INVOICE_CHANGED',
      details: { supplier_invoice_id: committed.supplierInvoiceId, reason: committed.code },
    }
  }
  const { entry } = committed

  // Booked from here on: an unread invoice is answered as the plan left it.
  const settled = await readSupplierInvoices(supabase, companyId, [...rows.keys()])
  if (settled.error) log.warn('supplier credit set-off: the settled invoices could not be read back', { journalEntryId: entry.id })
  const stateOf = (id: string, change: number) => {
    const row = settled.rows.find((r) => r.id === id)
    const remaining = row ? Number(row.remaining_amount) : roundOre(Number(rows.get(id)!.remaining_amount) + change)
    return { status: row?.status ?? (Math.abs(remaining) <= ORE_TOLERANCE ? 'paid' : 'partially_paid'), remaining_amount: Math.abs(remaining) }
  }
  const creditState = stateOf(credit.id, plan.total)
  const invoices = plan.settled.map(({ invoice, amount }) => ({ supplier_invoice_id: invoice.id, amount, ...stateOf(invoice.id, -amount) }))
  for (const linked of [
    { id: credit.id, status: creditState.status, amount: -plan.total },
    ...invoices.map((i) => ({ id: i.supplier_invoice_id, status: i.status, amount: i.amount })),
  ]) {
    await afterSupplierInvoiceLinked(supabase, companyId, userId, {
      supplierInvoiceId: linked.id,
      journalEntryId: entry.id,
      invoiceStatus: linked.status,
      paymentAmount: linked.amount,
    })
  }

  return {
    ok: true,
    data: {
      journal_entry_id: entry.id,
      voucher_series: entry.voucher_series,
      voucher_number: entry.voucher_number,
      setoff_date: plan.setoffDate,
      amount: plan.total,
      credit: { supplier_invoice_id: credit.id, ...creditState },
      invoices,
    },
  }
}
