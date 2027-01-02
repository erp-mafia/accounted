import type { SupabaseClient } from '@supabase/supabase-js'
import { collectionClaim, deductionRefused } from '@/lib/collections/eligibility'
import { calculateReminderAmounts, REMINDER_FEE_CURRENCY } from '@/lib/email/reminder-templates'
import { roundOre } from '@/lib/money'
import type { ReminderResponseType } from '@/types'

/**
 * The customer's answer to a reminder: the public page behind the link in
 * every reminder mail (/invoice-action/[token]). The token is the only key,
 * so this reads with the service role and returns only what the page shows.
 *
 * The page shows what is left to pay today, not the printed total, in the
 * customer's language. "Jag har betalat" and "Något stämmer inte" both stop
 * further reminders of the invoice (policy.ts reads response_type), and the
 * customer may say why in a short note the company sees on the invoice.
 * "Jag kommer att betala" names a day instead: the next reminder waits for it
 * (promised_on), and the invoice's due date does not move.
 * An invoice the company credited, cancelled or wrote off is closed: nothing
 * is left to pay on it, whatever remaining_amount still says (crediting
 * changes the status, not the amount). Once the customer paid what the
 * reminder asked for and Skatteverket then refused the deduction, the invoice
 * is open again for that part: the page neither asks for it, as no reminder
 * does (policy.ts), nor says that the invoice is paid.
 *
 * Reminders of the old sender (removed 2026-10-12) may carry a fee and
 * interest; they are shown as they were sent. New reminders carry neither.
 */

export { REMINDER_ANSWER_ACTIONS, REMINDER_ANSWER_NOTE_MAX, isPromiseDay, promiseWindow } from './answer-limits'

export interface ReminderAnswerView {
  language: 'sv' | 'en'
  companyName: string
  customerName: string | null
  invoiceNumber: string | null
  invoiceDate: string
  dueDate: string
  currency: string
  /** What the invoice asked for, in `currency`. */
  amount: number
  /** What came in against it. */
  paid: number
  /** What is left to pay today, in `currency`, before the old sender's fee and interest. */
  remaining: number
  /** The invoice is closed without being paid; null while it is open or paid. */
  closedAs: ClosedInvoiceStatus | null
  /** What the reminder asked for is paid, and all that is open is a deduction Skatteverket refused. */
  onlyRefusedLeft: boolean
  reminderLevel: number
  alreadyResponded: boolean
  previousResponse: ReminderResponseType | null
  /** The day the customer said they pay by, when that was the answer. */
  promisedOn: string | null
  /** The old sender's dröjsmålsränta, in `currency`; 0 on new reminders. */
  interestAmount: number
  interestRate: number
  interestDays: number | null
  /** The old sender's påminnelseavgift, always SEK; 0 on new reminders. */
  reminderFee: number
  reminderFeeCurrency: string
  /** remaining plus interest, plus the fee when the invoice is in SEK. */
  totalDue: number
  /** The fee in SEK when it cannot share the invoice's currency. */
  feeDueSeparately: number
}

/** Invoice statuses that leave nothing to pay without the invoice being paid. */
const CLOSED_INVOICE_STATUSES = ['credited', 'cancelled', 'written_off'] as const
export type ClosedInvoiceStatus = (typeof CLOSED_INVOICE_STATUSES)[number]

function closedStatus(status: string | null): ClosedInvoiceStatus | null {
  return (CLOSED_INVOICE_STATUSES as readonly string[]).includes(status ?? '') ? (status as ClosedInvoiceStatus) : null
}

type Db = Pick<SupabaseClient, 'from'>

interface ReminderRow {
  id: string
  company_id: string
  reminder_level: number
  response_type: ReminderResponseType | null
  promised_on: string | null
  action_token_used: boolean
  interest_amount: number | null
  interest_rate: number | null
  interest_days: number | null
  reminder_fee: number | null
  invoice: InvoiceRow | InvoiceRow[] | null
}

interface InvoiceRow {
  status: string | null
  invoice_number: string | null
  invoice_date: string
  due_date: string
  total: number
  vat_amount: number
  currency: string
  paid_amount: number | null
  deduction_total: number | null
  deduction_reclaimed_total: number | null
  remaining_amount: number | null
  credited_invoice_id: string | null
  ore_rounding: boolean | null
  customer: { name: string | null; language: string | null } | Array<{ name: string | null; language: string | null }> | null
}

function one<T>(value: T | T[] | null): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : value
}

function num(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value)
}

/**
 * A reminder that reached the customer, by its link token; null for any other
 * token. Sent, or reserved or failed after the provider took the mail (it
 * gave a message id): a send whose 'sent' record failed, or a reservation
 * swept to failed with its outcome unknown, most likely reached the customer,
 * and the link in it must still open.
 */
async function findSentReminder(db: Db, token: string): Promise<ReminderRow | null> {
  const { data, error } = await db
    .from('invoice_reminders')
    .select(
      `id, company_id, reminder_level, response_type, promised_on, action_token_used,
       interest_amount, interest_rate, interest_days, reminder_fee,
       invoice:invoices(
         status, invoice_number, invoice_date, due_date, total, vat_amount, currency,
         paid_amount, deduction_total, deduction_reclaimed_total, remaining_amount, credited_invoice_id, ore_rounding,
         customer:customers(name, language)
       )`,
    )
    .eq('action_token', token)
    .or('status.eq.sent,and(status.in.(reserved,failed),provider_message_id.not.is.null)')
    .maybeSingle()
  if (error) throw new Error(`reminder lookup failed: ${error.message}`)
  return (data as ReminderRow | null) ?? null
}

