/**
 * A staged operation that would change the underlag for a momsdeklaration
 * already filed.
 *
 * Filing locks nothing, so the proposal can be approved while the period is
 * open, and the declaration Skatteverket holds then differs from the books
 * until a corrected one is filed. The stager is told when it stages and the
 * approver reads it on the proposal, before the click: the note is the
 * staged compliance_warning, like every other advisory on a proposal, and the
 * periods it names ride beside it as data (preview_data.filed_vat_periods),
 * which a company rule reads before it books a proposal without a person
 * (supplier_invoice_operation_unfit answers filed_vat_period).
 *
 * Only the operation types in PLANS are judged: those whose approval posts
 * or moves lines the staged row states, on dates it states, and those whose
 * verifikat the approval builds at the click from what the row names (a
 * supplier invoice from the inbox, a customer invoice issued, underlag booked
 * in bulk), worked out now with the approval's own code and nothing written.
 * What they post is asked of the VAT block's one check
 * (lib/vat/voucher-filed-period-warning.ts), so a proposal that moves no
 * ruta of a filed period says nothing. gnubok_create_voucher is not here: the
 * confirm-before-posting guard asks it at staging and again at approval
 * (lib/bookkeeping/voucher-warnings-guard.ts). Neither is create_invoice: its
 * approval writes a draft, and the verifikat posts when the invoice is issued
 * (send_invoice, mark_invoice_sent). Adding a type means reading its executor
 * in ./commit.ts to the posting.
 *
 * Read to the posting and left out on purpose:
 *   - posts no verifikat: approve_supplier_invoice (the attest records a
 *     decision; the registration posts at registration or Bokför, both
 *     judged), undo_bank_import (deletes unbooked rows),
 *     link_credit_note_to_invoice (points the credit note at a verifikat
 *     already posted at most), link_expense_payout (marks utlägg paid by a
 *     verifikat already posted);
 *   - posts no ruta account: record_expense_payout and match_expense_payout
 *     (the claims' liability against 19xx), reconciliation_residual (6570,
 *     8410, 8310 or 3740 against the bank), book_counterparty_setoff (2440
 *     against 1510, moms untouched), set_off_supplier_credit (2440 against
 *     2440: the registration of the credit booked its moms);
 *   - asked by its own gate: post_kontantmetod_cutoff (its preflight refuses
 *     a filed period not acknowledged, at staging and at approval, and its
 *     note names the periods);
 *   - its plan cannot be built cheaply: book_collected_payment (its dry run
 *     states no rows; the payment is settled at the click, a recovery after a
 *     kundförlust or a deferring company's sale first included, and so are
 *     the collected payments book_collection_settlement books before its
 *     payout), match_ready_supplier_payments (its dry run names
 *     up to 50 pairs, not their rows; under kontantmetoden each payment books
 *     the purchase, which the bank match plans per pair from the row, the
 *     invoice and a payment-day rate).
 *
 * The declaration reads a verifikat whole: whether it is a momsredovisning,
 * or an ingående balans, is decided by the verifikat, not by the lines a
 * rättelse changes. So a rättelse is judged as the verifikat before and
 * after, and the verifikat a correction touches is read for its source type,
 * only once a date is known to lie in a filed period.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { VoucherBlockWarningInput } from '@/lib/bookkeeping/voucher-block-warnings'
import type { PlausibilityLine, VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { itemHasAccrual } from '@/lib/bookkeeping/accruals/account-suggestions'
import { requireAccountingMethod } from '@/lib/company/accounting-method'
import { resolveCompanyEntityType, resultClosingAccounts } from '@/lib/company/entity-type'
import { monthLanding, postsOn, readPostingCalendar } from '@/lib/bookkeeping/accruals/posting-calendar'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import type { SIEPreparedEntry } from '@/lib/import/sie-job-contract'
import type { AccountMapping, ParsedSIEFile, SIEVoucher } from '@/lib/import/types'
import { roundOre } from '@/lib/money'
import { mapWithConcurrency } from '@/lib/concurrency'
import type { OperationContext } from '@/lib/operations/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { BulkBookInboxInput } from '@/lib/transactions/categorize-core'
import { fetchCustomerAdvanceHistory, hasCustomerAdvanceLine } from '@/lib/reports/vat-declaration'
import { filedVatPeriodsOfDates, filedVatPeriodsReached, type FiledVatPeriod } from '@/lib/vat/filed-period-for-date'
import {
  describeFiledPeriods,
  filedPeriodVoucherWarning,
  filedPeriodVouchersWarning,
  type FiledPeriodChange,
} from '@/lib/vat/voucher-filed-period-warning'
import type { KontoplanAfter } from '@/lib/vat/voucher-vat-impact'
import type { DynamicVatAccountRow } from '@/lib/reports/vat-revenue-accounts'
import type { AccrualSchedule, EntityType, Invoice, InvoiceItem } from '@/types'
import { verifikatBuiltAtApproval } from './built-at-approval'
import { APPEND_IF_IMPORTED } from './inbox-proposal-actor'

/**
 * What a judgement reads with: the stager's company, as the approval would
 * run. The code that builds a verifikat at the click is loaded when a date
 * lies in a filed period, not with this module, which every staging door
 * imports.
 */
export type FiledVatNoteContext = Pick<OperationContext, 'supabase' | 'companyId' | 'userId' | 'log'>

interface StagedOperation {
  operation_type: string
  params?: Record<string, unknown> | null
  preview_data?: Record<string, unknown> | null
}

/** The verifikat an operation corrects, as posted now. */
interface PostedEntry {
  source_type: string | null
  lines: PlausibilityLine[]
}

/** A verifikat an approval posts; `storno` when it is a storno (of `reverses_id`, when the row names it), which the declaration reads by a rule of its own. */
type Posting = VoucherBlockWarningInput & { storno?: boolean; reverses_id?: string }

interface Plan {
  /** What the note calls the operation: "bokningen", "rättelsen", "fakturans verifikation", ... */
  what: string
  /** Every date the approval posts on. */
  dates: string[]
  /** The verifikat the operation corrects, read only when a date lies in a filed period. */
  entryId: string | null
  /** What the approval posts, given that verifikat (null when there is none or it could not be read): one verifikat or several. */
  posting: (entry: PostedEntry | null) => Posting | Posting[] | null
}

/**
 * A type whose verifikat the approval builds at the click: the row names
 * what to build from, not the lines. `build` asks the cheap question first
 * (the dates against the filing record) and answers the VAT block's
 * warnings for what the approval would post now.
 */
interface BuiltPlan {
  what: string
  build: (ctx: FiledVatNoteContext) => Promise<VoucherWarning[]>
}

type Bag = Record<string, unknown>

function bag(value: unknown): Bag | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Bag) : null
}

function idOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** The lines a staged row states (none is an answer too), or null when they cannot be read. */
function linesOf(value: unknown): PlausibilityLine[] | null {
  if (!Array.isArray(value)) return null
  const lines: PlausibilityLine[] = []
  for (const raw of value) {
    const line = bag(raw)
    if (!line || typeof line.account_number !== 'string') return null
    lines.push({
      account_number: line.account_number,
      debit_amount: Number(line.debit_amount) || 0,
      credit_amount: Number(line.credit_amount) || 0,
    })
  }
  return lines
}

/** At least one line: a verifikat that posts nothing is not a posting. */
function postedLinesOf(value: unknown): PlausibilityLine[] | null {
  const lines = linesOf(value)
  return lines && lines.length > 0 ? lines : null
}

/** `from` with one line of the same account and amounts taken out per line in `remove`. */
function withoutLines(from: readonly PlausibilityLine[], remove: readonly PlausibilityLine[]): PlausibilityLine[] {
  const rest = [...from]
  for (const line of remove) {
    const at = rest.findIndex(
      (l) =>
        l.account_number === line.account_number &&
        l.debit_amount === line.debit_amount &&
        l.credit_amount === line.credit_amount,
    )
    if (at >= 0) rest.splice(at, 1)
  }
  return rest
}

const isOpeningBalance = (entry: PostedEntry | null) => entry?.source_type === 'opening_balance'

/** An entry preview a staged row carries (EntryPreview, journal_entry_preview), on its own date or the one given. */
function entryPreviewPosting(value: unknown, date: unknown = bag(value)?.entry_date): VoucherBlockWarningInput | null {
  const lines = postedLinesOf(bag(value)?.lines)
  return typeof date === 'string' && lines ? { entry_date: date, lines } : null
}

/** A plan over verifikat the staged row states whole, or null when it states none. */
function statedEntries(what: string, postings: Array<VoucherBlockWarningInput | null>): Plan | null {
  const stated = postings.filter((posting): posting is VoucherBlockWarningInput => posting !== null)
  return stated.length > 0
    ? { what, dates: stated.map((posting) => posting.entry_date), entryId: null, posting: () => stated }
    : null
}

/** The warning about one verifikat built at the click, dated in a filed period (asked first), as a list. */
async function builtWarning(ctx: FiledVatNoteContext, posting: VoucherBlockWarningInput): Promise<VoucherWarning[]> {
  const warning = await filedPeriodVoucherWarning(ctx.supabase, ctx.companyId, posting)
  return warning ? [warning] : []
}

/**
 * A supplier invoice from the inbox: the approval registers it and builds
 * its registration verifikat, on the invoice date, by the company's settings
 * at the click (approvalVerifikat, the dry run the card beside Godkänn asks).
 * Under kontantmetoden or deferred booking it posts nothing now.
 */
async function supplierInvoiceRegistrationWarnings(
  ctx: FiledVatNoteContext,
  params: Record<string, unknown>,
): Promise<VoucherWarning[]> {
  const date = params.invoice_date
  if (typeof date !== 'string') return []
  if ((await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [date])).size === 0) return []
  const { approvalVerifikat } = await import('./approval-verifikat')
  const answer = await approvalVerifikat(ctx, params)
  if (answer.posts !== 'verifikat') return []
  const warnings = await Promise.all(
    answer.verifikat.map((verifikat) => builtWarning(ctx, { entry_date: verifikat.entry_date, lines: linesOf(verifikat.lines) ?? [] })),
  )
  return warnings.flat()
}

/** How many verifikat are judged at once: each asks the declaration's preview. */
const JUDGED_AT_ONCE = 8

/**
 * The verifikat of each posting dated in a filed period, judged by the VAT
 * block's one check, a few at a time. `filed` is the filing record read once
 * for every date the postings name, handed to each check. Those on 242x are
 * judged whatever their date, and together: one can be the advance another
 * delivers, also in a later period (vouchersAdvanceChanges).
 */
async function judged(
  ctx: FiledVatNoteContext,
  postings: readonly Posting[],
  filed: ReadonlyMap<string, FiledVatPeriod>,
): Promise<VoucherWarning[]> {
  const onAdvances = postings.filter((posting) => hasCustomerAdvanceLine([...posting.lines, ...(posting.replaces?.lines ?? [])]))
  const together = onAdvances.length > 1 ? onAdvances.filter((posting) => !posting.replaces && !posting.opening_balance) : []
  const alone = postings.filter(
    (posting) =>
      !together.includes(posting) &&
      (onAdvances.includes(posting) || filed.has(posting.entry_date) || (!!posting.replaces && filed.has(posting.replaces.entry_date))),
  )
  const answers = await mapWithConcurrency(alone, JUDGED_AT_ONCE, (posting) =>
    filedPeriodVoucherWarning(ctx.supabase, ctx.companyId, posting, 'voucher', { filed }),
  )
  const warnings = answers.filter((warning): warning is VoucherWarning => warning !== null)
  return together.length > 0 ? [...warnings, ...(await plainWarnings(ctx, together, filed))] : warnings
}

