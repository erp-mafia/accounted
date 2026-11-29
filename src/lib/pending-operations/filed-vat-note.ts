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
 * The declaration reads a verifikat whole: whether it is a momsredovisning,
 * or an ingående balans, is decided by the verifikat, not by the lines a
 * rättelse changes. So a rättelse is judged as the verifikat before and
 * after, and the verifikat a correction touches is read for its source type,
 * only once a date is known to lie in a filed period.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { VoucherBlockWarningInput } from '@/lib/bookkeeping/voucher-block-warnings'
import type { PlausibilityLine, VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { itemHasAccrual, suggestBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import { resolveSekAmount } from '@/lib/bookkeeping/currency-utils'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import type { OperationContext } from '@/lib/operations/types'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { BulkBookInboxInput } from '@/lib/transactions/categorize-core'
import { filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'
import {
  describeFiledPeriods,
  filedPeriodVoucherWarning,
  type FiledPeriodChange,
} from '@/lib/vat/voucher-filed-period-warning'
import type { EntityType, Invoice, InvoiceItem } from '@/types'
import { verifikatBuiltAtApproval } from './built-at-approval'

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

interface Plan {
  /** What the note calls the operation: "bokningen", "rättelsen", "fakturans verifikation", ... */
  what: string
  /** Every date the approval posts on. */
  dates: string[]
  /** The verifikat the operation corrects, read only when a date lies in a filed period. */
  entryId: string | null
  /** What the approval posts, given that verifikat (null when there is none or it could not be read): one verifikat or several. */
  posting: (entry: PostedEntry | null) => VoucherBlockWarningInput | VoucherBlockWarningInput[] | null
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

/** The verifikat of each posting, judged by the VAT block's one check: only those dated in a filed period. */
async function judged(
  ctx: FiledVatNoteContext,
  postings: readonly VoucherBlockWarningInput[],
  filed: ReadonlyMap<string, unknown>,
): Promise<VoucherWarning[]> {
  const answers = await Promise.all(
    postings
      .filter((posting) => filed.has(posting.entry_date) || (!!posting.replaces && filed.has(posting.replaces.entry_date)))
      .map((posting) => filedPeriodVoucherWarning(ctx.supabase, ctx.companyId, posting)),
  )
  return answers.filter((warning): warning is VoucherWarning => warning !== null)
}

/** The lines of a verifikat, debit and credit swapped: what a credit note books against the original's. */
function mirrored(lines: readonly PlausibilityLine[]): PlausibilityLine[] {
  return lines.map((line) => ({ account_number: line.account_number, debit_amount: line.credit_amount, credit_amount: line.debit_amount }))
}

type InvoiceToBook = Invoice & { customer?: { name?: string | null } | null; items?: InvoiceItem[] | null }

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
  const momsfri = (invoice.items ?? []).filter(
    (item) => itemHasAccrual(item) && item.line_type !== 'text' && !item.deduction_type && Number(item.vat_rate ?? 0) === 0,
  )
  if (momsfri.length === 0) return []
  const [{ resolveRevenueTarget }, { computeInstallments }, { installmentDueDate, installmentEntryDate }] = await Promise.all([
    import('@/lib/bookkeeping/accruals/from-invoices'),
    import('@/lib/bookkeeping/accruals/compute'),
    import('@/lib/bookkeeping/accruals/service'),
  ])
  const postings: VoucherBlockWarningInput[] = []
  for (const item of momsfri) {
    const target = resolveRevenueTarget(item, invoice.vat_treatment, entityType)
    if (target.special) continue
    const schedule = {
      direction: 'revenue' as const,
      balance_account: item.accrual_balance_account ?? suggestBalanceAccount('revenue', target.account),
      posting_floor_date: invoice.invoice_date,
      release_day: null,
    }
    const total = roundOre(resolveSekAmount(item.line_total, null, invoice.currency, invoice.exchange_rate))
    for (const month of computeInstallments(total, item.accrual_period_start as string, item.accrual_period_end as string)) {
      if (month.amount === 0 || installmentDueDate(schedule, month.period_month) > today) continue
      postings.push({
        entry_date: installmentEntryDate(schedule, month.period_month, null),
        lines: [
          { account_number: schedule.balance_account, debit_amount: month.amount, credit_amount: 0 },
          { account_number: target.account, debit_amount: 0, credit_amount: month.amount },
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
  if (!invoice) return []
  const entityType = await resolveCompanyEntityType(ctx.supabase, ctx.companyId)
  const months = await periodisedMonths(invoice, entityType, todayIsoStockholm())
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, [invoice.invoice_date, ...months.map((month) => month.entry_date)])
  if (filed.size === 0) return []
  const own = filed.has(invoice.invoice_date) ? await invoiceVerifikat(ctx, invoice, entityType) : null
  return judged(ctx, [...(own ? [own] : []), ...months], filed)
}

/**
 * A kreditfaktura on a customer invoice (commitCreditInvoice): an unbooked
 * original of a deferring company is booked first, on its invoice date, as
 * Bokför books it; the credit note is dated the day it is approved and its
 * verifikat reverses the original's (createCreditNoteJournalEntry), so it
 * moves the same rutor the other way. Judged with the day it is staged.
 */
async function customerCreditWarnings(ctx: FiledVatNoteContext, invoiceId: string, preview: Bag): Promise<VoucherWarning[]> {
  const booksFirst = preview.books_original_first === true
  if (!booksFirst && preview.posts_journal_entry !== true) return []
  const invoice = await readInvoiceToBook(ctx, invoiceId)
  if (!invoice) return []
  const creditDate = todayIsoStockholm()
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, booksFirst ? [creditDate, invoice.invoice_date] : [creditDate])
  if (filed.size === 0) return []
  const original = booksFirst
    ? await invoiceVerifikat(ctx, invoice, await resolveCompanyEntityType(ctx.supabase, ctx.companyId))
    : invoice.journal_entry_id
      ? await postedPosting(ctx, invoice.journal_entry_id)
      : null
  if (!original) return []
  return judged(ctx, [...(booksFirst ? [original] : []), { entry_date: creditDate, lines: mirrored(original.lines) }], filed)
}

/**
 * A kreditfaktura on a supplier invoice (creditSupplierInvoice): an unbooked
 * original is booked first on its own date (the staged original_journal_entry,
 * the Bokför step's dry run), and the credit verifikat reverses the original's
 * rows on the staged credit_date, a date the inbox reading or the caller may
 * set in the past.
 */
async function supplierCreditWarnings(ctx: FiledVatNoteContext, supplierInvoiceId: string, preview: Bag): Promise<VoucherWarning[]> {
  const creditDate = preview.credit_date
  if (typeof creditDate !== 'string' || preview.posts_journal_entry !== true) return []
  const first = preview.books_original_first === true ? entryPreviewPosting(preview.original_journal_entry) : null
  const filed = await filedVatPeriodsOfDates(ctx.supabase, ctx.companyId, first ? [creditDate, first.entry_date] : [creditDate])
  if (filed.size === 0) return []
  let original = first
  if (!original) {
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
  if (!original) return []
  return judged(ctx, [...(first ? [first] : []), { entry_date: creditDate, lines: mirrored(original.lines) }], filed)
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
  // The storno mirrors the original on preview.reversal.entry_date.
  reverse_entry: (op) => {
    const reversal = bag(op.preview_data?.reversal)
    const lines = postedLinesOf(reversal?.lines)
    const date = reversal?.entry_date
    return typeof date === 'string' && lines
      ? {
          what: 'makuleringen',
          dates: [date],
          entryId: idOf(op.params?.entry_id),
          posting: (entry) => ({ entry_date: date, lines, opening_balance: isOpeningBalance(entry) }),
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
  // A payment (commitMarkInvoicePaid) posts the verifikat the preview states
  // on the payment date: under kontantmetoden the sale's revenue and moms,
  // else the bank against 1510, which moves no ruta. A deferring company's
  // unbooked invoice gets its sale verifikat first (sale_entry, on its date).
  mark_invoice_paid: (op) =>
    statedEntries('bokningen', [
      op.preview_data?.books_sale_first === true ? entryPreviewPosting(op.preview_data.sale_entry) : null,
      entryPreviewPosting(op.preview_data?.journal_entry_preview, op.preview_data?.payment_date),
    ]),
  // The deferred Bokför (lib/invoices/book-service.ts, lib/supplier-invoices/
  // book-service.ts): the verifikat the preview states, on the invoice date.
  // The deferred Bokför of a sent invoice: its verifikat on the invoice date
  // (the preview states it) and a periodiserad line's months right after,
  // built as issuing builds them.
  book_invoice: (op) => {
    const invoiceId = idOf(op.params?.invoice_id)
    return invoiceId ? { what: 'fakturans verifikation', build: (ctx) => invoiceBookingWarnings(ctx, invoiceId) } : null
  },
  book_supplier_invoice: (op) =>
    statedEntries('leverantörsfakturans verifikation', [entryPreviewPosting(op.preview_data?.journal_entry)]),
  // The bulk Bokför of the invoice list: one verifikat per invoice that would book.
  bulk_book_invoices: (op) =>
    statedEntries(
      'fakturornas verifikationer',
      (Array.isArray(op.preview_data?.results) ? (op.preview_data.results as unknown[]) : []).map((result) =>
        bag(result)?.status === 'would_book' ? entryPreviewPosting(bag(result)?.journal_entry) : null,
      ),
    ),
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
  match_transaction_invoice: (op) =>
    statedEntries('bokningen', [
      op.preview_data?.books_sale_first === true ? entryPreviewPosting(op.preview_data.sale_entry) : null,
      expectedLinesPosting(op.preview_data?.expected_lines, op.preview_data?.transaction_date),
    ]),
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
      const filed = await filedVatPeriodsOfDates(supabase, companyId, plan.dates)
      if (filed.size === 0) return null
      const entry = plan.entryId ? await readPostedEntry(supabase, companyId, plan.entryId) : null
      const posting = plan.posting(entry)
      if (!posting) return null
      // Only a verifikat with a date in a filed period can change one.
      const postings = (Array.isArray(posting) ? posting : [posting]).filter(
        (one) => filed.has(one.entry_date) || (!!one.replaces && filed.has(one.replaces.entry_date)),
      )
      const answers = await Promise.all(postings.map((one) => filedPeriodVoucherWarning(supabase, companyId, one)))
      warnings = answers.filter((warning): warning is VoucherWarning => warning !== null)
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
