/**
 * Recurring invoice schedule service.
 *
 * Two public functions:
 *  - executeRecurringSchedule: spawn one invoice from a schedule, optionally
 *    sending it. Used by the daily cron and by a manual "run now" admin
 *    action.
 *  - computeNextRunDate: pure date helper. Given a reference date,
 *    day_of_month and interval_months, return the next date the schedule
 *    should run. Day-of-month values >28 are clamped to the last day of
 *    shorter months; the schedule keeps its original day_of_month so it
 *    jumps back in months that have it.
 *  - rollNextRunDateForward: pure date helper for stale schedules. Advances
 *    a missed next_run_date in whole intervals so a quarterly or yearly
 *    schedule keeps its month phase across an outage or a pause.
 */

import { dbError } from '@/lib/errors/db-error'
import type { SupabaseClient } from '@supabase/supabase-js'
import { eventBus } from '@/lib/events'
import { emitInvoiceSent } from '@/lib/invoices/invoice-sent-event'
import {
  deriveInvoiceVatHeader,
  getPermittedVatRates,
  getVatRules,
  lineVatDefaults,
} from '@/lib/invoices/vat-rules'
import { readSmallBusinessExemption, smallBusinessExemptionApplies } from '@/lib/invoices/small-business-exemption'
import { isKronorCurrency, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { ensureInvoiceNumber } from '@/lib/invoices/ensure-invoice-number'
import {
  applyRecurringPlaceholders,
  buildRecurringPlaceholderValues,
} from '@/lib/invoices/recurring-placeholders'
import { isTextLine, splitScheduleLines, takeOneOffLines } from '@/lib/invoices/recurring-schedule-items'
import {
  periodBeganBeforeInvoiceMonth,
  recurringLineAccrual,
  type RecurringLineAccrual,
} from '@/lib/invoices/recurring-accrual'
import { invoiceLineAccrualRefusals } from '@/lib/bookkeeping/accruals/line-eligibility'
import { accrualMonthSplit } from '@/lib/bookkeeping/accruals/stated-period'
import { isZeroRatedInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { requireAccountingMethod } from '@/lib/company/accounting-method'
import { isBalanceSheetAccount } from '@/lib/invoices/posting-account'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { roundOre } from '@/lib/money'
import { yourReferenceForNewInvoice } from '@/lib/customers/invoice-reference'
import { customerInvoiceMarking } from '@/lib/customers/invoice-marking'
import { invoicePdfFilename } from '@/lib/invoices/pdf-filename'
import {
  archiveIssuedInvoicePdf,
  issuable,
  markInvoiceSentAndBook,
  restoreUnbookedDraft,
} from '@/lib/invoices/issue-and-book-invoice'
import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { recurringSendWay, sendRecurringInvoiceByWay, wayFailedWarning } from '@/lib/invoices/recurring-send-way'
import { applyPaymentLinkToInvoice } from '@/lib/extensions/payment-links'
import { getEmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { resolveInvoiceSender } from '@/lib/email/invoice-sender'
import { freeEmailLimitRefusal } from '@/lib/usage/free-email'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailText,
  generateInvoiceEmailSubject,
} from '@/lib/email/invoice-templates'
import { resolveInvoiceEmailLook } from '@/lib/email/invoice-email-look'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import {
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
} from '@/lib/invoices/invoice-deliveries'
import {
  exceedsInvoiceEmailRecipientLimit,
  invoiceEmailRecipientCount,
  resolveInvoiceEmailRecipients,
  resolveInvoiceReplyTo,
} from '@/lib/invoices/email-recipients'
import { snapshotInvoicePayee } from '@/lib/invoices/invoice-payee'
import { describeMissingInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { userFacingCode } from '@/lib/errors/user-facing'
import { createLogger, type Logger } from '@/lib/logger'
import { todayIsoStockholm, invoiceDueDate } from '@/lib/dates/iso'
import { consumerCreditApplies, consumerInvoiceTerms, isInvoiceFeeLine } from '@/lib/invoices/consumer-credit'
import {
  firstRunDateOnOrAfter,
  getStockholmDateHour,
  isoFromParts,
  lastDayOfMonth,
  MAX_INTERVAL_MONTHS,
} from '@/lib/invoices/recurring-run-date'

// Lives in the client-safe module now (the dialog needs Stockholm's calendar
// day too); re-exported so the cron, routes and executors keep importing it
// from here.
export { getStockholmDateHour } from '@/lib/invoices/recurring-run-date'
import type {
  ArticleType,
  Invoice,
  InvoiceItem,
  Customer,
  CompanySettings,
  RecurringInvoiceSchedule,
  RecurringInvoiceScheduleItem,
} from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'

const log = createLogger('invoices/recurring-schedule-service')

export interface ExecuteResult {
  invoiceId: string
  invoiceNumber: string | null
  autoSent: boolean
  warning: string | null
}

/** The schedule warning when auto-send stopped before anything was issued. */
const MANUAL_SEND_WARNING =
  'Auto-utskick misslyckades: fakturan finns som utkast och kan skickas manuellt.'

/** The schedule warning when a line asked for periodisering and did not get it; the reason follows. */
const NOT_ACCRUED_WARNING = 'Fakturan skapades utan periodisering'

/**
 * How one auto-send ended. `sent` means the email reached the provider;
 * `warning` is what the schedule shows (last_run_warning), also on a send
 * that went out with a follow-up step missing.
 */
interface AutoSendOutcome {
  sent: boolean
  warning?: string
}

/**
 * An auto-send stopped before anything was issued, with the reason in the
 * words every other send answers the same stop with. Nobody is there to read
 * an answer when a schedule runs, so what the schedule shows is the only place
 * the company can learn what to change before the next run.
 */
function stoppedWith(refusal: { code: string; messageSv?: string }, currency?: Invoice['currency']): AutoSendOutcome {
  const reason =
    refusal.messageSv ??
    (refusal.code === 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING' && currency
      ? describeMissingInvoicePaymentAccount(currency).sv
      : getErrorEntry(refusal.code)?.message_sv)
  return { sent: false, warning: [MANUAL_SEND_WARNING, reason].filter(Boolean).join(' ') }
}

function assertValidCadence(dayOfMonth: number, intervalMonths: number): void {
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    throw new Error(`invalid day_of_month: ${dayOfMonth}`)
  }
  if (!Number.isInteger(intervalMonths) || intervalMonths < 1 || intervalMonths > MAX_INTERVAL_MONTHS) {
    throw new Error(`invalid interval_months: ${intervalMonths}`)
  }
}

/**
 * Compute the next run date for a schedule given a reference date, the
 * stored day_of_month and interval_months. The reference is always
 * interpreted in UTC to avoid timezone surprises around the day boundary in
 * Vercel cron.
 *
 * Rules:
 *  - If reference is the same as a valid day_of_month occurrence, returns
 *    the occurrence one interval later (callers compute the FIRST run via
 *    computeInitialRunDate).
 *  - Day 29-31 in shorter months clamps to that month's last day.
 *  - The schedule's stored day_of_month is unchanged: caller passes it in.
 *  - interval_months (default 1 = monthly) is how many months to advance;
 *    the cron passes the reference on the schedule's own due date, so the
 *    month phase of a quarterly/yearly schedule is preserved.
 */
export function computeNextRunDate(
  reference: Date,
  dayOfMonth: number,
  intervalMonths = 1,
): string {
  assertValidCadence(dayOfMonth, intervalMonths)
  const refY = reference.getUTCFullYear()
  const refM = reference.getUTCMonth()
  // Advance one interval.
  const nextM = refM + intervalMonths
  const nextYear = refY + Math.floor(nextM / 12)
  const nextMonth = ((nextM % 12) + 12) % 12
  const clamped = Math.min(dayOfMonth, lastDayOfMonth(nextYear, nextMonth))
  return isoFromParts(nextYear, nextMonth, clamped)
}

/**
 * Roll a missed (or being-edited) next_run_date forward on the schedule's
 * own month grid: start from the anchor's year-month, apply day_of_month
 * (clamped per month), and advance in whole interval_months steps until the
 * result is on-or-after today (allowToday, cron's stale roll-forward) or
 * strictly after today (edits/reactivation, so nothing can trigger a
 * same-hour surprise send).
 *
 * Anchoring on the stale date rather than on today is what keeps a
 * quarterly schedule on its Jan/Apr/Jul/Oct phase: a Jan 15 run missed
 * during an outage rolls to Apr 15, not to Feb 15. For interval 1 every
 * month is on the grid, so this degenerates to the pre-interval behavior.
 */
export function rollNextRunDateForward(
  anchorDate: string,
  today: Date,
  dayOfMonth: number,
  intervalMonths = 1,
  { allowToday = false }: { allowToday?: boolean } = {},
): string {
  assertValidCadence(dayOfMonth, intervalMonths)
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(anchorDate)
  if (!match) {
    throw new Error(`invalid anchor date: ${anchorDate}`)
  }
  let year = Number(match[1])
  let month0 = Number(match[2]) - 1
  // The regex only shapes the string; reject calendar-invalid anchors like
  // 2026-13-05 or 2026-02-31 instead of silently normalizing them.
  const anchorDay = Number(match[3])
  if (month0 < 0 || month0 > 11 || anchorDay < 1 || anchorDay > lastDayOfMonth(year, month0)) {
    throw new Error(`invalid anchor date: ${anchorDate}`)
  }
  const todayIso = todayIsoStockholm(today)
  let candidate = isoFromParts(year, month0, Math.min(dayOfMonth, lastDayOfMonth(year, month0)))
  while (allowToday ? candidate < todayIso : candidate <= todayIso) {
    const m = month0 + intervalMonths
    year += Math.floor(m / 12)
    month0 = m % 12
    candidate = isoFromParts(year, month0, Math.min(dayOfMonth, lastDayOfMonth(year, month0)))
  }
  return candidate
}

/**
 * Compute the initial next_run_date when a schedule is created: start_date
 * when given, otherwise the first occurrence of day_of_month on or after
 * today (firstRunDateOnOrAfter, the rule the dialog prefills with). "Today"
 * is Stockholm's calendar day for the instant `now`, the same day the
 * start_date validation uses; reading the UTC day instead would pick
 * yesterday's occurrence between midnight and 02:00 Swedish time.
 */
export function computeInitialRunDate(
  now: Date,
  dayOfMonth: number,
  startDate?: string,
): string {
  if (startDate) return startDate
  return firstRunDateOnOrAfter(getStockholmDateHour(now).date, dayOfMonth)
}

export interface ExecuteScheduleOptions {
  /**
   * Defence-in-depth sandbox suppression (ASVS V2.3): callers that resolved
   * `isSandboxCompany` at the route level pass true to skip the auto-send
   * path outright, so the sandbox invariant does not hinge solely on the
   * chokepoint inside sendInvoiceFromSchedule. Freeze-and-retain semantics
   * are unchanged: the invoice is still created as an (unnumbered) draft.
   */
  suppressAutoSend?: boolean
  /**
   * Called once the invoice exists (header and lines), before the auto-send:
   * the caller records the invoice on the schedule here (last_invoice_id and
   * whatever else its run advances). The send is the slow part of a run
   * (number, PDF, verifikat, email), so a run that is killed during it would
   * otherwise leave a schedule that knows nothing of its invoice: the next
   * day's roll reported "no invoice was created" and the next run billed the
   * same period again.
   *
   * An error does not prove the write failed: a timeout or a dropped
   * connection can hide one that landed, or one still on its way. So the
   * draft is removed only when the hook throws RecurringRecordNotLandedError,
   * the caller's word that its record did not land and now never will (it
   * holds the schedule); the hook's error is rethrown only once the removal
   * is confirmed, and the caller may then give the run back. Any other error,
   * or a removal that is not confirmed, keeps the draft and is thrown as
   * RecurringInvoiceKeptError: removing it could leave a schedule moved on to
   * its next period with no invoice for this one, and giving the run back
   * beside a draft would bill the period twice. After the record, a failure
   * is thrown as RecurringInvoiceKeptError as well: the invoice is in place
   * and the caller must not retry the run.
   */
  onInvoiceCreated?: (invoiceId: string) => Promise<void>
  /**
   * A service-role client for an automatic send that goes as e-faktura or to
   * Kivra or Billo (recurring-send-way.ts): those sends read the company's
   * connection and access and write their delivery rows with it. The cron's
   * client is one; "Skapa faktura nu" passes its own. Absent: `supabase`.
   */
  service?: SupabaseClient
}

/**
 * Thrown by an onInvoiceCreated hook whose record certainly did not land and
 * can no longer land: the run's draft is removed, and nothing points at it.
 * `heldAt` is the hold the hook left on the schedule (holdRecurringScheduleRun),
 * which the caller gives back once the removal is confirmed.
 */
export class RecurringRecordNotLandedError extends Error {
  constructor(
    public readonly invoiceId: string,
    reason: string,
    public readonly heldAt: string | null = null,
  ) {
    super(reason)
    this.name = 'RecurringRecordNotLandedError'
  }
}

/**
 * The run failed with its invoice still in place, or possibly in place (a
 * header INSERT that answered an error may have landed); only thrown for a
 * caller that records through onInvoiceCreated. The caller keeps its claim,
 * so no second invoice is created for the run, and tells the user to look at
 * the invoice.
 */
export class RecurringInvoiceKeptError extends Error {
  constructor(
    public readonly invoiceId: string,
    public readonly reason: unknown,
  ) {
    super(reason instanceof Error ? reason.message : String(reason))
    this.name = 'RecurringInvoiceKeptError'
  }
}

/**
 * A failure that may leave a draft behind (one the run could not remove, or
 * a header INSERT whose answer was an error): for a caller that records
 * through onInvoiceCreated (lib/invoices/recurring-schedule-run.ts, which
 * holds the schedule on RecurringInvoiceKeptError instead of retrying beside
 * the draft), kept; for any other caller, the failure as it is.
 */
function keptOrPlain(options: ExecuteScheduleOptions, invoiceId: string, failure: Error): Error {
  return options.onInvoiceCreated ? new RecurringInvoiceKeptError(invoiceId, failure) : failure
}

/** The SQLSTATE classes a statement raises itself, before any commit: data, integrity, access, raise. */
const REFUSED_SQLSTATE_CLASSES = new Set(['22', '23', '42', 'P0'])

/**
 * The rest, by code. Transaction rollbacks: a serialization failure, a
 * deferred constraint at commit, a deadlock (not 40003, statement completion
 * unknown). PostgREST requests that never reached a statement: no connection
 * (PGRST000), no schema cache (PGRST002), no pool connection in time
 * (PGRST003). Not PGRST001: a client error, which can come after a COMMIT
 * landed (accounted#213).
 */
const REFUSED_CODES = new Set(['40001', '40002', '40P01', 'PGRST000', 'PGRST002', 'PGRST003'])

/**
 * Whether an error answer, for a row known to be absent, proves the write did
 * not land and never will: the database refused the statement itself and its
 * transaction rolled back, or PostgREST never sent it. Only ever asked once
 * the row is read back absent: a refusal code alone can name a row that is
 * there (a replayed POST answers 23505 on its own key). Any other answer (a
 * reset connection, a gateway timeout, a client error) may hide one that
 * landed, or one still on its way.
 */
function writeRefused(error: { code?: string } | null): boolean {
  const code = error?.code ?? ''
  return REFUSED_CODES.has(code) || (code.length === 5 && REFUSED_SQLSTATE_CLASSES.has(code.slice(0, 2)))
}

/**
 * Remove a draft this run created and cannot use. Only ever an unnumbered
 * draft: the filter is the guard, so an invoice that has a number or has left
 * draft is never deleted from here. Its lines go with it (invoice_items
 * cascades) and no F-series number was taken. Answers whether the draft is
 * confirmed gone; one that could not be removed (or whose removal answered an
 * error) is logged as an error.
 */
async function removeUnnumberedDraft(
  supabase: SupabaseClient,
  opLog: Logger,
  invoiceId: string,
  why: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('invoices')
    .delete()
    .eq('id', invoiceId)
    .is('invoice_number', null)
    .eq('status', 'draft')
    .select('id')
  const removed = !error && Array.isArray(data) && data.length > 0
  if (!removed) {
    opLog.error(
      'recurring draft could not be removed; a retry of the run creates a second draft beside it',
      new Error(error?.message ?? 'no unnumbered draft matched the delete'),
      { invoiceId, why },
    )
  }
  return removed
}

/**
 * Spawn one invoice from a schedule. Always creates the invoice as an
 * unnumbered draft, exactly like "Spara som utkast": the F-series number is
 * taken when the draft is issued (finalize, send, mark-sent, Peppol), so a
 * draft removed before that is hard-deleted and leaves no gap (ML 17 kap.
 * 24 § p. 2, crm#1285). auto_send additionally numbers, renders, issues
 * (status sent + verifikat, fail closed), then emails and archives the PDF.
 * A verifikat the engine refuses stops the send and comes back as the
 * warning the schedule shows.
 *
 * Idempotency: caller must check schedule.last_run_at >= today before calling
 * to prevent double-spawn on cron retries within the same Stockholm day.
 */
export async function executeRecurringSchedule(
  supabase: SupabaseClient,
  schedule: RecurringInvoiceSchedule & { items: RecurringInvoiceScheduleItem[] },
  today: Date = new Date(),
  options: ExecuteScheduleOptions = {},
): Promise<ExecuteResult> {
  const opLog = log.child({ scheduleId: schedule.id, companyId: schedule.company_id })

  // 1. Load customer to resolve VAT rules.
  const { data: customer, error: customerErr } = await supabase
    .from('customers')
    .select('*')
    .eq('id', schedule.customer_id)
    .eq('company_id', schedule.company_id)
    .maybeSingle<Customer>()

  // The message becomes the schedule's warning: a failed read is not a missing customer.
  if (customerErr) throw new Error(`failed to read the customer of schedule ${schedule.id}: ${customerErr.message}`)
  if (!customer) {
    throw new Error(`customer not found for schedule ${schedule.id}`)
  }

  const vatRules = getVatRules(customer.customer_type, customer.vat_number_validated, customer.country, customer.services_supplied_abroad)
  // A stored rate that is not a Swedish rate this customer may lawfully carry
  // (getPermittedVatRates, the set buildInvoiceWriteData gates on) refuses the
  // run, as before.
  const permittedRates = getPermittedVatRates(customer.customer_type, customer.vat_number_validated, customer.country, customer.services_supplied_abroad)
  const allowedRates = new Set(permittedRates.map((r) => r.rate))
  // The line's rate follows the customer's VAT treatment, by the invoice
  // editor's rule (components/invoices/line-vat-rates.ts): a stored rate is
  // adopted only when it is in the line's DEFAULT set
  // (lineVatDefaults().adoptableRates), otherwise the line's default applies.
  // The schedule dialog never asked for a rate (it stored 25 on every line),
  // so a stored rate is a prefill, not a choice: under huvudregeln (ML 6 kap.
  // 33 §) a service to a foreign business is taxed where the buyer is
  // established, and a stored 25 must not put Swedish VAT under an export
  // (ruta 40) or reverse-charge header (crm#1285). A domestic customer's
  // default set holds 25/12/6/0, so its stored rates are kept as they are.
  // A line picked from the artikelregister (accounted#52) becomes an invoice
  // line with that article, as the invoice editor writes one: the article's
  // number and revenue account are copied when this invoice is created, and a
  // line without a rate of its own takes the article's rate under the same
  // adoption rule. The read is company-scoped, so a link to another
  // company's article, or one deleted since, leaves the line unlinked.
  // The one-off lines follow the template's, on this invoice only.
  const { template, oneOff } = splitScheduleLines(schedule.items)
  const allItems = [...template, ...oneOff]
  const articles = await loadScheduleArticles(supabase, schedule.company_id, allItems)
  // The article accounts buildInvoiceWriteData would accept on a hand-written
  // line: active class 1-3 accounts of this company (a balance-sheet account
  // only on a 0 % line, checked per line below). Read before anything is
  // written, so a failed read leaves no half-made invoice.
  const validRevenueAccounts = await loadActivePostingAccounts(
    supabase,
    schedule.company_id,
    Array.from(articles.values()).map((a) => a.revenue_account).filter((a): a is string => !!a),
  )
  const articleOf = (item: RecurringInvoiceScheduleItem): ScheduleArticle | undefined =>
    item.article_id ? articles.get(item.article_id) : undefined
  // Per line (lineVatDefaults): to a customer whose services are supplied
  // abroad (ML 6 kap. 58-59 §§) a goods article's line keeps the domestic
  // rules, its stored rate adopted and 25 % as the default; every other line
  // and every other customer gets the customer's set and vatRules.rate.
  const lineRate = (item: RecurringInvoiceScheduleItem): number => {
    const article = articleOf(item)
    const defaults = lineVatDefaults(customer, { article_type: article?.type ?? null })
    const stored = item.vat_rate ?? article?.vat_rate ?? null
    return stored != null && defaults.adoptableRates.has(stored) ? stored : defaults.defaultRate
  }

  // 2. Compute amounts (mirrors POST /api/invoices). Text rows carry no
  //    amounts and never book: they are copied onto the invoice as text rows
  //    but stay out of totals, VAT and the rate gate below.
  const items = allItems.filter((item) => !isTextLine(item))
  // The template alone decides whether the schedule can bill: one-off lines
  // by themselves are not the period's invoice.
  if (template.every(isTextLine)) {
    throw new Error(`schedule ${schedule.id} has no billable items`)
  }

  // VAT registration gate, mirroring buildInvoiceWriteData (issue #1719): a
  // non-momsregistrerad company books no output VAT, so the spawned invoice
  // must be momsfri regardless of what the schedule template says. Both a
  // stored template rate (older lines carry the dialog's former 25% default,
  // and schedules may predate a deregistration) and the null-rate fallback to the
  // customer default below (25% for Swedish customers) would otherwise put
  // VAT on the cron-generated invoice even though momskrysset is off. Zero
  // every line at spawn time; 0% is a permitted rate for every customer type,
  // so the allowedRates gate below still passes.
  const { data: vatSettings, error: vatSettingsError } = await supabase
    .from('company_settings')
    .select('vat_registered')
    .eq('company_id', schedule.company_id)
    .maybeSingle()
  // A failed read must not read as "registered": the invoice would carry VAT
  // the company may not charge, and with auto_send it is issued and mailed.
  if (vatSettingsError) throw new Error(`VAT registration read failed: ${vatSettingsError.message}`)
  const notVatRegistered = vatSettings?.vat_registered === false
  if (notVatRegistered) {
    for (const item of items) item.vat_rate = 0
  }
  // Momsbefriad (ML 18 kap.): the notice the spawned invoice carries, as
  // deriveInvoiceVatHeader stamps it on the builder's path. A failed read
  // throws like the one above: with auto_send the invoice would be issued
  // without the notice.
  let smallBusinessExemption = false
  if (notVatRegistered) {
    const exemptionRead = await readSmallBusinessExemption(supabase, schedule.company_id)
    if (!exemptionRead.ok) throw new Error('Small-business exemption read failed')
    smallBusinessExemption = exemptionRead.exemption
  }

  // Öre-exact amounts, the rule buildInvoiceWriteData applies: each line net
  // is computeLineNet (whole öre) and the header sums are rounded.
  const subtotal = roundOre(items.reduce((sum, it) => sum + computeLineNet(it.quantity, it.unit_price), 0))
  let vatAmount = 0
  for (const item of items) {
    if (item.vat_rate != null && !allowedRates.has(item.vat_rate)) {
      throw new Error(
        `VAT rate ${item.vat_rate}% not allowed for customer type ${customer.customer_type}`,
      )
    }
    const itemRate = lineRate(item)
    const lineTotal = computeLineNet(item.quantity, item.unit_price)
    vatAmount = roundOre(vatAmount + computeLineVat(lineTotal, itemRate))
  }
  const total = roundOre(subtotal + vatAmount)

  const uniqueRates = new Set(items.map(lineRate))
  const isMixedRate = uniqueRates.size > 1
  // The header from the rules and the line rates, by the builder's one
  // derivation: a run whose lines all carry a Swedish rate (a goods schedule
  // to a customer whose services are supplied abroad, a taxed-where-performed
  // supply to a foreign business) is not headed with the 0 % notice.
  const vatHeader = deriveInvoiceVatHeader(vatRules, [...uniqueRates], {
    vatRegistered: !notVatRegistered,
    smallBusinessExemption: smallBusinessExemptionApplies(smallBusinessExemption, customer, items),
  })

  // 3. Dates: invoice_date = Stockholm's calendar day of `today` (the real
  //    instant of the run), due_date = +payment_terms_days. The UTC day lags
  //    it until 01:00/02:00, so a run at 00:30 on the 1st would date the
  //    invoice, its verifikat and {månad} in the previous month (#58).
  const invoiceDate = todayIsoStockholm(today)
  //    A consumer's invoice is due within 50 days and carries no invoice fee
  //    (konsumentkreditlagen 2026:1011, lib/invoices/consumer-credit).
  const dueDate = invoiceDueDate(
    invoiceDate,
    consumerInvoiceTerms(schedule.payment_terms_days, customer.customer_type, invoiceDate),
  )
  if (consumerCreditApplies(customer.customer_type, invoiceDate) && items.some(isInvoiceFeeLine)) {
    throw new Error('invoice fee line not allowed on an invoice to a private person (konsumentkreditlagen)')
  }

  // Placeholders ({månad}, {år}, {periodstart} ...) resolve against the
  // invoice date and the schedule's current period; month names follow the
  // customer's invoice language. The schedule text itself is never rewritten.
  const placeholderValues = buildRecurringPlaceholderValues({
    runDate: invoiceDate,
    periodStart: schedule.period_start ?? null,
    intervalMonths: schedule.interval_months ?? 1,
    lang: customer.language === 'en' ? 'en' : 'sv',
  })

  // Periodisering: a line with accrue_to_period defers its net to the billing
  // period this invoice covers, as a period typed on the line in the editor
  // would. The periodisering itself is posted when the invoice is issued
  // (createSchedulesForCustomerInvoice). What buildInvoiceWriteData refuses
  // on a hand-written invoice (kontantmetoden, reverse charge, export), and
  // a period that began before the invoice month, is left out here with a
  // warning on the schedule: the sale books to revenue at once, as without
  // the flag, and a schedule set up before the company changed method or the
  // customer its VAT treatment still bills.
  let lineAccrual: RecurringLineAccrual | null = null
  let accrualWarning: string | null = null
  if (items.some((item) => item.accrue_to_period)) {
    // A failed read throws: the lines must be neither deferred nor booked to
    // revenue on a guessed method.
    const accountingMethod = requireAccountingMethod(
      await supabase
        .from('company_settings')
        .select('accounting_method')
        .eq('company_id', schedule.company_id)
        .maybeSingle(),
    )
    if (accountingMethod !== 'accrual') {
      accrualWarning = `${NOT_ACCRUED_WARNING}: periodisering kräver faktureringsmetoden.`
    } else if (isZeroRatedInvoiceTreatment(vatRules.treatment)) {
      accrualWarning = `${NOT_ACCRUED_WARNING}: kundens momsbehandling tillåter det inte.`
    } else if (!schedule.period_start) {
      accrualWarning = `${NOT_ACCRUED_WARNING}: schemat saknar Periodstart.`
    } else if (periodBeganBeforeInvoiceMonth(schedule.period_start, invoiceDate)) {
      accrualWarning = `${NOT_ACCRUED_WARNING}: perioden började ${schedule.period_start}, före fakturans månad. Kontrollera Periodstart i schemat.`
    } else {
      lineAccrual = recurringLineAccrual(schedule.period_start, schedule.interval_months ?? 1, invoiceDate)
    }
  }

  // 4. Foreign currency: fetch exchange rate.
  let exchangeRate: number | null = null
  let exchangeRateDate: string | null = null
  let subtotalSek: number | null = null
  let vatAmountSek: number | null = null
  let totalSek: number | null = null
  if (schedule.currency !== 'SEK') {
    // Same call shape as buildInvoiceWriteData: the date anchors the rate on
    // the invoice date (the taxable event for a schedule-spawned invoice), and
    // the supabase client routes the lookup through the shared exchange_rates
    // cache on BOTH legs (read-through before Riksbanken, last-cached-
    // observation fallback when Riksbanken 429s). Without them a transient
    // rate limit left every cron-generated foreign invoice with a permanently
    // NULL exchange_rate. A null rate still only skips the SEK columns: the
    // cron deliberately does not fail closed here.
    const rateData = await fetchExchangeRate(schedule.currency, new Date(invoiceDate), supabase)
    if (rateData) {
      exchangeRate = rateData.rate
      exchangeRateDate = rateData.date
      subtotalSek = sekOfForeign(subtotal, exchangeRate)
      vatAmountSek = sekOfForeign(vatAmount, exchangeRate)
      totalSek = sekOfForeign(total, exchangeRate)
    }
  }

  // 5. Insert invoice header, under an id this run generates. An error answer
  //    to the INSERT does not prove the row is absent: postgrest-js answers a
  //    502/504 or a reset connection as an error and does not retry a POST,
  //    so the row may have landed (accounted#211). The id settles it, read
  //    back first whatever the answer's code: a row under it is this run's,
  //    and the run goes on with it as if the answer had arrived
  //    (accounted#213). Absent after a refusal by the database itself, nothing
  //    landed or will: the run is given back and retried. Absent after any
  //    other answer, or not read, it may still be on its way, and a caller
  //    that records keeps the run held for a person instead of giving it back
  //    beside that draft.
  const invoiceId = crypto.randomUUID()
  const { data: inserted, error: invoiceError } = await supabase
    .from('invoices')
    .insert({
      id: invoiceId,
      user_id: schedule.user_id,
      company_id: schedule.company_id,
      customer_id: schedule.customer_id,
      invoice_number: null,
      invoice_date: invoiceDate,
      due_date: dueDate,
      delivery_date: null,
      currency: schedule.currency,
      exchange_rate: exchangeRate,
      exchange_rate_date: exchangeRateDate,
      subtotal,
      subtotal_sek: subtotalSek,
      vat_amount: vatAmount,
      vat_amount_sek: vatAmountSek,
      total,
      total_sek: totalSek,
      remaining_amount: total,
      // Header VAT fields mirror buildInvoiceWriteData: a not-VAT-registered
      // company stamps the sale as momsfri (treatment 'exempt', no ruta, and
      // the notice of the small-business exemption when it applies it, else
      // none); every line rate is already zeroed above.
      vat_treatment: vatHeader.vat_treatment,
      vat_rate: isMixedRate ? null : (uniqueRates.values().next().value ?? vatRules.rate),
      moms_ruta: vatHeader.moms_ruta,
      reverse_charge_text: vatHeader.reverse_charge_text,
      // The schedule's Er referens, else the card's Fakturareferens as it is
      // today (crm#1200), so a change to the card reaches the next invoice.
      your_reference: yourReferenceForNewInvoice(schedule.your_reference, customer),
      our_reference: schedule.our_reference,
      // A schedule has no Märkning of its own: the card's as it is today
      // (crm#1477).
      invoice_marking: customerInvoiceMarking(customer),
      notes: applyRecurringPlaceholders(schedule.notes, placeholderValues),
      // Carried verbatim so cron-spawned invoices book with the same
      // dimension tags a manually created invoice would (PR7 propagation
      // in lib/bookkeeping/invoice-entries.ts reads these columns).
      default_dimensions: schedule.default_dimensions ?? {},
      invoice_design_id: schedule.invoice_design_id ?? null,
      document_type: 'invoice',
    })
    .select()
    .single()

  let invoice = inserted
  if (invoiceError || !invoice) {
    const failure = new Error(`failed to insert invoice from schedule: ${invoiceError?.message ?? 'unknown'}`)
    const { data: landed, error: readError } = await supabase
      .from('invoices')
      .select('id')
      .eq('id', invoiceId)
      .eq('company_id', schedule.company_id)
      .maybeSingle()
    if (!readError && !landed && writeRefused(invoiceError)) throw failure
    // Kept for a caller that records: given back, the next run would create a
    // second draft for the period beside this one, if it landed.
    if (readError || !landed) throw keptOrPlain(options, invoiceId, failure)
    opLog.warn('recurring invoice insert answered an error but landed; the run goes on with it', {
      invoiceId,
      error: invoiceError?.message,
    })
    invoice = landed
  }

  // 5b. The one-off lines are this invoice's from here on, before the caller
  //     records the run: no later run bills them again, and removing the
  //     draft, here or by a person, frees them for the next invoice.
  if (oneOff.length > 0) {
    const taken = await takeOneOffLines(supabase, schedule.id, invoice.id, oneOff.map((line) => line.id))
    if (!taken.ok) {
      const failure = new Error(`failed to take the schedule's one-off lines: ${taken.reason}`)
      if (await removeUnnumberedDraft(supabase, opLog, invoice.id, 'its one-off lines could not be taken')) throw failure
      throw keptOrPlain(options, invoice.id, failure)
    }
  }

  // 6. Insert items. An article's revenue account is used only where
  //    buildInvoiceWriteData would accept it on a hand-written line (see
  //    validRevenueAccounts above); otherwise the line books by VAT treatment,
  //    as every recurring line did before article links.
  const itemRows = allItems.map((item, index) => {
    const description = applyRecurringPlaceholders(item.description, placeholderValues)
    if (isTextLine(item)) {
      // Same shape as a manually added text row (build-invoice-write.ts):
      // description only, every amount zero, never booked.
      return {
        invoice_id: invoice.id,
        sort_order: index,
        line_type: 'text' as const,
        description,
        quantity: 0,
        unit: '',
        unit_price: 0,
        line_total: 0,
        vat_rate: 0,
        vat_amount: 0,
        dimensions: {},
        article_id: null,
        article_number: null,
        revenue_account: null,
        accrual_period_start: null,
        accrual_period_end: null,
        accrual_balance_account: null,
      }
    }
    const itemRate = lineRate(item)
    const lineTotal = computeLineNet(item.quantity, item.unit_price)
    const itemVat = computeLineVat(lineTotal, itemRate)
    const article = articleOf(item)
    const articleAccount = article?.revenue_account ?? null
    const revenueAccount =
      articleAccount
      && validRevenueAccounts.has(articleAccount)
      && !(isBalanceSheetAccount(articleAccount) && itemRate > 0)
        ? articleAccount
        : null
    let accrual =
      item.accrue_to_period && invoiceLineAccrualRefusals(item).length === 0 ? lineAccrual : null
    // Fewer öre than months: no periodisering can be made of it when the
    // invoice is issued, and the net would stay on 2970 for good. Nothing
    // measures the line again while the invoice is a draft, and a foreign
    // line's rate can move until then, so it is measured with a margin: a
    // tenth when the rate is known, half when it is not. Without a rate it is
    // measured in its own currency (the least of them, NOK, is worth about a
    // krona).
    const share = isKronorCurrency(schedule.currency) ? 1 : exchangeRate === null ? 0.5 : 0.9
    const amount = lineTotal * share
    const net = exchangeRate === null ? { amount } : { amount, currency: schedule.currency, exchangeRate }
    if (accrual && accrualMonthSplit(accrual, net) === null) {
      accrual = null
      accrualWarning = `${NOT_ACCRUED_WARNING} på minst en rad: beloppet är för litet för att fördelas på periodens månader.`
    }
    return {
      invoice_id: invoice.id,
      sort_order: index,
      line_type: 'product' as const,
      description,
      quantity: item.quantity,
      unit: item.unit,
      unit_price: item.unit_price,
      line_total: lineTotal,
      vat_rate: itemRate,
      vat_amount: itemVat,
      dimensions: item.dimensions ?? {},
      article_id: article?.id ?? null,
      article_number: article?.article_number?.trim() || null,
      revenue_account: revenueAccount,
      accrual_period_start: accrual?.accrual_period_start ?? null,
      accrual_period_end: accrual?.accrual_period_end ?? null,
      accrual_balance_account: accrual?.accrual_balance_account ?? null,
    }
  })
  const { error: itemsError } = await supabase.from('invoice_items').insert(itemRows)
  if (itemsError) {
    // Hard-delete is safe: the draft is unnumbered (step 5 inserted
    // invoice_number: null), so no F-series slot has been consumed.
    const failure = new Error(`failed to insert invoice items: ${itemsError.message}`)
    if (await removeUnnumberedDraft(supabase, opLog, invoice.id, 'its lines could not be inserted')) throw failure
    throw keptOrPlain(options, invoice.id, failure)
  }

  // 7. No number here. The draft stays unnumbered until it is issued, the
  //    lifecycle of a "Spara som utkast" draft: finalize, send, mark-sent and
  //    Peppol each take the number (ensureInvoiceNumber), and the auto-send
  //    path below takes it after its guards. A draft removed before then is
  //    hard-deleted with no gap in the series (crm#1285). invoice.created,
  //    which drives webhooks and the audit log, follows the number too: it
  //    fires at finalize, or in the auto-send path once the number is taken.

  // 8. Re-fetch with relations so downstream PDF/email/event have full data.
  const { data: completeInvoice, error: reloadError } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', invoice.id)
    .single()

  if (reloadError || !completeInvoice) {
    // The run stops here and its caller releases the claim, so the next run
    // creates the invoice again: this draft must not stay beside that one.
    const failure = reloadError ? dbError(reloadError, 'failed to reload created invoice') : new Error('failed to reload created invoice')
    if (await removeUnnumberedDraft(supabase, opLog, invoice.id, 'it could not be reloaded')) throw failure
    throw keptOrPlain(options, invoice.id, failure)
  }

  // The invoice exists from here on: let the caller record it before the
  // send (see ExecuteScheduleOptions.onInvoiceCreated for what a hook that
  // throws leads to).
  let recordedByCaller = false
  if (options.onInvoiceCreated) {
    try {
      await options.onInvoiceCreated(invoice.id)
    } catch (err) {
      if (err instanceof RecurringRecordNotLandedError) {
        if (await removeUnnumberedDraft(supabase, opLog, invoice.id, 'the schedule did not record it')) throw err
        // Not confirmed gone: kept, so the caller keeps the schedule held.
        throw new RecurringInvoiceKeptError(invoice.id, err)
      }
      // The caller reports it (the cron as an error, with the schedule).
      opLog.warn('recurring invoice kept: its record on the schedule is not confirmed', {
        invoiceId: invoice.id,
        error: err instanceof Error ? err.message : String(err),
      })
      throw new RecurringInvoiceKeptError(invoice.id, err)
    }
    recordedByCaller = true
  }

  let autoSent = false
  // A send warning never hides that the invoice was not periodiserad.
  const withAccrualWarning = (sendWarning: string | null): string | null =>
    [accrualWarning, sendWarning].filter(Boolean).join(' ') || null
  let warning: string | null = accrualWarning

  try {
    // 9. Auto-send path. If anything below fails, we keep the invoice (an
    //    unnumbered draft when it stopped before numbering, a numbered draft
    //    after, or issued and booked when only the email failed) and surface a
    //    Swedish warning on the schedule (last_run_warning): the user can act
    //    on it from /invoices/[id].
    if (schedule.auto_send && options.suppressAutoSend) {
      // Route-level sandbox suppression: same outcome as the internal sandbox
      // chokepoint below (no email, invoice retained as draft, manual-send
      // warning), reached without entering the send path at all.
      opLog.warn('auto-send suppressed by route-level sandbox guard', {
        invoiceId: invoice.id,
      })
      warning = withAccrualWarning(MANUAL_SEND_WARNING)
    } else if (schedule.auto_send) {
      try {
        const outcome = await autoSendRecurringInvoice(
          supabase,
          options.service ?? supabase,
          schedule.company_id,
          schedule.user_id,
          completeInvoice as Invoice & { customer: Customer; items: InvoiceItem[] },
          opLog,
        )
        autoSent = outcome.sent
        warning = withAccrualWarning(outcome.warning ?? (outcome.sent ? null : MANUAL_SEND_WARNING))
      } catch (err) {
        opLog.error('auto-send failed for recurring schedule', err as Error, {
          invoiceId: invoice.id,
        })
        warning = withAccrualWarning(`Auto-utskick misslyckades: ${err instanceof Error ? err.message : 'okänt fel'}`)
      }
    }

    await eventBus.emit({
      type: 'recurring_invoice.executed',
      payload: {
        scheduleId: schedule.id,
        invoice: completeInvoice as Invoice,
        autoSent,
        warning,
        companyId: schedule.company_id,
        userId: schedule.user_id,
      },
    })
  } catch (err) {
    // The invoice is in place and, for a caller that recorded it, the
    // schedule has moved on: not a run to retry.
    if (recordedByCaller) throw new RecurringInvoiceKeptError(invoice.id, err)
    throw err
  }

  return {
    invoiceId: invoice.id,
    invoiceNumber: (completeInvoice as Invoice).invoice_number,
    autoSent,
    warning,
  }
}

interface ScheduleArticle {
  id: string
  article_number: string | null
  revenue_account: string | null
  vat_rate: number | null
  /** vara or tjanst: a goods line is never a service supplied abroad (lineVatDefaults). */
  type?: ArticleType | null
}

/** This company's articles linked from the schedule's product lines, by id. */
async function loadScheduleArticles(
  supabase: SupabaseClient,
  companyId: string,
  items: RecurringInvoiceScheduleItem[],
): Promise<Map<string, ScheduleArticle>> {
  const ids = Array.from(
    new Set(
      items
        .filter((item) => !isTextLine(item))
        .map((item) => item.article_id)
        .filter((id): id is string => !!id),
    ),
  )
  if (ids.length === 0) return new Map()
  const { data, error } = await supabase
    .from('articles')
    .select('id, article_number, revenue_account, vat_rate, type')
    .eq('company_id', companyId)
    .in('id', ids)
  // A failed read must not quietly book linked lines by VAT treatment.
  if (error) throw new Error(`article read failed: ${error.message}`)
  return new Map(((data ?? []) as ScheduleArticle[]).map((row) => [row.id, row]))
}

/**
 * The given accounts that are active class 1-3 accounts in the company's
 * chart. Not those of a VAT registration in another country: a schedule's
 * invoice is made under the Swedish number, and a sale booked on one would be
 * missing from the momsdeklaration.
 */
async function loadActivePostingAccounts(
  supabase: SupabaseClient,
  companyId: string,
  accounts: string[],
): Promise<Set<string>> {
  const unique = Array.from(new Set(accounts))
  if (unique.length === 0) return new Set()
  const { data, error } = await supabase
    .from('chart_of_accounts')
    .select('account_number, default_vat_treatment')
    .eq('company_id', companyId)
    .gte('account_class', 1)
    .lte('account_class', 3)
    .eq('is_active', true)
    .in('account_number', unique)
  if (error) throw new Error(`chart of accounts read failed: ${error.message}`)
  return new Set(
    ((data ?? []) as Array<{ account_number: string; default_vat_treatment: string | null }>)
      .filter((row) => row.default_vat_treatment !== 'foreign_registration')
      .map((row) => row.account_number),
  )
}

/**
 * The automatic send of a run's draft: the way the invoice list's send would
 * take for it (recurringSendWay: the customer's Skickas som, then the
 * company's send order, then e-post). E-faktura, Kivra and Billo go through
 * the send the invoice page uses for them; e-post through
 * sendInvoiceFromSchedule, as before.
 *
 * A way that refused before anything was issued or delivered leaves the
 * draft as it was, numbered at most: the run then sends by e-post and the
 * schedule says why it did not go the customer's way. A way that issued the
 * invoice, or may have handed it on, gets no e-post as well.
 *
 * The number is taken before the other way's send, and invoice.created fires
 * with it: those sends emit invoice.sent when they issue, and a receiver sees
 * the invoice created before it is sent, as with e-post. So a run whose way
 * refuses and whose e-post cannot go either (the customer's address removed
 * since) leaves a numbered draft. Those sends issue the invoice in the
 * database, so it is read back and the run's copy brought up to date (the
 * result, the executed event, the e-post that may follow).
 */
async function autoSendRecurringInvoice(
  supabase: SupabaseClient,
  service: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice & { customer: Customer; items: InvoiceItem[] },
  opLog: Logger,
): Promise<AutoSendOutcome> {
  const way = await recurringSendWay({ supabase, service, companyId, invoice, log: opLog })
  if (way === 'email') return sendInvoiceFromSchedule(supabase, companyId, userId, invoice)

  try {
    await ensureInvoiceNumber(supabase, companyId, invoice)
  } catch (err) {
    opLog.error('failed to assign invoice number for recurring auto-send', err as Error, { invoiceId: invoice.id, way })
    return {
      sent: false,
      ...(userFacingCode(err) ? { warning: `${MANUAL_SEND_WARNING} ${(err as Error).message}` } : {}),
    }
  }
  await eventBus.emit({ type: 'invoice.created', payload: { invoice, companyId, userId } })

  let attempt: Awaited<ReturnType<typeof sendRecurringInvoiceByWay>>
  try {
    attempt = await sendRecurringInvoiceByWay({ supabase, service, companyId, userId, log: opLog }, invoice.id, way)
  } catch (err) {
    // A read inside the send failed: how far it got is not known, so no e-post.
    opLog.error('recurring send threw', err as Error, { invoiceId: invoice.id, way })
    attempt = { kind: 'failed', warning: wayFailedWarning(way) }
  }
  const { data: current, error: readError } = await supabase
    .from('invoices')
    .select('*, customer:customers(*), items:invoice_items(*)')
    .eq('id', invoice.id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError || !current) {
    // Whether the way issued it is unknown, so no e-post either.
    opLog.error('recurring invoice could not be read back after its send', new Error(readError?.message ?? 'not found'), {
      invoiceId: invoice.id,
      way,
      attempt: attempt.kind,
    })
    return attempt.kind === 'sent'
      ? { sent: true, ...(attempt.warning ? { warning: attempt.warning } : {}) }
      : { sent: false, warning: attempt.kind === 'failed' ? attempt.warning : wayFailedWarning(way) }
  }
  Object.assign(invoice, current)

  if (attempt.kind === 'sent') return { sent: true, ...(attempt.warning ? { warning: attempt.warning } : {}) }
  if (attempt.kind === 'failed') return { sent: false, warning: attempt.warning }
  // A refusal the way makes before it issues anything, yet the invoice is
  // issued: something else did it meanwhile. Nothing more is sent.
  if (invoice.status !== 'draft') return { sent: false, warning: wayFailedWarning(way) }

  const byEmail = await sendInvoiceFromSchedule(supabase, companyId, userId, invoice)
  if (byEmail.sent) {
    return { sent: true, warning: [attempt.reason, 'Fakturan skickades med e-post i stället.', byEmail.warning].filter(Boolean).join(' ') }
  }
  return { sent: false, warning: `${attempt.reason} ${byEmail.warning ?? MANUAL_SEND_WARNING}` }
}

/**
 * Render the PDF, issue the invoice (status sent + verifikat, fail closed),
 * then email it. Mirrors /api/invoices/[id]/send/route.ts but inline so we
 * don't depend on the route's auth chain.
 *
 * The invoice is issued and booked BEFORE the email leaves, through the same
 * markInvoiceSentAndBook the send route and mark-sent use: a verifikat the
 * engine refuses (a required dimension on the revenue account, a schedule tag
 * whose value has since been archived) stops the send with the invoice back
 * as a draft, and the refusal reaches the schedule's warning so the user can
 * fix the tag. The customer never holds an invoice the ledger does not have.
 * An email that fails after a verifikat was posted leaves the invoice issued
 * and booked (a posted verifikat is never undone), exactly as after
 * mark-sent: the warning says to deliver it by hand. With nothing booked
 * (kontantmetoden, deferred booking) the draft is put back instead. An email
 * the provider gave no clear answer to may have arrived: the invoice then
 * stays issued either way, and the warning asks to check with the customer.
 */
async function sendInvoiceFromSchedule(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice & { customer: Customer; items: InvoiceItem[] },
): Promise<AutoSendOutcome> {
  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    log.warn('email service not configured; recurring schedule cannot auto-send', {
      invoiceId: invoice.id,
    })
    return { sent: false }
  }
  // The sandbox must never deliver a real email to a real address. The
  // interactive send routes enforce this with guardSandbox, but cron and
  // run-now reach this function without any route-level guard, so the
  // invariant is enforced here at the email chokepoint. Freeze-and-retain
  // like the paywall path below: the invoice is still generated as a draft.
  if (await isSandboxCompany(supabase, companyId)) {
    log.warn('sandbox company; recurring schedule cannot auto-send', {
      invoiceId: invoice.id,
      companyId,
    })
    return { sent: false }
  }
  // Every plan emails: without email_send, while the month's free emails
  // last (lib/usage/free-email.ts). Past them the invoice is still created
  // (bookkeeping stays free); it just isn't emailed, and the schedule
  // says why (freeze-and-retain).
  const emailLimit = await freeEmailLimitRefusal(companyId)
  if (emailLimit) {
    log.warn('the month\'s free emails are sent; recurring schedule cannot auto-send', {
      invoiceId: invoice.id,
      companyId,
    })
    return stoppedWith(emailLimit)
  }
  if (!invoice.customer.email?.trim()) {
    log.warn('customer has no email; recurring schedule cannot auto-send', {
      invoiceId: invoice.id,
      customerId: invoice.customer.id,
    })
    return stoppedWith({ code: 'INVOICE_SEND_NO_CUSTOMER_EMAIL' })
  }

  const { data: company, error: companyError } = await supabase
    .from('company_settings')
    .select('*')
    .eq('company_id', companyId)
    .single<CompanySettings>()

  if (companyError) throw dbError(companyError, 'company settings')
  if (!company) {
    throw new Error('company settings missing: cannot send invoice')
  }
  const payeeSnapshot = await snapshotInvoicePayee(supabase, companyId, invoice)
  if (!payeeSnapshot.ok) {
    log.warn('the payee could not be frozen; recurring schedule cannot auto-send', {
      invoiceId: invoice.id,
      code: payeeSnapshot.code,
      ...payeeSnapshot.details,
    })
    return stoppedWith(payeeSnapshot, invoice.currency)
  }
  invoice.payment_details = payeeSnapshot.payee
  const refused = issuable(invoice, company)
  if (refused) {
    log.warn('recurring schedule cannot auto-send', { invoiceId: invoice.id, code: refused.code, ...refused.details })
    return stoppedWith(refused, invoice.currency)
  }
  const recipients = resolveInvoiceEmailRecipients({
    to: invoice.customer.email,
    configuredCc: company.invoice_email_cc_addresses,
    configuredBcc: company.invoice_email_bcc_addresses,
    customerCc: invoice.customer.invoice_email_cc_addresses,
    customerBcc: invoice.customer.invoice_email_bcc_addresses,
  })
  if (exceedsInvoiceEmailRecipientLimit(recipients)) {
    log.warn('invoice has too many email recipients; recurring schedule cannot auto-send', {
      invoiceId: invoice.id,
      recipientCount: invoiceEmailRecipientCount(recipients),
    })
    return stoppedWith({ code: 'INVOICE_SEND_TOO_MANY_RECIPIENTS' })
  }
  let deliveryId: string
  try {
    deliveryId = await reserveInvoiceDelivery({
      supabase,
      companyId,
      userId,
      invoiceId: invoice.id,
    })
  } catch (err) {
    log.error('failed to reserve recurring invoice delivery', err as Error, {
      invoiceId: invoice.id,
      companyId,
    })
    return { sent: false }
  }

  // The F-series number is taken here, at the point the send route takes it
  // (after the delivery reservation, before the payment link, PDF and email
  // that print it): every stop above leaves an unnumbered draft that can be
  // deleted with no gap (crm#1285). Mutates invoice.invoice_number.
  // A number taken before the run's e-faktura or mailbox try was announced
  // there (autoSendRecurringInvoice).
  const numberedBefore = Boolean(invoice.invoice_number)
  try {
    await ensureInvoiceNumber(supabase, companyId, invoice)
  } catch (err) {
    log.error('failed to assign invoice number for recurring auto-send', err as Error, {
      invoiceId: invoice.id,
    })
    // A refusal used up nothing and is a sentence the company can act on:
    // where the series continues, or that the draft changed on the way.
    return {
      sent: false,
      ...(userFacingCode(err) ? { warning: `${MANUAL_SEND_WARNING} ${(err as Error).message}` } : {}),
    }
  }
  // Numbered from here on: invoice.created, the event that drives webhooks
  // and the audit log, fires now, as it does at finalize.
  if (!numberedBefore) {
    await eventBus.emit({
      type: 'invoice.created',
      payload: { invoice, companyId, userId },
    })
  }

  const items = (invoice.items || []).slice().sort((a, b) => a.sort_order - b.sort_order)

  // Auto-create an online payment link (extension-provided, e.g. Stripe) so
  // the email button and PDF QR carry it: parity with the manual and v1 send
  // routes. Best-effort: the faktura is legally valid without a link, so a
  // failure only logs and the send proceeds. On success the helper mirrors
  // payment_link_url onto this invoice object, which the email template and
  // QR builder below read.
  const { failure: paymentLinkFailure } = await applyPaymentLinkToInvoice(
    supabase,
    companyId,
    userId,
    invoice,
    log,
  )
  if (paymentLinkFailure) {
    log.warn('payment link creation failed for recurring invoice; sending without it', {
      invoiceId: invoice.id,
      reason: paymentLinkFailure,
    })
  }

  // Render PDF with status overridden to 'sent' so the customer doesn't
  // receive a "UTKAST" stamp.
  const renderableInvoice = { ...invoice, status: 'sent' as const }
  const { buffer: pdfBuffer } = await renderInvoicePdfBuffer({
    supabase,
    companyId,
    invoice: renderableInvoice,
    customer: invoice.customer,
    items,
    company,
    // A recurring run only ever produces real invoices: always a payee.
    paymentAccountRequired: true,
  })

  // Issue before the email leaves: status sent + the verifikat, fail closed.
  // Everything that could stop the send without issuing (settings, payee,
  // recipients, the delivery reservation, the PDF render) has run above.
  const issueLog = log.child({ invoiceId: invoice.id })
  const issued = await markInvoiceSentAndBook({
    supabase,
    companyId,
    userId,
    invoice,
    settings: company,
    log: issueLog,
  })
  const label = invoice.invoice_number ?? ''
  if (!issued.ok) {
    // The verifikat was refused: by the engine, or for an invoice date no
    // open fiscal year covers (its sentence names the date and what to do).
    if (
      issued.errorCode === 'INVOICE_MARK_SENT_BOOK_FAILED' ||
      issued.errorCode === 'VOUCHER_POSTED_NOT_LINKED' ||
      issued.errorCode === 'INVOICE_BOOK_NO_FISCAL_PERIOD' ||
      issued.errorCode === 'PERIOD_LOCKED'
    ) {
      const cause = issued.messageSv ?? issued.reason ?? getErrorEntry(issued.errorCode)?.message_sv
      log.warn('recurring invoice not sent: its verifikat was refused', {
        invoiceId: invoice.id,
        errorCode: issued.errorCode,
        reason: cause,
      })
      const reason = cause ? ` ${cause}` : ''
      return {
        sent: false,
        warning: `Auto-utskick stoppades: faktura ${label} kunde inte bokföras och har inte skickats till kunden.${reason} Fakturan ligger kvar som utkast: åtgärda orsaken (i schemat om den kommer därifrån) och skicka fakturan manuellt.`,
      }
    }
    // Neither is the verifikat's refusal: whether it was posted could not be
    // read, or the draft was saved again meanwhile. Their own text says so.
    if (issued.errorCode === 'INVOICE_MARK_SENT_BOOKING_UNREAD' || issued.errorCode === 'INVOICE_CHANGED_DURING_ISSUE') {
      log.warn('recurring invoice not sent: its issue was not carried out', { invoiceId: invoice.id, errorCode: issued.errorCode })
      return {
        sent: false,
        warning: `Auto-utskick stoppades: faktura ${label} har inte skickats till kunden. ${getErrorEntry(issued.errorCode)?.message_sv ?? ''}`.trim(),
      }
    }
    log.warn('recurring invoice not sent: the status could not be set to sent', {
      invoiceId: invoice.id,
      errorCode: issued.errorCode,
    })
    return { sent: false }
  }
  const { journalEntryId } = issued
  const followUpWarnings = issued.partialFailures.map((failure) => failure.reason)

  // Cron send: no user to fall back to for Reply-To.
  const replyTo = resolveInvoiceReplyTo(company)
  const emailData = {
    invoice: renderableInvoice,
    customer: invoice.customer,
    ...(await resolveInvoiceEmailLook(company, { supabase, companyId, invoice })),
    replyTo,
  }
  const filename = invoicePdfFilename({
    companyName: company.company_name,
    customerName: invoice.customer.name,
    invoiceNumber: invoice.invoice_number,
    invoiceId: invoice.id,
    invoiceDate: invoice.invoice_date,
    documentType: invoice.document_type,
  })
  const subject = generateInvoiceEmailSubject(emailData)
  const html = generateInvoiceEmailHtml(emailData)
  const text = generateInvoiceEmailText(emailData)
  let result: Awaited<ReturnType<typeof sendTrackedInvoiceEmail>> | null = null
  try {
    result = await sendTrackedInvoiceEmail({
      supabase,
      emailService,
      companyId,
      userId,
      invoiceId: invoice.id,
      deliveryId,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject,
      html,
      text,
      replyTo,
      fromName: company.company_name ?? undefined,
      from: await resolveInvoiceSender(supabase, companyId, company.company_name),
      filename,
      pdfBuffer,
    })
  } catch (err) {
    log.error('failed to persist recurring invoice delivery before send', err as Error, {
      invoiceId: invoice.id,
    })
  }

  if (result?.trackingWarning) {
    log.error(
      'recurring invoice delivery snapshot requires reconciliation',
      new Error(result.trackingWarning),
      { invoiceId: invoice.id, deliveryId: result.deliveryId },
    )
  }

  // Null: the delivery could not be recorded, so nothing was handed over.
  const outcome = result ? sendOutcome(result) : 'refused'
  if (!result || outcome === 'refused') {
    if (result) {
      log.error(
        'email provider failed in recurring schedule auto-send',
        new Error(result.error || 'unknown'),
        { invoiceId: invoice.id },
      )
    }
    // Nothing booked (kontantmetoden, deferred booking): nothing irreversible
    // happened, so the draft is put back and the invoice can be sent by hand
    // exactly as before.
    if (!journalEntryId && (await restoreUnbookedDraft(supabase, companyId, invoice.id, issueLog))) {
      return { sent: false }
    }
    // Issued and booked but not delivered: finish it the way mark-sent
    // does, underlag archived on the verifikat, so the invoice is complete
    // for whoever delivers it by hand.
    const archiveFailure = await archiveIssuedInvoicePdf({
      supabase,
      companyId,
      userId,
      invoice,
      settings: company,
      journalEntryId,
      log: issueLog,
    })
    if (archiveFailure) followUpWarnings.push(archiveFailure.reason)
    await emitInvoiceSent({ supabase, companyId, userId, invoice, settings: company, log })
    return {
      sent: false,
      warning: [
        `Faktura ${label} är utfärdad${journalEntryId ? ' och bokförd' : ''} men mejlet gick inte iväg. Mejla den igen från fakturans sida, eller ladda ner den och skicka den till kunden.`,
        ...followUpWarnings,
      ].join(' '),
    }
  }

  if (journalEntryId) {
    try {
      // The generated PDF of this invoice on the invoice's own verifikat.
      await linkToJournalEntry(supabase, companyId, result.documentId, journalEntryId, linkBasisColumns('system_derived'))
    } catch (err) {
      log.error('failed to link recurring invoice PDF to journal entry', err as Error, {
        invoiceId: invoice.id,
        documentId: result.documentId,
      })
      followUpWarnings.push('Fakturans arkiverade PDF kunde inte kopplas till verifikationen.')
    }
  }

  await emitInvoiceSent({ supabase, companyId, userId, invoice, settings: company, log })

  // No clear answer from the provider: the customer may hold the invoice. It
  // stays issued, so no run and no draft sends it again, and the schedule asks
  // a person to check.
  if (outcome === 'unknown') {
    log.error(
      'email provider gave no clear answer in recurring schedule auto-send',
      new Error(result.error || 'unknown'),
      { invoiceId: invoice.id, deliveryId: result.deliveryId },
    )
    return {
      sent: false,
      warning: [
        `Faktura ${label} är utfärdad${journalEntryId ? ' och bokförd' : ''}.`,
        getErrorEntry('INVOICE_SEND_UNCONFIRMED')?.message_sv ?? 'Mejlet kan ha kommit fram. Fråga kunden innan du skickar igen.',
        ...followUpWarnings,
      ].join(' '),
    }
  }

  return followUpWarnings.length > 0
    ? { sent: true, warning: `Fakturan skickades, men: ${followUpWarnings.join(' ')}` }
    : { sent: true }
}