/** The lines of a verifikat, debit and credit swapped: what a credit note books against the original's. */
function mirrored(lines: readonly PlausibilityLine[]): PlausibilityLine[] {
  return lines.map((line) => ({ account_number: line.account_number, debit_amount: line.credit_amount, credit_amount: line.debit_amount }))
}

type InvoiceToBook = Invoice & { customer?: { name?: string | null } | null; items?: InvoiceItem[] | null }

/**
 * A bulk Bokför: each invoice's verifikat as its dry run states it
 * (results[].journal_entry, previewInvoiceEntry, what the single Bokför
 * builds), and a periodiserad line's months, which need the invoice's rows,
 * read in slices.
 */
async function bulkInvoiceWarnings(ctx: FiledVatNoteContext, results: readonly Bag[]): Promise<VoucherWarning[]> {
  const stated = results.flatMap((result) => {
    const posting = entryPreviewPosting(result.journal_entry)
    return posting ? [posting] : []
  })
  const read = await readInSlices<InvoiceToBook>(
    results.map((result) => result.id as string),
    (slice) => ctx.supabase.from('invoices').select('*, items:invoice_items(*)').in('id', slice).eq('company_id', ctx.companyId),
  )
  if (read.error) throw new Error(read.error.message)
  const periodised = read.data.filter(
    (invoice) => typeof invoice.invoice_date === 'string' && (invoice.items ?? []).some(itemHasAccrual),
  )
  const entityType = periodised.length > 0 ? await resolveCompanyEntityType(ctx.supabase, ctx.companyId) : null
  const today = todayIsoStockholm()
  const months = entityType ? (await Promise.all(periodised.map((invoice) => periodisedMonths(invoice, entityType, today)))).flat() : []
  const postings = [...stated, ...months]
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, postings.map((posting) => posting.entry_date))
  return filed.size > 0 ? judged(ctx, postings, filed) : []
}

async function readInvoiceToBook(ctx: FiledVatNoteContext, invoiceId: string): Promise<InvoiceToBook | null> {
  const { data, error } = await ctx.supabase
    .from('invoices')
    .select('*, customer:customers(name), items:invoice_items(*)')
    .eq('id', invoiceId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const invoice = data as InvoiceToBook | null
  return invoice && typeof invoice.invoice_date === 'string' ? invoice : null
}

/** The invoice's own verifikat on its invoice date, as markInvoiceSentAndBook and the deferred Bokför post it. */
async function invoiceVerifikat(
  ctx: FiledVatNoteContext,
  invoice: InvoiceToBook,
  entityType: EntityType,
): Promise<VoucherBlockWarningInput | null> {
  const { buildInvoiceJournalEntryInput } = await import('@/lib/bookkeeping/invoice-entries')
  const input = await buildInvoiceJournalEntryInput(ctx.supabase, ctx.companyId, invoice, entityType, invoice.customer?.name ?? undefined)
  return input ? { entry_date: input.entry_date, lines: linesOf(input.lines) ?? [] } : null
}

/**
 * The months a periodiserad line books right after its invoice
 * (createSchedulesForCustomerInvoice: every month that has already begun, an
 * upplupen intäkt's on their own last days before the invoice), for a line
 * without Swedish moms only: the declaration reads a periodisering with moms
 * as the sale in the invoice's own period and its months as nothing
 * (migrations 20261122140000, 20261122200000), while a momsfri line's months
 * keep the account reading, so each month's credit to its revenue account
 * (3004 and the like) moves ruta 42 of that month. Lines built as the
 * schedule is: its revenue account and interim account, its amounts per
 * month, its due and posting days.
 */
async function periodisedMonths(invoice: InvoiceToBook, entityType: EntityType, today: string): Promise<VoucherBlockWarningInput[]> {
  if (!(invoice.items ?? []).some((item) => itemHasAccrual(item) && Number(item.vat_rate ?? 0) === 0)) return []
  const [{ customerInvoiceAccrualPlans }, { computeInstallments }, { installmentDueDate, installmentEntryDate }] = await Promise.all([
    import('@/lib/bookkeeping/accruals/from-invoices'),
    import('@/lib/bookkeeping/accruals/compute'),
    import('@/lib/bookkeeping/accruals/service'),
  ])
  const postings: VoucherBlockWarningInput[] = []
  // Without Swedish moms: the declaration's own test (vat_invoice_deferral_schedules, with_moms).
  for (const plan of customerInvoiceAccrualPlans(invoice, invoice.items ?? [], entityType).filter((p) => Number(p.item.vat_rate ?? 0) === 0)) {
    // No lock floor: for a booking the approval can make it never binds. A
    // deferral month posts on or after the invoice date (the posting floor),
    // which lies after the lock date or the booking is refused, and an
    // upplupen month inside the lock date or a closed year refuses the
    // booking up front (assertAccruedIncomeLinesBookable).
    const schedule = { direction: 'revenue' as const, balance_account: plan.balanceAccount, posting_floor_date: invoice.invoice_date, release_day: null }
    for (const month of computeInstallments(plan.totalSek, plan.item.accrual_period_start as string, plan.item.accrual_period_end as string)) {
      if (month.amount === 0 || installmentDueDate(schedule, month.period_month) > today) continue
      postings.push({
        entry_date: installmentEntryDate(schedule, month.period_month, null),
        lines: [
          { account_number: plan.balanceAccount, debit_amount: month.amount, credit_amount: 0 },
          { account_number: plan.targetAccount, debit_amount: 0, credit_amount: month.amount },
        ],
      })
    }
  }
  return postings
}

/**
 * Issuing a draft (sent or marked sent) or the deferred Bokför of a sent
 * invoice: the approval posts the invoice's verifikat on its invoice date,
 * built from the invoice as it stands (buildInvoiceJournalEntryInput, what
 * markInvoiceSentAndBook and bookInvoiceDeferred post), and a periodiserad
 * line's months right after (periodisedMonths).
 */
async function invoiceBookingWarnings(ctx: FiledVatNoteContext, invoiceId: string): Promise<VoucherWarning[]> {
  const invoice = await readInvoiceToBook(ctx, invoiceId)
  return invoice ? bookedInvoicesWarnings(ctx, [invoice]) : []
}

/** Drafts a bulk send issues: each one's verifikat and months, as the single send books it. */
async function bulkIssueWarnings(ctx: FiledVatNoteContext, invoiceIds: readonly string[]): Promise<VoucherWarning[]> {
  const read = await readInSlices<InvoiceToBook>([...invoiceIds], (slice) =>
    ctx.supabase.from('invoices').select('*, customer:customers(name), items:invoice_items(*)').in('id', slice).eq('company_id', ctx.companyId),
  )
  if (read.error) throw new Error(read.error.message)
  return bookedInvoicesWarnings(
    ctx,
    read.data.filter((invoice) => typeof invoice.invoice_date === 'string'),
  )
}

/**
 * What booking each invoice posts (its verifikat and its months), and the
 * verifikat the same approval posts beside them (`alongside`: a payment, a
 * samlingsverifikation), against one read of the filing record for all.
 */
async function bookedInvoicesWarnings(
  ctx: FiledVatNoteContext,
  invoices: readonly InvoiceToBook[],
  alongside: readonly VoucherBlockWarningInput[] = [],
): Promise<VoucherWarning[]> {
  if (invoices.length === 0 && alongside.length === 0) return []
  const entityType = invoices.length > 0 ? await resolveCompanyEntityType(ctx.supabase, ctx.companyId) : null
  const today = todayIsoStockholm()
  const months = entityType ? (await Promise.all(invoices.map((invoice) => periodisedMonths(invoice, entityType, today)))).flat() : []
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [
    ...invoices.map((invoice) => invoice.invoice_date),
    ...[...months, ...alongside].map((posting) => posting.entry_date),
  ])
  if (filed.size === 0) return []
  const own = entityType
    ? await mapWithConcurrency(invoices, JUDGED_AT_ONCE, (invoice) =>
        filed.has(invoice.invoice_date) ? invoiceVerifikat(ctx, invoice, entityType) : Promise.resolve(null),
      )
    : []
  return judged(ctx, [...own.filter((posting): posting is VoucherBlockWarningInput => posting !== null), ...months, ...alongside], filed)
}

/**
 * A payment that books a deferring company's unbooked invoice first
 * (lib/invoices/sale-first.ts): the sale through the Bokför step, with its
 * periodiserad months, then the payment rows the preview states.
 */
async function saleFirstWarnings(
  ctx: FiledVatNoteContext,
  invoiceId: string,
  payment: VoucherBlockWarningInput | null,
): Promise<VoucherWarning[]> {
  const invoice = await readInvoiceToBook(ctx, invoiceId)
  return bookedInvoicesWarnings(ctx, invoice ? [invoice] : [], payment ? [payment] : [])
}

/** A payment's plan: stated rows, or the sale first and then the stated rows. */
function payment(op: StagedOperation, rows: VoucherBlockWarningInput | null): Plan | BuiltPlan | null {
  const invoiceId = idOf(op.params?.invoice_id)
  if (op.preview_data?.books_sale_first === true && invoiceId) {
    return { what: 'bokningen', build: (ctx) => saleFirstWarnings(ctx, invoiceId, rows) }
  }
  return statedEntries('bokningen', [rows])
}

/** A link that books the invoice's sale first and posts nothing else. */
function saleFirstLink(op: StagedOperation): Plan | BuiltPlan | null {
  const invoiceId = idOf(op.params?.invoice_id)
  return op.preview_data?.books_sale_first === true && invoiceId
    ? { what: 'fakturans verifikation', build: (ctx) => invoiceBookingWarnings(ctx, invoiceId) }
    : null
}

/** Several invoices' sales booked first, read in slices, then the verifikat the preview states: one filing record for all. */
async function salesFirstWarnings(
  ctx: FiledVatNoteContext,
  invoiceIds: readonly string[],
  stated: readonly VoucherBlockWarningInput[],
): Promise<VoucherWarning[]> {
  const read = await readInSlices<InvoiceToBook>(invoiceIds, (slice) =>
    ctx.supabase.from('invoices').select('*, customer:customers(name), items:invoice_items(*)').in('id', slice).eq('company_id', ctx.companyId),
  )
  if (read.error) throw new Error(read.error.message)
  return bookedInvoicesWarnings(
    ctx,
    read.data.filter((invoice) => typeof invoice.invoice_date === 'string'),
    stated,
  )
}

/**
 * The date a kreditfaktura on a customer invoice books on, as
 * createCreditNoteDraft finds it (one credit note per original, a unique
 * index): a note made earlier keeps its own date, a draft left open or one
 * left sent without its verifikat (issueCreditNoteDraft completes it); a new
 * one, or a cancelled one that never booked and is reopened, is dated the day
 * it is approved, judged with the day it is staged.
 */
async function creditNoteDate(ctx: FiledVatNoteContext, invoiceId: string): Promise<string> {
  const { data, error } = await ctx.supabase
    .from('invoices')
    .select('invoice_date, status, journal_entry_id')
    .eq('credited_invoice_id', invoiceId)
    .eq('company_id', ctx.companyId)
    .eq('creation_complete', true)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const earlier = data as { invoice_date?: unknown; status?: unknown; journal_entry_id?: unknown } | null
  const reopened = earlier?.status === 'cancelled' && !earlier.journal_entry_id
  return earlier && !reopened && typeof earlier.invoice_date === 'string' ? earlier.invoice_date : todayIsoStockholm()
}

