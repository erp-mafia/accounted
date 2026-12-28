/**
 * The words of a supplier invoice's payment state (payment-state.ts), the same
 * on every surface: a headline ("Betalas 20 dec") and what is known beside it
 * ("skickad till banken"). Keys are the state_* messages under
 * supplier_invoices; a stored status that is its own state (credited,
 * reversed, disputed) keeps its status label.
 *
 * Pure, with no server imports: the pages call it through useTranslations, the
 * agent's list through createTranslator.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatRowAmount, intlDateLocale } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import {
  supplierInvoicePaymentTone,
  type SupplierInvoicePaymentState,
  type SupplierInvoicePaymentTone,
} from './payment-state'
import { supplierInvoiceStatusDisplay } from './status-display'

/** A translator scoped to the supplier_invoices messages. */
export type SupplierInvoicesTranslator = (key: string, values?: Record<string, string | number>) => string

export interface SupplierInvoicePaymentStateText {
  headline: string
  /** What stands beside the headline, in order; `overdue` marks the part that says the invoice is past due. */
  details: Array<{ text: string; overdue?: boolean }>
  tone: SupplierInvoicePaymentTone
}

export interface SupplierInvoicePaymentStateTextOptions {
  locale: string
  currency?: string | null
  /** The surface shows the due date right beside the state: it is not said twice. */
  dueDateShown?: boolean
  /** todayIsoStockholm(): decides which year goes without saying. */
  today?: string
}

/** "20 dec", "20 dec 2025" in another year; "20 Dec" in English. No abbreviation dot, so a "·" or a comma can follow. */
export function stateDay(iso: string, locale: string, today: string): string {
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number]
  return new Intl.DateTimeFormat(intlDateLocale(locale), {
    day: 'numeric',
    month: 'short',
    ...(iso.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' as const }),
    timeZone: 'UTC',
  })
    .format(new Date(Date.UTC(year, month - 1, day)))
    .replace('.', '')
}

/** The details as one line: "13 dagar, ingen betalning hittad i dina konton". */
export function joinStateDetails(details: SupplierInvoicePaymentStateText['details']): string {
  return details.map((detail) => detail.text).join(', ')
}

export function supplierInvoicePaymentStateText(
  t: SupplierInvoicesTranslator,
  state: SupplierInvoicePaymentState,
  options: SupplierInvoicePaymentStateTextOptions,
): SupplierInvoicePaymentStateText {
  const { locale } = options
  const today = options.today ?? todayIsoStockholm()
  const day = (iso: string) => stateDay(iso, locale, today)
  const details: SupplierInvoicePaymentStateText['details'] = []
  const add = (text: string) => details.push({ text })
  const dated = (key: string) => (state.date ? t(`${key}_date`, { date: day(state.date) }) : t(key))

  // What is left of a part-paid invoice comes first, whatever the state.
  if (state.remaining !== null) {
    add(t('state_remaining', { amount: formatRowAmount(state.remaining, options.currency) }))
  }
  /** When it falls due, or since when it is past due. */
  const addDue = () => {
    if (!state.due_date) return
    if (state.days_late !== null) details.push({ text: t('state_overdue_since', { date: day(state.due_date) }), overdue: true })
    else if (!options.dueDateShown) add(t('state_due', { date: day(state.due_date) }))
  }

  let headline: string
  switch (state.code) {
    case 'to_attest':
      headline = t('state_to_attest')
      addDue()
      break
    case 'to_pay':
      headline = t('state_to_pay')
      addDue()
      break
    case 'partially_paid':
      headline = t('state_partially_paid')
      addDue()
      break
    case 'awaiting_approval':
    case 'awaiting_signature':
      headline = t(state.code === 'awaiting_approval' ? 'state_awaiting_approval' : 'state_awaiting_signature')
      if (state.second_signer) add(t('state_second_signer'))
      if (state.channel === 'payment_file') add(t('state_in_payment_file'))
      if (state.date) add(t('state_payment_day', { date: day(state.date) }))
      // On time, the payment day says it; past due, that is said too.
      if (state.days_late !== null) addDue()
      break
    case 'not_found_at_bank':
      headline = t('state_not_found_at_bank')
      add(t('state_not_found_at_bank_leaves'))
      if (state.date) add(t('state_payment_day', { date: day(state.date) }))
      break
    case 'maybe_signed':
      headline = t('state_maybe_signed')
      if (state.date) add(t('state_payment_day', { date: day(state.date) }))
      break
    case 'scheduled':
      headline = dated('state_scheduled')
      if (state.channel === 'bank_order') add(t('state_sent_to_bank'))
      if (state.channel === 'auto_debit') add(t('state_auto_debit'))
      if (state.channel === 'by_hand') add(t('state_by_hand'))
      break
    case 'at_payment_provider':
      headline = t('payment_provider_chip')
      break
    case 'paid_per_bank':
      headline = dated('state_paid_per_bank')
      add(t('state_bank_row_coming'))
      break
    case 'paid':
      headline = dated('state_paid')
      if (state.account) add(t('state_from_account', { account: state.account }))
      break
    case 'paid_privately':
      headline = dated('state_paid_privately')
      add(state.payer ? t('state_expense_owed_to', { payer: state.payer }) : t('state_expense_owed'))
      break
    case 'overdue':
      headline = dated('state_overdue')
      if (state.days_late !== null) add(t('state_days_late', { count: state.days_late }))
      // What was to pay it, else what was looked for: one of them, never both.
      if (state.channel === 'by_hand') add(t('state_by_hand_missed'))
      else if (state.channel === 'auto_debit') add(t('state_auto_debit_missed'))
      else if (state.channel === 'payment_file') add(t('state_in_payment_file'))
      else if (state.no_payment_found) add(t('state_no_payment_found'))
      break
    case 'looks_booked':
      // The verifikat that booked it, its bank row's day, then the due date.
      headline = t('state_looks_booked', { voucher: state.verifikat ? formatVoucher(state.verifikat) : '' })
      if (state.date) add(t('state_looks_booked_row', { date: day(state.date) }))
      addDue()
      break
    case 'looks_paid':
      // The bank row's day and how sure, then that it is past due.
      headline = t('state_looks_paid')
      if (state.date && state.bank_row) add(t('state_looks_paid_row', { date: day(state.date), level: state.bank_row.level }))
      addDue()
      break
    case 'nothing_to_pay':
      headline = t('state_nothing_to_pay')
      break
    case 'credited':
    case 'reversed':
    case 'disputed':
      headline = t(supplierInvoiceStatusDisplay(state.code)!.labelKey)
      if (state.code === 'disputed') addDue()
      break
  }
  return { headline, details, tone: supplierInvoicePaymentTone(state.code) }
}