/** The page's view of a sent reminder, and its company for the brand; null for any other token. */
export async function loadReminderAnswer(db: Db, token: string): Promise<{ companyId: string; view: ReminderAnswerView } | null> {
  const reminder = await findSentReminder(db, token)
  const invoice = reminder ? one(reminder.invoice) : null
  if (!reminder || !invoice) return null

  const { data: settings, error } = await db
    .from('company_settings')
    .select('company_name, ore_rounding')
    .eq('company_id', reminder.company_id)
    .maybeSingle()
  if (error) throw new Error(`company lookup failed: ${error.message}`)
  const company = (settings ?? {}) as { company_name?: string | null; ore_rounding?: boolean | null }

  const claim = collectionClaim(
    {
      total: num(invoice.total),
      vat_amount: num(invoice.vat_amount),
      currency: invoice.currency,
      paid_amount: invoice.paid_amount === null ? null : num(invoice.paid_amount),
      deduction_total: invoice.deduction_total === null ? null : num(invoice.deduction_total),
      credited_invoice_id: invoice.credited_invoice_id,
      ore_rounding: invoice.ore_rounding,
    },
    company.ore_rounding ?? null,
  )
  const closedAs = closedStatus(invoice.status)
  // What is open on the invoice counts the refused part (lib/bookkeeping/customer-share.ts).
  const onlyRefusedLeft =
    !closedAs &&
    num(invoice.remaining_amount) > 0 &&
    deductionRefused(invoice) &&
    roundOre(num(invoice.remaining_amount) - num(invoice.deduction_reclaimed_total)) <= 0
  const owed = num(invoice.remaining_amount) <= 0 || onlyRefusedLeft ? 0 : claim.remaining
  const remaining = closedAs ? 0 : owed
  const interestAmount = num(reminder.interest_amount)
  const reminderFee = num(reminder.reminder_fee)
  // A closed invoice owes nothing, the old sender's fee and interest included.
  const amounts = closedAs
    ? { totalDue: 0, feeDueSeparately: 0 }
    : calculateReminderAmounts({ invoiceTotal: remaining, interestAmount, reminderFee, currency: invoice.currency })
  const customer = one(invoice.customer)

  const view: ReminderAnswerView = {
    language: customer?.language === 'en' ? 'en' : 'sv',
    companyName: company.company_name?.trim() || '',
    customerName: customer?.name ?? null,
    invoiceNumber: invoice.invoice_number,
    invoiceDate: invoice.invoice_date,
    dueDate: invoice.due_date,
    currency: invoice.currency,
    amount: claim.amount,
    paid: Math.max(0, roundOre(claim.amount - owed)),
    remaining,
    closedAs,
    onlyRefusedLeft,
    reminderLevel: reminder.reminder_level,
    alreadyResponded: reminder.action_token_used,
    previousResponse: reminder.response_type,
    promisedOn: reminder.promised_on ?? null,
    interestAmount,
    interestRate: num(reminder.interest_rate),
    interestDays: reminder.interest_days,
    reminderFee,
    reminderFeeCurrency: REMINDER_FEE_CURRENCY,
    totalDue: amounts.totalDue,
    feeDueSeparately: amounts.feeDueSeparately,
  }
  return { companyId: reminder.company_id, view }
}

export type RecordAnswerResult = 'recorded' | 'not_found' | 'already_answered'

/**
 * Records the customer's answer once; a used link answers already_answered.
 * `promisedOn` belongs to will_pay and to nothing else (the table refuses
 * any other pair); the route has checked that it is a day the customer may
 * choose (isPromiseDay).
 */
export async function recordReminderAnswer(
  db: Db,
  input: { token: string; action: ReminderResponseType; note: string | null; promisedOn?: string | null; now: Date },
): Promise<RecordAnswerResult> {
  const reminder = await findSentReminder(db, input.token)
  if (!reminder) return 'not_found'
  if (reminder.action_token_used) return 'already_answered'

  const at = input.now.toISOString()
  if (input.action === 'will_pay') {
    const { data, error } = await db
      .from('invoice_reminders')
      .update({ response_type: input.action, promised_on: input.promisedOn ?? null, response_at: at, action_token_used: true })
      .eq('id', reminder.id)
      .eq('action_token_used', false)
      .select('id')
    if (error) throw new Error(`reminder answer not saved: ${error.message}`)
    return (data ?? []).length > 0 ? 'recorded' : 'already_answered'
  }

  // Only an unused link is written: two answers racing, the second finds it used.
  const write = (note: string | null) =>
    note
      ? db
          .from('invoice_reminders')
          .update({ response_type: input.action, response_at: at, action_token_used: true, response_note: note })
          .eq('id', reminder.id)
          .eq('action_token_used', false)
          .select('id')
      : db
          .from('invoice_reminders')
          .update({ response_type: input.action, response_at: at, action_token_used: true })
          .eq('id', reminder.id)
          .eq('action_token_used', false)
          .select('id')
  let { data, error } = await write(input.note)
  // Deployed before migration 20261027120000 adds response_note: keep the
  // answer, which is what stops the reminders, and let the note go.
  if (error && input.note && (error.code === 'PGRST204' || error.code === '42703')) {
    ;({ data, error } = await write(null))
  }
  if (error) throw new Error(`reminder answer not saved: ${error.message}`)
  return (data ?? []).length > 0 ? 'recorded' : 'already_answered'
}