/**
 * The months of a booked invoice's periodisering already posted that the
 * declaration reads by their accounts: every schedule but those
 * vat_invoice_deferral_schedules reads as the sale (with_moms), the
 * declaration's own test. Schedules are made when an invoice is booked under
 * faktureringsmetoden, and only there does its credit take them back. Each
 * posted month is read as the books carry it now (liveMonths).
 */
async function postedMonthsReadByAccounts(ctx: FiledVatNoteContext, invoice: InvoiceToBook): Promise<Month[]> {
  if (!invoice.journal_entry_id || !(invoice.items ?? []).some(itemHasAccrual)) return []
  const { supabase, companyId } = ctx
  const [schedules, withMoms] = await Promise.all([
    supabase
      .from('accrual_schedules')
      .select('id, installments:accrual_schedule_installments(status, journal_entry_id)')
      .eq('company_id', companyId)
      .eq('invoice_id', invoice.id)
      .neq('status', 'cancelled'),
    supabase.rpc('vat_invoice_deferral_schedules', { p_company_id: companyId }).eq('invoice_id', invoice.id),
  ])
  if (schedules.error) throw new Error(schedules.error.message)
  if (withMoms.error) throw new Error(withMoms.error.message)
  const readAsSale = new Set(
    ((withMoms.data ?? []) as Array<{ schedule_id?: unknown; with_moms?: unknown }>)
      .filter((schedule) => schedule.with_moms === true)
      .map((schedule) => schedule.schedule_id),
  )
  type Installment = { status?: unknown; journal_entry_id?: unknown }
  const entryIds: string[] = []
  for (const schedule of (schedules.data ?? []) as Array<{ id: string; installments?: Installment[] | null }>) {
    if (readAsSale.has(schedule.id)) continue
    for (const installment of schedule.installments ?? []) {
      const entryId = idOf(installment.journal_entry_id)
      if (installment.status === 'posted' && entryId) entryIds.push(entryId)
    }
  }
  if (entryIds.length === 0) return []
  const method = requireAccountingMethod(
    await supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).single(),
  )
  return method === 'accrual' ? liveMonths(ctx, entryIds) : []
}

type MonthEntryRow = { id: string; status?: unknown; entry_date?: unknown; lines?: unknown }

/** A month of a periodisering. */
type Month = VoucherBlockWarningInput

/**
 * The posted months of a periodisering as the books carry them now, from
 * the verifikat each installment names: a posted one as it stands, a
 * stornoed one through its live correction (liveEntryOf), one stornoed
 * without a correction (an earlier, partly failed undo or credit) not at
 * all. One corrected out of a locked year is stornoed too, though it stays
 * 'posted' (storno-target.ts). That is what a storno of the month takes back
 * (stornoInstallmentDissolution).
 */
async function liveMonths(ctx: FiledVatNoteContext, entryIds: readonly string[]): Promise<Month[]> {
  const read = await readInSlices<MonthEntryRow>(entryIds, (slice) =>
    ctx.supabase
      .from('journal_entries')
      .select('id, status, entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
      .in('id', slice)
      .eq('company_id', ctx.companyId),
  )
  if (read.error) throw new Error(read.error.message)
  const stornoed = await readInSlices<{ reverses_id: string }>(
    read.data.filter((row) => row.status === 'posted').map((row) => row.id),
    (slice) =>
      ctx.supabase
        .from('journal_entries')
        .select('reverses_id')
        .in('reverses_id', slice)
        .eq('company_id', ctx.companyId)
        .eq('status', 'posted'),
  )
  if (stornoed.error) throw new Error(stornoed.error.message)
  const moved = new Set(stornoed.data.map((storno) => storno.reverses_id))
  const posted = read.data.filter((row) => row.status === 'posted' && !moved.has(row.id))
  const reversed = read.data.filter((row) => row.status === 'reversed' || moved.has(row.id))
  if (reversed.length > 0) {
    const { liveEntryOf } = await import('@/lib/core/bookkeeping/correction-chain')
    for (const row of reversed) {
      const live = await liveEntryOf(ctx.supabase, ctx.companyId, row.id)
      if (!('id' in live)) continue
      const { data, error } = await ctx.supabase
        .from('journal_entries')
        .select('id, status, entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
        .eq('id', live.id)
        .eq('company_id', ctx.companyId)
        .maybeSingle()
      if (error) throw new Error(error.message)
      if (data) posted.push(data as MonthEntryRow)
    }
  }
  return posted.flatMap((row): Month[] => {
    const lines = postedLinesOf(row.lines)
    return typeof row.entry_date === 'string' && lines ? [{ entry_date: row.entry_date, lines }] : []
  })
}

/**
 * What a storno of each month posts (cancelSchedules,
 * stornoInstallmentDissolution): its lines the other way, on `reversalDate`
 * when that day lies in the month's own fiscal year, else on the month's own
 * date (reversalDateWithin), and only where a storno can post: a closed or
 * locked year, or a day behind the lock date, refuses it (postsOn). A
 * kreditfaktura dates a storno by the credit note, an undone periodisering by
 * the day of the approval.
 */
async function monthStornos(
  ctx: FiledVatNoteContext,
  months: readonly Month[],
  reversalDate: string,
): Promise<Posting[]> {
  if (months.length === 0) return []
  const [calendar, { reversalDateWithin }] = await Promise.all([
    readPostingCalendar(ctx.supabase, ctx.companyId),
    import('@/lib/bookkeeping/accruals/service'),
  ])
  return months.flatMap((month): Posting[] => {
    const ownYear = calendar.years.find((year) => year.period_start <= month.entry_date && month.entry_date <= year.period_end)
    const day = reversalDateWithin(ownYear, reversalDate) ?? month.entry_date
    return postsOn(calendar, day) ? [{ entry_date: day, lines: mirrored(month.lines), storno: true }] : []
  })
}

/**
 * A kreditfaktura on a customer invoice (commitCreditInvoice): an unbooked
 * original of a deferring company is booked first, on its invoice date, as
 * Bokför books it, months included; the credit note's verifikat reverses the
 * original's (createCreditNoteJournalEntry), so it moves the same rutor the
 * other way, on the credit note's date (creditNoteDate); and the months of a
 * periodiserad line are taken back (monthStornos), those booked first and
 * those posted before, as the books carry them now (liveMonths). A month and
 * its storno on the same date move nothing.
 */
async function customerCreditWarnings(ctx: FiledVatNoteContext, invoiceId: string, preview: Bag): Promise<VoucherWarning[]> {
  const booksFirst = preview.books_original_first === true
  if (!booksFirst && preview.posts_journal_entry !== true) return []
  const invoice = await readInvoiceToBook(ctx, invoiceId)
  if (!invoice) return []
  const creditDate = await creditNoteDate(ctx, invoiceId)
  const entityType = await resolveCompanyEntityType(ctx.supabase, ctx.companyId)
  const months = booksFirst ? await periodisedMonths(invoice, entityType, todayIsoStockholm()) : await postedMonthsReadByAccounts(ctx, invoice)
  const firstPosted = booksFirst ? months : []
  // A month's storno lies on the credit date or on the month's own date, so
  // the record read for those answers for every storno too, before the lock
  // date and the fiscal years are read.
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [
    creditDate,
    ...(booksFirst ? [invoice.invoice_date] : []),
    ...months.map((month) => month.entry_date),
  ])
  if (filed.size === 0) return []
  const stornos = await monthStornos(ctx, months, creditDate)
  // The original's verifikat only when what the approval posts from it lies
  // in a filed period: the credit note on its date, or the original booked first.
  const needsOriginal = filed.has(creditDate) || (booksFirst && filed.has(invoice.invoice_date))
  const original = !needsOriginal
    ? null
    : booksFirst
      ? await invoiceVerifikat(ctx, invoice, entityType)
      : invoice.journal_entry_id
        ? await postedPosting(ctx, invoice.journal_entry_id)
        : null
  return judged(
    ctx,
    [
      ...(booksFirst && original ? [original] : []),
      ...firstPosted,
      ...(original ? [{ entry_date: creditDate, lines: mirrored(original.lines) }] : []),
      ...stornos,
    ],
    filed,
  )
}

/**
 * The posted months of a booked supplier invoice's periodisering, as the
 * books carry them now (liveMonths): what its credit takes back
 * (cancelSchedulesForSource). Unlike a customer invoice's, every schedule is
 * read by its accounts: the declaration reads none of them as the purchase.
 */
async function postedSupplierMonths(ctx: FiledVatNoteContext, supplierInvoiceId: string): Promise<Month[]> {
  const { data, error } = await ctx.supabase
    .from('accrual_schedules')
    .select('installments:accrual_schedule_installments(status, journal_entry_id)')
    .eq('company_id', ctx.companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .neq('status', 'cancelled')
  if (error) throw new Error(error.message)
  const schedules = (data ?? []) as Array<{ installments?: Array<{ status?: unknown; journal_entry_id?: unknown }> | null }>
  const entryIds = schedules.flatMap((schedule) =>
    (schedule.installments ?? []).flatMap((installment) => {
      const entryId = idOf(installment.journal_entry_id)
      return installment.status === 'posted' && entryId ? [entryId] : []
    }),
  )
  return entryIds.length > 0 ? liveMonths(ctx, entryIds) : []
}

/**
 * A kreditfaktura on a supplier invoice (creditSupplierInvoice): an unbooked
 * original is booked first on its own date (the staged original_journal_entry,
 * the Bokför step's dry run), the credit verifikat reverses the original's
 * rows on the staged credit_date, a date the inbox reading or the caller may
 * set in the past, and the posted months of a periodiserad row are taken back
 * (monthStornos). A month moves a ruta when the row's account declares one of
 * its own (4535 in ruta 21, for example). An original booked first has no
 * month posted yet: the ones its booking posts are not judged, here or when
 * it is booked by itself. Months that cannot be read are logged and left out:
 * they never cost the approver the note about the credit verifikat.
 */
async function supplierCreditWarnings(ctx: FiledVatNoteContext, supplierInvoiceId: string, preview: Bag): Promise<VoucherWarning[]> {
  const creditDate = preview.credit_date
  if (typeof creditDate !== 'string' || preview.posts_journal_entry !== true) return []
  const first = preview.books_original_first === true ? entryPreviewPosting(preview.original_journal_entry) : null
  const withoutMonths = (error: unknown): [] => {
    ctx.log.warn('filed VAT note: the months a supplier credit takes back could not be judged', {
      supplierInvoiceId,
      error: error instanceof Error ? error.message : String(error),
    })
    return []
  }
  const months = first ? [] : await postedSupplierMonths(ctx, supplierInvoiceId).catch(withoutMonths)
  // A month's storno lies on the credit date or on the month's own date.
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [
    creditDate,
    ...(first ? [first.entry_date] : []),
    ...months.map((month) => month.entry_date),
  ])
  if (filed.size === 0) return []
  const stornos = await monthStornos(ctx, months, creditDate).catch(withoutMonths)
  let original = first
  // The original's verifikat only when the credit note lies in a filed period.
  if (!original && filed.has(creditDate)) {
    const { data, error } = await ctx.supabase
      .from('supplier_invoices')
      .select('registration_journal_entry_id, payment_journal_entry_id')
      .eq('id', supplierInvoiceId)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    const row = data as { registration_journal_entry_id: string | null; payment_journal_entry_id: string | null } | null
    // Under kontantmetoden a paid original's purchase is its payment verifikat.
    const entryId = row?.registration_journal_entry_id ?? row?.payment_journal_entry_id
    original = entryId ? await postedPosting(ctx, entryId) : null
  }
  return judged(
    ctx,
    [...(first ? [first] : []), ...(original ? [{ entry_date: creditDate, lines: mirrored(original.lines) }] : []), ...stornos],
    filed,
  )
}

/** A verifikat as posted, as a posting on its own date. */
async function postedPosting(ctx: FiledVatNoteContext, entryId: string): Promise<VoucherBlockWarningInput | null> {
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select('entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
    .eq('id', entryId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const row = data as { entry_date?: unknown; lines?: unknown } | null
  const lines = postedLinesOf(row?.lines)
  return row && typeof row.entry_date === 'string' && lines ? { entry_date: row.entry_date, lines } : null
}

/**
 * A kundförlust recovered (recordRecoveredLoss): the payment after the
 * write-off reports its moms again, on the staged entry_date or the day it is
 * approved. Its lines are planned at the click, as the recovery plans them.
 */
async function customerLossRecoveryWarnings(ctx: FiledVatNoteContext, params: Bag): Promise<VoucherWarning[]> {
  const invoiceId = idOf(params.invoice_id)
  const amount = Number(params.amount)
  if (!invoiceId || !Number.isFinite(amount) || amount <= 0) return []
  const entryDate = typeof params.entry_date === 'string' ? params.entry_date : todayIsoStockholm()
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [entryDate])
  if (filed.size === 0) return []
  const [{ loadCustomerLossState }, { planRecovery }, { recoveryLines }, { resolvePrimaryBankAccount }] = await Promise.all([
    import('@/lib/customer-loss/state'),
    import('@/lib/customer-loss/recovered'),
    import('@/lib/customer-loss/amounts'),
    import('@/lib/bookkeeping/settlement-account'),
  ])
  const loaded = await loadCustomerLossState(ctx.supabase, ctx.companyId, invoiceId)
  if (!loaded.ok || !loaded.state.confirmed) return []
  const planned = planRecovery(loaded.state.confirmed, loaded.state, amount)
  if (!planned.ok) return []
  const paymentAccount = typeof params.payment_account === 'string' ? params.payment_account : await resolvePrimaryBankAccount(ctx.supabase, ctx.companyId, ctx.log)
  const { amount: taken, received, shares } = planned.plan
  const lines = recoveryLines({ amount: taken, received, shares, paymentAccount, tag: '' })
  return judged(ctx, [{ entry_date: entryDate, lines: linesOf(lines) ?? [] }], filed)
}

/**
 * Underlag booked in bulk against their bank rows: each one is asked the
 * question Inkorgen's "Bokför valda" asks before it books
 * (lib/transactions/filed-vat-categorize.ts), through the bulk booking's own
 * preparation of each item and nothing booked. Only the items whose row is
 * dated in a filed period are prepared.
 */
async function inboxBulkBookWarnings(ctx: FiledVatNoteContext, params: Record<string, unknown>): Promise<VoucherWarning[]> {
  const { supabase, companyId } = ctx
  const { BulkBookInboxSchema } = await import('@/lib/api/schemas')
  const parsed = BulkBookInboxSchema.safeParse(params)
  if (!parsed.success) return []
  const input: BulkBookInboxInput = parsed.data
  const items = await readInSlices<{ id: string; matched_transaction_id: string | null }>(input.item_ids, (slice) =>
    supabase.from('invoice_inbox_items').select('id, matched_transaction_id').in('id', slice).eq('company_id', companyId),
  )
  if (items.error) throw new Error(items.error.message)
  const rows = items.data.filter((item) => item.matched_transaction_id)
  if (rows.length === 0) return []
  const transactions = await readInSlices<{ id: string; date: string }>(
    rows.map((item) => item.matched_transaction_id as string),
    (slice) => supabase.from('transactions').select('id, date').in('id', slice).eq('company_id', companyId),
  )
  if (transactions.error) throw new Error(transactions.error.message)
  const filed = await filedVatPeriodsOfDates(supabase, companyId, transactions.data.map((tx) => tx.date))
  if (filed.size === 0) return []
  const inFiled = new Set(transactions.data.filter((tx) => filed.has(tx.date)).map((tx) => tx.id))
  const itemIds = rows.filter((item) => inFiled.has(item.matched_transaction_id as string)).map((item) => item.id)
  const [{ bulkBookMatchedInboxItems }, { filedPeriodCategorizeWarning }] = await Promise.all([
    import('@/lib/transactions/categorize-core'),
    import('@/lib/transactions/filed-vat-categorize'),
  ])
  const { skipped } = await bulkBookMatchedInboxItems(supabase, ctx.userId, companyId, { ...input, item_ids: itemIds }, {
    filedVat: {
      askOnly: true,
      ask: (transactionId, booking, options) =>
        filedPeriodCategorizeWarning(supabase, ctx.userId, companyId, transactionId, booking, { ...options, subject: 'booking', log: ctx.log }),
    },
  })
  return skipped.flatMap((item) => (item.reason === 'filed_vat_period' && item.warning ? [item.warning] : []))
}

/**
 * Issuing a draft (send_invoice, mark_invoice_sent): only when the staged
 * preview says the approval posts the invoice's verifikat (faktureringsmetoden
 * without deferred booking). A kontantfaktura states its one cash verifikat.
 */
function invoiceIssue(op: StagedOperation): Plan | BuiltPlan | null {
  const preview = op.preview_data
  if (preview?.will_post_journal_entry !== true) return null
  if (preview.journal_entry_preview !== undefined) {
    return statedEntries('fakturans verifikation', [entryPreviewPosting(preview.journal_entry_preview, preview.voucher_date)])
  }
  const invoiceId = idOf(op.params?.invoice_id)
  return invoiceId ? { what: 'fakturans verifikation', build: (ctx) => invoiceBookingWarnings(ctx, invoiceId) } : null
}

/** The expected_lines a staged match states ({ account_number, debit, credit }), on the date given. */
function expectedLinesPosting(value: unknown, date: unknown): VoucherBlockWarningInput | null {
  if (!Array.isArray(value) || typeof date !== 'string') return null
  const lines = postedLinesOf(value.map((line) => ({ ...bag(line), debit_amount: bag(line)?.debit, credit_amount: bag(line)?.credit })))
  return lines ? { entry_date: date, lines } : null
}

/** The lines a customer-loss decision states in its preview (doubtful, confirmed), on its date. */
function customerLossDecision(op: StagedOperation): Plan | BuiltPlan | null {
  const kind = op.params?.kind
  if (kind === 'recovered') {
    const params = op.params ?? {}
    return { what: 'den återvunna kundförlusten', build: (ctx) => customerLossRecoveryWarnings(ctx, params) }
  }
  if (kind !== 'doubtful' && kind !== 'confirmed') return null
  const date = typeof op.params?.entry_date === 'string' ? op.params.entry_date : todayIsoStockholm()
  return statedEntries('kundförlusten', [entryPreviewPosting(bag(op.preview_data?.[kind]), date)])
}

/**
 * A draft issued through Peppol (sendInvoiceViaPeppol): numbered, marked
 * sent and booked before the network gets it, when issuing books it
 * (issueBooksDocument, the rule the send's own preview reads), as the
 * single send books it: its verifikat and a periodiserad line's months.
 */
async function peppolIssueWarnings(ctx: FiledVatNoteContext, invoiceId: string): Promise<VoucherWarning[]> {
  const [invoice, settings, { issueBooksDocument }] = await Promise.all([
    readInvoiceToBook(ctx, invoiceId),
    ctx.supabase.from('company_settings').select('accounting_method, defer_invoice_booking').eq('company_id', ctx.companyId).maybeSingle(),
    import('@/lib/bookkeeping/booking-mode'),
  ])
  if (settings.error) throw new Error(settings.error.message)
  const booking = settings.data as Parameters<typeof issueBooksDocument>[1]
  return invoice && issueBooksDocument(invoice, booking) ? bookedInvoicesWarnings(ctx, [invoice]) : []
}

/**
 * A received självfaktura registered (createSelfBilledSaleInvoice): under
 * faktureringsmetoden the approval books its verifikat on the invoice date
 * (createInvoiceJournalEntry), built here as the approval builds it
 * (buildInvoiceJournalEntryInput) from the invoice the staged preview states:
 * its rows, amounts, rate and moms treatment, what the approval stores. Under
 * kontantmetoden it posts nothing now (posts_on_approval false).
 */
async function selfBilledWarnings(ctx: FiledVatNoteContext, params: Bag, preview: Bag): Promise<VoucherWarning[]> {
  const date = params.invoice_date
  if (typeof date !== 'string' || !Array.isArray(preview.items)) return []
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [date])
  if (filed.size === 0) return []
  // A rate is staged for a foreign invoice only (resolveSelfBilledSaleDraft),
  // and the row then stores its total in kronor beside it, as the approval does.
  const rate = typeof preview.exchange_rate === 'number' ? preview.exchange_rate : null
  const invoice = {
    id: 'self-billed',
    is_self_billed: true,
    document_type: 'invoice',
    status: 'sent',
    invoice_number: null,
    external_invoice_number: params.external_invoice_number,
    invoice_date: date,
    currency: params.currency,
    exchange_rate: rate,
    subtotal: preview.subtotal,
    vat_amount: preview.vat_amount,
    total: preview.total,
    total_sek: rate === null ? null : (preview.total_sek ?? null),
    vat_treatment: preview.vat_treatment,
    items: preview.items,
    customer: { name: typeof preview.customer_name === 'string' ? preview.customer_name : null },
  } as unknown as InvoiceToBook
  const entityType = await resolveCompanyEntityType(ctx.supabase, ctx.companyId)
  const posting = await invoiceVerifikat(ctx, invoice, entityType)
  return posting ? judged(ctx, [posting], filed) : []
}

/** A verifikat's storno on its own date (the default of assertStornoTarget): the lines read, debit and credit swapped. */
async function ownDateStornoWarnings(ctx: FiledVatNoteContext, entryId: string): Promise<VoucherWarning[]> {
  const original = await postedPosting(ctx, entryId)
  if (!original) return []
  const { filed, before } = await filedVatPeriodsReached(ctx.supabase, ctx.companyId, [original.entry_date])
  return filed.size > 0 || before.size > 0 ? judged(ctx, [{ entry_date: original.entry_date, lines: mirrored(original.lines), storno: true, reverses_id: entryId }], filed) : []
}

/** The warning about many plain verifikat of one approval, against one read of the VAT setup, as a list. */
async function plainWarnings(
  ctx: FiledVatNoteContext,
  postings: readonly Posting[],
  filed: ReadonlyMap<string, FiledVatPeriod>,
  options: { kontoplanAfter?: KontoplanAfter } = {},
): Promise<VoucherWarning[]> {
  const warning = await filedPeriodVouchersWarning(ctx.supabase, ctx.companyId, postings, filed, options)
  return warning ? [warning] : []
}

interface ScheduleMonth {
  period_month: string
  amount: number
}

type ScheduleOfMonths = Pick<
  AccrualSchedule,
  'direction' | 'balance_account' | 'target_account' | 'posting_floor_date' | 'release_day' | 'dimensions'
>

/**
 * The months of `schedule` the approval posts at once (postDueInstallments):
 * each one whose day has come, on the day installmentEntryDate gives it,
 * moved or left out where the posting moves or refuses it (monthLanding),
 * with the two lines dissolutionLines gives it. The declaration reads a
 * month by its accounts unless the months are a customer invoice's sale
 * with moms (readAsSale, asked by the caller): a revenue account moves its
 * sales ruta, a reverse-charge basis account (45xx) its ruta, an ordinary
 * cost account none.
 */
async function dueMonthsWarnings(
  ctx: FiledVatNoteContext,
  schedule: ScheduleOfMonths,
  months: readonly ScheduleMonth[],
): Promise<VoucherWarning[]> {
  const today = todayIsoStockholm()
  const { installmentDueDate, installmentEntryDate, isAccruedSchedule, lockDateFloorOf, dissolutionLines } = await import(
    '@/lib/bookkeeping/accruals/service'
  )
  const due = months.filter((month) => installmentDueDate(schedule, month.period_month) <= today)
  if (due.length === 0) return []
  const calendar = await readPostingCalendar(ctx.supabase, ctx.companyId)
  const lockFloor = lockDateFloorOf(calendar.lockedThrough)
  const deferral = !isAccruedSchedule(schedule)
  const postings = due.flatMap((month) => {
    const day = monthLanding(calendar, installmentEntryDate(schedule, month.period_month, lockFloor), deferral)
    return day ? [{ entry_date: day, lines: linesOf(dissolutionLines(schedule, month.amount, '')) ?? [] }] : []
  })
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, postings.map((posting) => posting.entry_date))
  return filed.size > 0 ? plainWarnings(ctx, postings, filed) : []
}

/**
 * A manual periodisering created (createManualAccrualSchedule): the approval
 * creates it and at once posts every month that is due (dueMonthsWarnings).
 * The staged dry run states the schedule, its release day (none: the first
 * of each month) and its months. The lock date and the fiscal years are read
 * only when a month is due.
 */
async function manualScheduleWarnings(ctx: FiledVatNoteContext, preview: Bag): Promise<VoucherWarning[]> {
  const { direction, balanceAccount, targetAccount, posting_floor_date: floor } = preview
  if (
    (direction !== 'expense' && direction !== 'revenue') ||
    typeof balanceAccount !== 'string' ||
    typeof targetAccount !== 'string' ||
    typeof floor !== 'string'
  ) {
    return []
  }
  const schedule: ScheduleOfMonths = {
    direction,
    balance_account: balanceAccount,
    target_account: targetAccount,
    posting_floor_date: floor,
    release_day: typeof preview.releaseDay === 'number' ? preview.releaseDay : null,
    dimensions: {},
  }
  const months = (Array.isArray(preview.installments) ? preview.installments : []).flatMap((month): ScheduleMonth[] => {
    const row = bag(month)
    const amount = Number(row?.amount)
    return row && typeof row.period_month === 'string' && amount > 0 ? [{ period_month: row.period_month, amount }] : []
  })
  return dueMonthsWarnings(ctx, schedule, months)
}

/**
 * A periodisering re-planned (replanRemainingInstallments): the months its
 * new plan has already reached are posted at once, as at creation
 * (dueMonthsWarnings, by the schedule's own accounts, floor and new release
 * day). A re-plan is a deferral's (planReplan refuses an upplupen one), so a
 * month is due on its release day: the cheap question is asked of the days
 * the staged dry run states (booking_date) before the schedule is read, and
 * a customer invoice's periodisering with moms moves nothing (readAsSale).
 */
async function replanWarnings(ctx: FiledVatNoteContext, scheduleId: string, preview: Bag): Promise<VoucherWarning[]> {
  const releaseDay = typeof preview.release_day_after === 'number' ? preview.release_day_after : null
  const today = todayIsoStockholm()
  const { deferralReleaseDate } = await import('@/lib/bookkeeping/accruals/compute')
  const due = (Array.isArray(preview.after) ? preview.after : []).flatMap((month): Array<ScheduleMonth & { date: string }> => {
    const row = bag(month)
    const amount = Number(row?.amount)
    return row && typeof row.period_month === 'string' && typeof row.booking_date === 'string' && amount > 0 &&
      deferralReleaseDate(row.period_month, releaseDay) <= today
      ? [{ period_month: row.period_month, amount, date: row.booking_date }]
      : []
  })
  if (due.length === 0) return []
  // A month whose year is closed lands on the next open year's first day, so
  // the first day of every later year is asked too.
  const { data: years, error: yearsError } = await ctx.supabase
    .from('fiscal_periods')
    .select('period_start')
    .eq('company_id', ctx.companyId)
    .gt('period_start', due[0].date)
  if (yearsError) throw new Error(yearsError.message)
  const starts = ((years ?? []) as Array<{ period_start: string }>).map((year) => year.period_start)
  const asked = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [...due.map((month) => month.date), ...starts])
  if (asked.size === 0) return []
  const { data, error } = await ctx.supabase
    .from('accrual_schedules')
    .select('direction, balance_account, target_account, posting_floor_date, dimensions, invoice_id')
    .eq('id', scheduleId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const schedule = data as (ScheduleOfMonths & { invoice_id: string | null }) | null
  if (!schedule || (await readAsSale(ctx, scheduleId, schedule))) return []
  return dueMonthsWarnings(ctx, { ...schedule, release_day: releaseDay }, due)
}

/** Whether the declaration reads this schedule's months as a customer invoice's sale (with moms): its own test. */
async function readAsSale(
  ctx: FiledVatNoteContext,
  scheduleId: string,
  schedule: Pick<AccrualSchedule, 'direction'> & { invoice_id: string | null },
): Promise<boolean> {
  if (schedule.direction !== 'revenue' || !schedule.invoice_id) return false
  const { data, error } = await ctx.supabase
    .rpc('vat_invoice_deferral_schedules', { p_company_id: ctx.companyId })
    .eq('invoice_id', schedule.invoice_id)
  if (error) throw new Error(error.message)
  return ((data ?? []) as Array<{ schedule_id?: unknown; with_moms?: unknown }>).some(
    (row) => row.schedule_id === scheduleId && row.with_moms === true,
  )
}

/**
 * A manual periodisering undone (cancelManualSchedule, cancelSchedules):
 * every month it posted, as the books carry it now (liveMonths), is
 * stornoed on the day of the approval when that day lies in the month's own
 * fiscal year, else on the month's own date, and only where a storno can
 * post (monthStornos). The day of the approval lies in no filed period, so
 * the cheap question is asked of the months' own dates first. An invoice's
 * plan is taken too, to finish its credit: a customer invoice's with moms
 * moves nothing (readAsSale).
 */
async function scheduleUndoWarnings(ctx: FiledVatNoteContext, scheduleId: string, entryIds: readonly string[]): Promise<VoucherWarning[]> {
  const months = await liveMonths(ctx, entryIds)
  // A storno lies on its month's own date or on the day of the approval,
  // which no filed period holds: the record read for the own dates answers both.
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, months.map((month) => month.entry_date))
  if (filed.size === 0) return []
  const { data: schedule, error } = await ctx.supabase
    .from('accrual_schedules')
    .select('direction, invoice_id')
    .eq('id', scheduleId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (schedule && (await readAsSale(ctx, scheduleId, schedule))) return []
  return plainWarnings(ctx, await monthStornos(ctx, months, todayIsoStockholm()), filed)
}

/** Placeholder batch id for vouchers prepared to be judged: nothing is written. */
const JUDGED_IMPORT_ID = '00000000-0000-0000-0000-000000000000'

/** Every day from `start` to `end`, both included, at most a räkenskapsår's 18 months. */
function daysOf(start: string, end: string): string[] {
  const days: string[] = []
  for (let day = start; day <= end && days.length < 550; day = addDaysIso(day, 1)) days.push(day)
  return days
}

/**
 * An SIE file read in (commitImportSie, the durable job): every #VER the
 * job books, prepared as the job prepares it (prepareSIEVouchers: the
 * mappings applied, a voucher it cannot book left out, an öresutjämning
 * added), on its own date; for a first import the omföringsverifikation the
 * job books on the year's last day when it left vouchers out
 * (buildSIEMigrationAdjustmentEntry); for a file that tops up an imported
 * year, only the vouchers the books do not hold (the append's own verdicts
 * and selection). An ingående balans, the file's #IB or a #VER the job reads
 * as one, is never a change one can name.
 *
 * The cheap question first, before the file is parsed again: every day of
 * the year staging resolved for it (preview_data.fiscal_year: the file's
 * #RAR, else the company's year that holds its dates), which holds every
 * voucher the job books (validateSIEJobInput). A year without a filed period
 * goes on only when a filed one comes after it and the file books on 242x: an
 * advance changes the period it is delivered in. Then every voucher dated in
 * a filed period is judged against one read of the company's VAT setup
 * (filedPeriodVouchersWarning), a first import's by the kontoplan as it
 * leaves it (importedKontoplan): an account it creates or gives a reviewed
 * momskod is read as the declaration will read it.
 */
async function sieImportWarnings(ctx: FiledVatNoteContext, params: Bag, preview: Bag): Promise<VoucherWarning[]> {
  const content = params.file_content
  if (typeof content !== 'string' || !Array.isArray(params.mappings)) return []
  // An append books the file's vouchers whatever the flag says (appendJobOptions).
  const append = params.on_existing_year === 'append'
  const year = bag(preview.fiscal_year)
  const stated = typeof year?.start === 'string' && typeof year.end === 'string' ? { start: year.start, end: year.end } : null
  const inYear = stated ? await filedVatPeriodsReached(ctx.supabase, ctx.companyId, daysOf(stated.start, stated.end)) : null
  const mappings = params.mappings as AccountMapping[]
  const onAdvances = hasCustomerAdvanceLine(mappings.map((mapping) => ({ account_number: mapping.targetAccount })))
  if (inYear && inYear.filed.size === 0 && !(onAdvances && inYear.before.size > 0)) return []
  const [{ SIEImportFlagsSchema }, { parseSIEFile, getEffectiveOpeningBalances }, sie, { mappingsToMap }, { applySIEFiscalYear, resolveSIEFiscalYear },
    { appendBooksByMonth }, { splitVouchersByMonth }] =
    await Promise.all([
      import('@/lib/api/schemas'),
      import('@/lib/import/sie-parser'),
      import('@/lib/import/sie-import'),
      import('@/lib/import/account-mapper'),
      import('@/lib/import/sie-jobs'),
      import('@/lib/import/sie-append'),
      import('@/lib/import/sie-voucher-months'),
    ])
  // What the approval imports, read as commitImportSie reads it.
  const flags = SIEImportFlagsSchema.safeParse({ importTransactions: params.import_transactions, updateAccountNames: params.update_account_names })
  if (!flags.success || (!append && !flags.data.importTransactions)) return []
  let parsed = parseSIEFile(content)
  // A file without #RAR takes the year staging resolved, as the job does.
  if (stated) applySIEFiscalYear(parsed, stated)
  else await resolveSIEFiscalYear(ctx.supabase, ctx.companyId, parsed)
  // Every row in the month the job books it.
  const asked = typeof params.split_vouchers_by_month === 'boolean' ? params.split_vouchers_by_month : undefined
  const file = parsed
  const byMonth = append ? await appendBooksByMonth(ctx.supabase, ctx.companyId, file, asked) : asked === true
  const accountMap = mappingsToMap(mappings)
  if (byMonth) parsed = splitVouchersByMonth(file, accountMap)
  const series = typeof params.voucher_series === 'string' ? params.voucher_series : 'B'
  // An append reads its file whole (planSIEAppend), an import as it is split (snapshotSource).
  const hasCurrentYearIb = getEffectiveOpeningBalances(append ? file : parsed).balances.length > 0
  const prepare = (vouchers: SIEVoucher[], startOrdinal: number) =>
    sie.prepareSIEVouchers({ ...file, vouchers }, accountMap, series, JUDGED_IMPORT_ID, { startOrdinal, hasCurrentYearIb, accountIds: new Map() })
  const prepared = prepare(parsed.vouchers, 0)
  const vouchers = prepared.preparedEntries.filter((entry) => entry.sourceType === 'import')
  const filed = inYear?.filed ?? (await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, vouchers.map((entry) => entry.date)))
  // With every voucher on 242x: a delivery in a filed period is read with the
  // advance the file pays it by, whatever period that one is in.
  const toJudge = vouchers.filter((entry) => filed.has(entry.date) || hasCustomerAdvanceLine(entry.lines))
  let posted: VoucherBlockWarningInput[] = toJudge
    .map((entry) => ({ entry_date: entry.date, lines: linesOf(entry.lines) ?? [] }))
  // An append carries none of the file's names and sets no momskod on an
  // account already there (appendJobOptions, finalize); every import creates
  // the accounts the kontoplan lacks.
  const kontoplanAfter = await importedKontoplan(ctx, mappings, { reviewed: !append, names: !append && flags.data.updateAccountNames })
  if (append) {
    const added = await appendedVouchers(ctx, file, accountMap, toJudge, {
      byMonth, includePossibleDuplicates: params.include_possible_duplicates === true,
      prepare: (some, startOrdinal) => prepare(some, startOrdinal).preparedEntries,
    })
    posted = added.map((entry) => ({ entry_date: entry.date, lines: linesOf(entry.lines) ?? [] }))
  } else {
    // The omföringsverifikation for the vouchers left out, built as the job
    // builds it from the whole year's prepared vouchers (sie-job-preparation.ts).
    const yearEnd = parsed.stats.fiscalYearEnd
    const skipped = prepared.skippedDetails.filter((skip) => sie.SIE_ADJUSTED_SKIP_REASONS.has(skip.reason))
    if (yearEnd && skipped.length > 0 && filed.has(yearEnd)) {
      const movements = new Map<string, number>()
      for (const entry of prepared.preparedEntries) {
        for (const line of entry.lines) {
          movements.set(line.account_number, roundOre((movements.get(line.account_number) ?? 0) + line.debit_amount - line.credit_amount))
        }
      }
      const effective = getEffectiveOpeningBalances(parsed).balances
      const balances = sie.sieBookedBalances(parsed, effective, effective.length > 0)
      const closingAccount = resultClosingAccounts(await resolveCompanyEntityType(ctx.supabase, ctx.companyId)).closing
      const resultClosing = sie.resultClosingMovementsOf(prepared.preparedEntries, yearEnd, closingAccount)
      const adjustment = sie.buildSIEMigrationAdjustmentEntry('', balances, accountMap, movements, skipped, skipped.length, resultClosing,
        undefined, sie.sourceVouchersOf(parsed.vouchers, skipped, accountMap))
      const lines = adjustment.input ? postedLinesOf(adjustment.input.lines) : null
      if (adjustment.input && lines) posted.push({ entry_date: adjustment.input.entry_date, lines })
    }
  }
  return plainWarnings(ctx, posted, filed, { kontoplanAfter })
}

/**
 * The kontoplan as an import leaves it, for the declaration's reading of
 * its vouchers: every mapped account the kontoplan lacks, as the job creates
 * it (buildSIEAccountRows, createMetadata); for a first import also the
 * reviewed momskod of an account mapped to itself on the account already
 * there (`reviewed`: buildSIEVatDefaults, the vat_defaults step) and the
 * file's names (`names`: buildSIEAccountNames, the account_names step),
 * which the declaration reads for an account without a momskod. An account
 * in a VAT registration abroad keeps its momskod, as the job leaves it.
 */
async function importedKontoplan(
  ctx: FiledVatNoteContext,
  mappings: AccountMapping[],
  steps: { reviewed: boolean; names: boolean },
): Promise<KontoplanAfter> {
  const { buildSIEAccountNames, buildSIEAccountRows, buildSIEVatDefaults } = await import('@/lib/import/account-sync')
  const created = buildSIEAccountRows(ctx.companyId, ctx.userId, mappings)
  const reviewed: ReadonlyMap<string, { treatment: string | null; rate: number | null }> = steps.reviewed
    ? buildSIEVatDefaults(mappings)
    : new Map()
  const names: ReadonlyMap<string, string> = steps.names ? buildSIEAccountNames(mappings) : new Map()
  return (rows) => {
    const present = new Set(rows.map((row) => row.account_number))
    return [
      ...rows,
      ...created
        .filter((row) => !present.has(row.account_number))
        .map((row) => ({
          account_number: row.account_number,
          account_name: row.account_name,
          account_class: row.account_class,
          default_vat_treatment: row.default_vat_treatment,
          default_vat_rate: row.default_vat_rate,
          vat_box: null,
        })),
    ].map((row): DynamicVatAccountRow => {
      const set = row.default_vat_treatment === 'foreign_registration' ? undefined : reviewed.get(row.account_number)
      const name = names.get(row.account_number)
      return {
        ...row,
        ...(set ? { default_vat_treatment: set.treatment, default_vat_rate: set.rate } : {}),
        ...(name ? { account_name: name } : {}),
      }
    })
  }
}

/**
 * Of the prepared vouchers given, those an append adds: the year's verdicts
 * on them (sie_append_plan, what the books already hold) and the append's
 * selection, as the job's preparation reads them per group. One given is a
 * month of its voucher when the append books by month; the verdict is asked
 * for on the whole of it.
 */
async function appendedVouchers(
  ctx: FiledVatNoteContext,
  file: ParsedSIEFile,
  accountMap: Map<string, string>,
  vouchers: SIEPreparedEntry[],
  { byMonth, includePossibleDuplicates, prepare }: {
    byMonth: boolean
    includePossibleDuplicates: boolean
    prepare: (vouchers: SIEVoucher[], startOrdinal: number) => SIEPreparedEntry[]
  },
): Promise<SIEPreparedEntry[]> {
  const { fiscalYearStart: start, fiscalYearEnd: end } = file.stats
  if (!start || !end || vouchers.length === 0) return []
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('id')
    .eq('company_id', ctx.companyId)
    .lte('period_start', start)
    .gte('period_end', end)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const periodId = (data as { id?: unknown } | null)?.id
  if (typeof periodId !== 'string') return []
  const [{ prepareSIEAppendParts, readSIEAppendVerdicts, selectSIEAppendEntries, numberedVouchersOf, yearRowMonths }, { voucherMonthsOf }] =
    await Promise.all([import('@/lib/import/sie-append'), import('@/lib/import/sie-voucher-months')])
  const program = file.header.program ?? null
  const readsParts = byMonth ||
    (voucherMonthsOf(file) !== null && (await yearRowMonths(ctx.supabase, ctx.companyId, periodId, program)).booked)
  const wholes = prepare(file.vouchers, 0)
  const parts = readsParts
    ? prepareSIEAppendParts(file, wholes, { mapped: accountMap, startOrdinal: 0, partOrdinal: file.vouchers.length }, prepare).parts : undefined
  // A month's ordinal is the one splitVouchersByMonth gave it, here as in the parts.
  const given = new Set(vouchers.map((entry) => entry.sourceOrdinal))
  const asked = wholes.filter(({ sourceOrdinal }) =>
    given.has(sourceOrdinal) || parts?.get(sourceOrdinal)?.some((part) => given.has(part.sourceOrdinal)))
  const verdicts = await readSIEAppendVerdicts(ctx.supabase, ctx.companyId, periodId, program, asked,
    async () => numberedVouchersOf(file.vouchers), parts)
  return selectSIEAppendEntries(asked, verdicts, (ordinal) => file.vouchers[ordinal], accountMap, { includePossibleDuplicates },
    byMonth ? parts : undefined).entries.filter((entry) => given.has(entry.sourceOrdinal))
}

/** How many of an import's verifikat an undo's note reads at most; past it, it says nothing. */
const UNDO_JUDGED_MAX = 5000

/**
 * An SIE import undone (requestSIEImportAction, the batch storno): every
 * verifikat the import posted is stornoed on its own date (assertStornoTarget
 * dates a storno like its original). The cheap question first: every day of
 * the import's year against the filing record; only then are the import's
 * verifikat in the filed periods read, at most UNDO_JUDGED_MAX of them
 * (beyond that the note says nothing rather than slow the staging), each
 * with all its lines (withAllLines), and their stornos judged against one
 * read of the company's VAT setup, with those of its advances from customers
 * dated before a filed period (importedAdvancesOn). Its ingående balans moves
 * no ruta one can name.
 */
async function sieUndoWarnings(ctx: FiledVatNoteContext, importId: string): Promise<VoucherWarning[]> {
  const { supabase, companyId } = ctx
  const { data, error } = await supabase
    .from('sie_imports')
    .select('fiscal_year_start, fiscal_year_end')
    .eq('id', importId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const year = data as { fiscal_year_start?: unknown; fiscal_year_end?: unknown } | null
  const start = year?.fiscal_year_start
  const end = year?.fiscal_year_end
  if (typeof start !== 'string' || typeof end !== 'string') return []
  const { filed, before } = await filedVatPeriodsReached(supabase, companyId, daysOf(start.slice(0, 10), end.slice(0, 10)))
  const inFiled = filed.size > 0 ? await importedVerifikatOn(ctx, importId, filed) : []
  if (!inFiled) return []
  const advances = await importedAdvancesOn(ctx, importId, new Set([...before].filter((date) => !filed.has(date))))
  const stornos = [...inFiled, ...advances].flatMap((entry) => {
    const lines = postedLinesOf(entry.lines)
    return lines ? [{ entry_date: entry.entry_date, lines: mirrored(lines), storno: true, reverses_id: entry.id }] : []
  })
  return stornos.length > 0 ? plainWarnings(ctx, stornos, filed) : []
}

type ImportedEntry = { id: string; entry_date: string; source_type: string | null; lines: unknown[] | null }

/** The import's verifikat dated in a filed period, whole. Null, and logged, when they are too many to read. */
async function importedVerifikatOn(
  { supabase, companyId, log }: FiledVatNoteContext,
  importId: string,
  filed: ReadonlyMap<string, FiledVatPeriod>,
): Promise<ImportedEntry[] | null> {
  const dates = [...filed.keys()].sort()
  // How many there are, before any is read: past the bound the note says nothing.
  const { count, error: countError } = await supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('import_batch_id', importId)
    .eq('status', 'posted')
    .gte('entry_date', dates[0])
    .lte('entry_date', dates[dates.length - 1])
  if (countError) throw new Error(countError.message)
  if ((count ?? 0) > UNDO_JUDGED_MAX) {
    log.warn('filed VAT period note left out: the undone import holds too many verifikat in filed periods', { importId })
    return null
  }
  const entries = await fetchAllRows<ImportedEntry>(
    ({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, entry_date, source_type, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
        .eq('company_id', companyId)
        .eq('import_batch_id', importId)
        .eq('status', 'posted')
        .gte('entry_date', dates[0])
        .lte('entry_date', dates[dates.length - 1])
        .order('id')
        .range(from, to),
    { maxRows: UNDO_JUDGED_MAX },
  )
  const { withAllLines } = await import('@/lib/bookkeeping/entry-lines')
  return mapWithConcurrency(
    entries.filter((entry) => entry.source_type !== 'opening_balance' && filed.has(entry.entry_date)),
    JUDGED_AT_ONCE,
    (entry) => withAllLines(supabase, entry, 'account_number, debit_amount, credit_amount'),
  )
}

/**
 * The import's verifikat on 242x dated on one of `days`, whole. The days lie
 * in no filed period but before one: an advance taken back there changes the
 * filed period it was delivered in (vouchersAdvanceChanges).
 */
async function importedAdvancesOn(
  { supabase, companyId }: FiledVatNoteContext,
  importId: string,
  days: ReadonlySet<string>,
): Promise<ImportedEntry[]> {
  if (days.size === 0) return []
  const last = [...days].reduce((a, b) => (a > b ? a : b))
  const advances = (await fetchCustomerAdvanceHistory(supabase, companyId, last))
    .filter((entry) => entry.status === 'posted' && !entry.openingBalance && days.has(entry.entry_date))
  const imported = await readInSlices<{ id: string }>(advances.map((entry) => entry.id), (slice) =>
    supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('import_batch_id', importId).in('id', slice),
  )
  if (imported.error) throw new Error(imported.error.message)
  const ids = new Set(imported.data.map((entry) => entry.id))
  return advances.filter((entry) => ids.has(entry.id))
}

/** What approving each judged operation type posts, read off the staged row. */
const PLANS: Readonly<Record<string, (op: StagedOperation) => Plan | BuiltPlan | null>> = {
  // categorizeMatchedTransaction books the bank row on the row's own date
  // (preview.date) with the lines the preview states.
  categorize_transaction: (op) => {
    const date = op.preview_data?.date
    const lines = postedLinesOf(op.preview_data?.lines)
    return typeof date === 'string' && lines
      ? { what: 'bokningen', dates: [date], entryId: null, posting: () => ({ entry_date: date, lines }) }
      : null
  },
  // A new samlingsverifikat posts the lines the preview states on the rows'
  // one date (lib/transactions/bulk-book.ts). A link to a verifikat already
  // posted (mode link_existing) posts nothing.
  bulk_book_transactions: (op) => {
    if (op.preview_data?.mode !== 'create_new') return null
    const date = op.preview_data?.tx_date
    const lines = postedLinesOf(op.preview_data?.lines)
    return typeof date === 'string' && lines
      ? { what: 'samlingsverifikationen', dates: [date], entryId: null, posting: () => ({ entry_date: date, lines }) }
      : null
  },
  // The storno mirrors the original on preview.reversal.entry_date, read as
  // the declaration reads a storno.
  reverse_entry: (op) => {
    const reversal = bag(op.preview_data?.reversal)
    const lines = postedLinesOf(reversal?.lines)
    const date = reversal?.entry_date
    return typeof date === 'string' && lines
      ? {
          what: 'makuleringen',
          dates: [date],
          entryId: idOf(op.params?.entry_id),
          posting: (entry) => ({ entry_date: date, lines, opening_balance: isOpeningBalance(entry), storno: true, reverses_id: idOf(op.params?.entry_id) ?? undefined }),
        }
      : null
  },
  // The storno takes the original out on its date and the corrected lines
  // (params.lines) go in on the same date: a staged rättelse has no own date.
  correct_entry: (op) => {
    const original = bag(op.preview_data?.original)
    const originalLines = postedLinesOf(original?.lines)
    const lines = postedLinesOf(op.params?.lines)
    const date = original?.entry_date
    return typeof date === 'string' && originalLines && lines
      ? {
          what: 'rättelsen',
          dates: [date],
          entryId: idOf(op.params?.entry_id),
          posting: (entry) => ({
            entry_date: date,
            lines,
            replaces: { entry_date: date, lines: originalLines },
            opening_balance: isOpeningBalance(entry),
          }),
        }
      : null
  },
  // Inline rättelse of lines: the verifikat as it stands (the resulting lines
  // without the added ones, with the struck ones back) is replaced by the
  // verifikat the rättelse leaves (resulting_lines), on its own date.
  correct_entry_lines_inline: (op) => {
    const preview = op.preview_data
    const resulting = postedLinesOf(preview?.resulting_lines)
    const struck = linesOf(preview?.struck_lines)
    const added = linesOf(preview?.added_lines)
    const date = preview?.entry_date
    if (typeof date !== 'string' || !resulting || !struck || !added || struck.length + added.length === 0) return null
    const before = [...withoutLines(resulting, added), ...struck]
    return {
      what: 'rättelsen',
      dates: [date],
      entryId: idOf(preview?.journal_entry_id),
      posting: (entry) => ({
        entry_date: date,
        lines: resulting,
        replaces: { entry_date: date, lines: before },
        opening_balance: isOpeningBalance(entry),
      }),
    }
  },
  // A redate posts a storno on the old date and the same lines on the new one.
  redate_entry: (op) => {
    const storno = bag(op.preview_data?.storno)
    const corrected = bag(op.preview_data?.corrected)
    const lines = postedLinesOf(corrected?.lines)
    const from = storno?.entry_date
    const to = corrected?.entry_date
    return typeof from === 'string' && typeof to === 'string' && lines
      ? {
          what: 'flytten',
          dates: [from, to],
          entryId: idOf(op.preview_data?.journal_entry_id) ?? idOf(op.params?.journal_entry_id),
          posting: (entry) => ({
            entry_date: to,
            lines,
            replaces: { entry_date: from, lines },
            opening_balance: isOpeningBalance(entry),
          }),
        }
      : null
  },
  // A date corrected inside the same verifikat: its lines leave the old date
  // and land on the new one. The staged row states the dates, not the lines.
  correct_entry_metadata: (op) => {
    const preview = op.preview_data
    const from = preview?.old_entry_date
    const to = preview?.new_entry_date
    const entryId = idOf(preview?.journal_entry_id)
    if (typeof from !== 'string' || typeof to !== 'string' || from === to || !entryId) return null
    return {
      what: 'datumändringen',
      dates: [from, to],
      entryId,
      posting: (entry) =>
        entry && entry.lines.length > 0
          ? {
              entry_date: to,
              lines: entry.lines,
              replaces: { entry_date: from, lines: entry.lines },
              opening_balance: isOpeningBalance(entry),
            }
          : null,
    }
  },
  // A supplier invoice from the inbox (commitCreateSupplierInvoiceFromInbox):
  // a registration of a verifikat already posted posts nothing.
  create_supplier_invoice_from_inbox: (op) => {
    const params = op.params
    return params && verifikatBuiltAtApproval(op)
      ? { what: 'leverantörsfakturans verifikation', build: (ctx) => supplierInvoiceRegistrationWarnings(ctx, params) }
      : null
  },
  send_invoice: invoiceIssue,
  mark_invoice_sent: invoiceIssue,
  // Many drafts sent at once (commitBulkSendInvoices): each one issued and
  // booked as the single send books it, when the company books at issue.
  bulk_send_invoices: (op) => {
    if (op.preview_data?.will_post_journal_entry !== true) return null
    const ids = (Array.isArray(op.params?.invoice_ids) ? (op.params.invoice_ids as unknown[]) : []).flatMap((id) => {
      const invoiceId = idOf(id)
      return invoiceId ? [invoiceId] : []
    })
    return ids.length > 0 ? { what: 'fakturornas verifikationer', build: (ctx) => bulkIssueWarnings(ctx, ids) } : null
  },
  // A payment (commitMarkInvoicePaid) posts the verifikat the preview states
  // on the payment date: under kontantmetoden the sale's revenue and moms,
  // else the bank against 1510, which moves no ruta. A deferring company's
  // unbooked invoice gets its sale verifikat first (sale_entry, on its date).
  mark_invoice_paid: (op) => payment(op, entryPreviewPosting(op.preview_data?.journal_entry_preview, op.preview_data?.payment_date)),
  // The deferred Bokför of a sent invoice (lib/invoices/book-service.ts): its
  // verifikat on the invoice date and a periodiserad line's months right
  // after, built as issuing builds them.
  book_invoice: (op) => {
    const invoiceId = idOf(op.params?.invoice_id)
    return invoiceId ? { what: 'fakturans verifikation', build: (ctx) => invoiceBookingWarnings(ctx, invoiceId) } : null
  },
  // The deferred Bokför of a supplier invoice (lib/supplier-invoices/book-service.ts):
  // the verifikat the preview states, on the invoice date.
  book_supplier_invoice: (op) =>
    statedEntries('leverantörsfakturans verifikation', [entryPreviewPosting(op.preview_data?.journal_entry)]),
  // A supplier invoice marked as paid (lib/invoices/mark-supplier-invoice-paid.ts):
  // the payment verifikat the preview states, under kontantmetoden with the
  // purchase's moms, else 2440 against the payment account, which moves no
  // ruta. A deferring company's unbooked invoice gets its registration
  // verifikat first, as stated (registration_entry).
  mark_supplier_invoice_paid: (op) =>
    statedEntries('bokningen', [
      entryPreviewPosting(op.preview_data?.registration_entry),
      entryPreviewPosting(op.preview_data?.journal_entry),
    ]),
  // The bulk Bokför of the invoice list: each invoice that would book, its
  // verifikat and its months, as the single Bokför.
  bulk_book_invoices: (op) => {
    const results = (Array.isArray(op.preview_data?.results) ? (op.preview_data.results as unknown[]) : []).flatMap((result) => {
      const item = bag(result)
      return item?.status === 'would_book' && idOf(item.id) ? [item] : []
    })
    return results.length > 0 ? { what: 'fakturornas verifikationer', build: (ctx) => bulkInvoiceWarnings(ctx, results) } : null
  },
  // Underlag booked against their bank rows (commitBulkBookInboxItems), one
  // verifikat each, built from the shared category at the click.
  bulk_book_inbox_items: (op) => {
    const params = op.params
    return params ? { what: 'bokningarna', build: (ctx) => inboxBulkBookWarnings(ctx, params) } : null
  },
  // A bank row matched to a customer invoice (commitMatchTransactionInvoice):
  // the payment verifikat on the row's date, under kontantmetoden the sale's
  // revenue and moms, else the bank against 1510 (expected_lines); a deferring
  // company's unbooked invoice gets its sale verifikat first.
  match_transaction_invoice: (op) => payment(op, expectedLinesPosting(op.preview_data?.expected_lines, op.preview_data?.transaction_date)),
  // A bank row split over several invoices (commitMatchBatchAllocate): the
  // samlingsverifikation the preview states (expected_lines on
  // expected_entry_date; under kontantmetoden the sales' revenue and moms or
  // the purchases' moms), after each deferred invoice's own verifikat it books
  // first: a supplier invoice's registration as stated, a sale as Bokför
  // books it, months included.
  match_batch_allocate: (op) => {
    const preview = op.preview_data ?? {}
    const registrations = (Array.isArray(preview.registration_entries) ? (preview.registration_entries as unknown[]) : []).map(
      (entry) => entryPreviewPosting(bag(entry)?.journal_entry),
    )
    const stated = [...registrations, expectedLinesPosting(preview.expected_lines, preview.expected_entry_date)].filter(
      (posting): posting is VoucherBlockWarningInput => posting !== null,
    )
    const saleIds = (Array.isArray(preview.sale_entries) ? (preview.sale_entries as unknown[]) : []).flatMap((entry) => {
      const id = idOf(bag(entry)?.invoice_id)
      return id ? [id] : []
    })
    if (saleIds.length === 0) return statedEntries('bokningen', stated)
    return { what: 'bokningen', build: (ctx) => salesFirstWarnings(ctx, saleIds, stated) }
  },
  // A verifikat or a bank row linked to an invoice (link_invoice_voucher,
  // link_transaction_journal_entry) posts nothing of its own; a deferring
  // company's unbooked invoice gets its sale verifikat first, months included.
  link_invoice_voucher: saleFirstLink,
  link_transaction_journal_entry: saleFirstLink,
  // A verifikat linked to a supplier invoice: a deferring company's
  // registration verifikat first, on its invoice date, as the preview states it.
  link_supplier_invoice_voucher: (op) =>
    op.preview_data?.books_registration_first === true
      ? statedEntries('leverantörsfakturans verifikation', [entryPreviewPosting(op.preview_data.registration_entry)])
      : null,
  credit_invoice: (op) => {
    const invoiceId = idOf(op.params?.invoice_id)
    const preview = op.preview_data ?? {}
    return invoiceId ? { what: 'kreditfakturan', build: (ctx) => customerCreditWarnings(ctx, invoiceId, preview) } : null
  },
  credit_supplier_invoice: (op) => {
    const supplierInvoiceId = idOf(op.params?.supplier_invoice_id)
    const preview = op.preview_data ?? {}
    return supplierInvoiceId ? { what: 'kreditfakturan', build: (ctx) => supplierCreditWarnings(ctx, supplierInvoiceId, preview) } : null
  },
  record_customer_loss: customerLossDecision,
  // A webshop order, a webshop day and a till's day (book-day services):
  // the verifikat the preview states, on its date.
  book_webshop_order: (op) => statedEntries('orderns verifikation', [entryPreviewPosting(op.preview_data?.journal_entry)]),
  book_webshop_day: (op) => statedEntries('dagens verifikation', [entryPreviewPosting(op.preview_data?.journal_entry)]),
  book_pos_sales_day: (op) => statedEntries('dagskassans verifikation', [entryPreviewPosting(op.preview_data?.journal_entry)]),
  // An SIE file read in (commitImportSie): the vouchers the job books, on
  // their own dates, prepared from the staged file as the job prepares them.
  import_sie: (op) => {
    const params = op.params
    const preview = op.preview_data ?? {}
    // A mailed SIE file's proposal (lib/import/sie-mail-proposal.ts) states
    // every verifikat its approval adds, prepared as the job prepares them,
    // and keeps the file as bytes, not as file_content.
    if (params?.on_existing_year === APPEND_IF_IMPORTED) {
      const stated = Array.isArray(preview.journal_entries) ? (preview.journal_entries as unknown[]) : []
      return statedEntries('importen', stated.map((entry) => entryPreviewPosting(entry)))
    }
    return params ? { what: 'importen', build: (ctx) => sieImportWarnings(ctx, params, preview) } : null
  },
  // An SIE import undone: the storno of each verifikat it posted, on its own date.
  undo_sie_import: (op) => {
    const importId = idOf(op.preview_data?.import_id) ?? idOf(op.params?.import_id)
    return importId ? { what: 'ångrandet av importen', build: (ctx) => sieUndoWarnings(ctx, importId) } : null
  },
  // A manual periodisering (createManualAccrualSchedule): the months already
  // due post at approval, built from the staged dry run's schedule and months.
  create_accrual_schedule: (op) => {
    const preview = op.preview_data
    return preview ? { what: 'periodiseringen', build: (ctx) => manualScheduleWarnings(ctx, preview) } : null
  },
  // A re-plan posts the months its new plan has already reached. A new name
  // alone (neither the end nor the day changes) posts nothing.
  replan_accrual_schedule: (op) => {
    const preview = op.preview_data
    if (
      preview &&
      preview.period_end_before === preview.period_end_after &&
      preview.release_day_before === preview.release_day_after
    ) {
      return null
    }
    const scheduleId = idOf(preview?.accrual_schedule_id) ?? idOf(op.params?.accrual_schedule_id)
    return preview && scheduleId ? { what: 'periodiseringen', build: (ctx) => replanWarnings(ctx, scheduleId, preview) } : null
  },
  // A periodisering undone: the storno of each month it posted.
  cancel_accrual_schedule: (op) => {
    const scheduleId = idOf(op.preview_data?.accrual_schedule_id) ?? idOf(op.params?.accrual_schedule_id)
    const entryIds = (Array.isArray(op.preview_data?.reverse_months) ? (op.preview_data.reverse_months as unknown[]) : []).flatMap(
      (month) => {
        const entryId = idOf(bag(month)?.journal_entry_id)
        return entryId ? [entryId] : []
      },
    )
    return scheduleId && entryIds.length > 0
      ? { what: 'ångrandet av periodiseringen', build: (ctx) => scheduleUndoWarnings(ctx, scheduleId, entryIds) }
      : null
  },
  // A received självfaktura under faktureringsmetoden (posts_on_approval):
  // its verifikat on the invoice date, built from the staged invoice.
  create_self_billed_invoice: (op) => {
    const params = op.params
    const preview = op.preview_data
    return params && preview?.posts_on_approval === true
      ? { what: 'självfakturans verifikation', build: (ctx) => selfBilledWarnings(ctx, params, preview) }
      : null
  },
  // An avyttring (disposeAsset): the voucher the preview states, on disposed_at.
  dispose_asset: (op) =>
    op.preview_data?.posts_journal_entry === true
      ? statedEntries('avyttringen', [expectedLinesPosting(op.preview_data.lines, op.preview_data.disposed_at)])
      : null,
  // A supplier invoice's credit undone (uncreditSupplierInvoice): the storno
  // of the credit's verifikat on its own date (storno_date), its lines read.
  uncredit_supplier_invoice: (op) => {
    const preview = op.preview_data
    const date = preview?.storno_date
    const entryId = idOf(preview?.credit_journal_entry_id)
    return preview?.posts_storno === true && typeof date === 'string' && entryId
      ? {
          what: 'ångrandet av krediteringen',
          dates: [date],
          entryId,
          posting: (entry) => (entry && entry.lines.length > 0 ? { entry_date: date, lines: mirrored(entry.lines), storno: true, reverses_id: entryId } : null),
        }
      : null
  },
  // An utlägg registered (createExpenseClaim): the verifikat the dry run
  // states, on the expense date.
  create_expense_claim: (op) =>
    statedEntries('utlägget', [entryPreviewPosting(op.preview_data?.verifikat, op.preview_data?.expense_date)]),
  // An utlägg removed: the storno of its verifikat on its own date.
  delete_expense_claim: (op) => {
    const entryId = idOf(op.preview_data?.journal_entry_id)
    return op.preview_data?.action === 'storno' && entryId
      ? { what: 'borttagningen av utlägget', build: (ctx) => ownDateStornoWarnings(ctx, entryId) }
      : null
  },
  // A draft issued through Peppol: booked as the single send books it.
  send_invoice_peppol: (op) => {
    const invoiceId = idOf(op.params?.invoice_id)
    return op.preview_data?.will_issue_invoice === true && invoiceId
      ? { what: 'fakturans verifikation', build: (ctx) => peppolIssueWarnings(ctx, invoiceId) }
      : null
  },
  // A payout from the collections provider: the voucher the preview states,
  // on the payment date. The collected payments of its cases that the
  // booking books first (bookSettlement, step C) are not judged here, for
  // the reason book_collected_payment is left out.
  book_collection_settlement: (op) =>
    op.preview_data?.already_booked === true
      ? null
      : statedEntries('avräkningen', [expectedLinesPosting(op.preview_data?.voucher_lines, op.preview_data?.payment_date)]),
}

async function readPostedEntry(supabase: SupabaseClient, companyId: string, entryId: string): Promise<PostedEntry | null> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('source_type, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const row = data as { source_type?: unknown; lines?: unknown } | null
  if (!row) return null
  return { source_type: typeof row.source_type === 'string' ? row.source_type : null, lines: linesOf(row.lines) ?? [] }
}

/** The filed declarations the warnings name, one per period, with what moves in each. */
function filedPeriodsOf(warnings: readonly VoucherWarning[]): FiledPeriodChange[] {
  const byPeriod = new Map<string, FiledPeriodChange>()
  for (const warning of warnings) {
    for (const period of (warning.details.filed_periods ?? []) as FiledPeriodChange[]) {
      const known = byPeriod.get(period.tax_period)
      if (!known) {
        byPeriod.set(period.tax_period, { ...period, rutor_change: { ...period.rutor_change } })
        continue
      }
      for (const [box, amount] of Object.entries(period.rutor_change) as Array<[keyof FiledPeriodChange['rutor_change'], number]>) {
        const sum = roundOre((known.rutor_change[box] ?? 0) + amount)
        if (sum === 0) delete known.rutor_change[box]
        else known.rutor_change[box] = sum
      }
    }
  }
  // Each warning nets its own verifikat (filedPeriodVoucherWarning); here the
  // verifikat of one approval add up, and a period where they cancel out moves nothing.
  return [...byPeriod.values()]
    .filter((period) => Object.keys(period.rutor_change).length > 0)
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
}

/** The note on a proposal, and the filed declarations it names. */
export interface StagedFiledVatNote {
  /** In Swedish, like the proposal it sits on. */
  text: string
  /** Staged as preview_data.filed_vat_periods. */
  periods: FiledPeriodChange[]
}

/**
 * The note for the stager and the approver, or null: the type is not judged,
 * the row states no lines (or names nothing to build them from), no date
 * lies in a filed period, or the approval changes the underlag for no filed
 * declaration. A check that cannot be made is no note and never stops a
 * staging.
 */
export async function stagedFiledVatNote(ctx: FiledVatNoteContext, op: StagedOperation): Promise<StagedFiledVatNote | null> {
  if (!Object.hasOwn(PLANS, op.operation_type)) return null
  const { supabase, companyId } = ctx
  try {
    const plan = PLANS[op.operation_type](op)
    if (!plan) return null
    let warnings: VoucherWarning[]
    if ('build' in plan) {
      warnings = await plan.build(ctx)
    } else {
      // The cheap question first: most proposals are dated in no filed period.
      const { filed, before } = await filedVatPeriodsReached(supabase, companyId, plan.dates)
      if (filed.size === 0 && before.size === 0) return null
      const entry = plan.entryId ? await readPostedEntry(supabase, companyId, plan.entryId) : null
      const posting = plan.posting(entry)
      if (!posting) return null
      // Only a verifikat dated in a filed period can change one, or one on 242x dated before it.
      warnings = await judged(ctx, Array.isArray(posting) ? posting : [posting], filed)
    }
    const periods = filedPeriodsOf(warnings)
    if (periods.length === 0) return null
    const [period] = periods
    const text =
      periods.length > 1
        ? `Momsdeklarationerna för ${describeFiledPeriods(periods, 'sv')} är redan inlämnade, ` +
          `och ${plan.what} ändrar underlaget för dem. Godkänns förslaget kan deklarationerna behöva rättas.`
        : `Momsdeklarationen för ${period.tax_period} är redan inlämnad (${period.filed_on}), ` +
          `och ${plan.what} ändrar underlaget för den. Godkänns förslaget kan deklarationen behöva rättas.`
    return { text, periods }
  } catch (err) {
    ctx.log.warn('filed VAT period note could not be read while staging', {
      operationType: op.operation_type,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
