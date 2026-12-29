/**
 * How a supplier invoice's payment state is shown as chips: one chip, or
 * muted text for the normal path, and beside it a marker chip only where it
 * adds a fact (paid by hand in the bank, debited by the supplier, in a
 * payment file). Every surface renders this through
 * components/supplier-invoices/PaymentStateLabel.tsx, so a row never says
 * two different things about one payment.
 *
 * The state is payment-state.ts's; the words are the supplier_invoices
 * messages. Past its due date the chip is red. A bank row that looks like
 * the payment, before or after the due date, is an outlined chip in the ochre
 * of what waits for a person, leading to the bank row's match, where the pair
 * is confirmed; a posted verifikat that already books the payment is the same
 * chip ("Betald enligt A123?"), leading to the invoice's link to it; a bank
 * payment the bank does not find, or that may be signed, is the same chip,
 * leading to Betalningar. Paid is muted text.
 *
 * Pure, with no server imports: the pages call it through useTranslations.
 */
import type { StatusChip } from '@/lib/status-display'
import type { SupplierInvoicePaymentState, SupplierInvoicePaymentStateFacts } from './payment-state'
import { stateDay, type SupplierInvoicesTranslator } from './payment-state-text'
import { supplierInvoiceStatusDisplay } from './status-display'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

/** What a marker chip says: the person pays in the bank, the supplier debits it, it is in a payment file. */
export type PaymentMarkerKind = 'bank_entered' | 'auto_debit' | 'payment_file' | 'unsigned' | 'in_payment'

export interface SupplierInvoicePaymentDisplay {
  label: string
  /** The chip's variant; null is muted text, the normal path. */
  chip: StatusChip | null
  /** The label leads to Betalningar, where the payment waits to be approved or signed. */
  toPayments: boolean
  /** The label leads to this bank row's match, where the proposed payment is confirmed. */
  toBankRow: string | null
  /** The label leads to the invoice's link to this posted verifikat, which books nothing new. */
  toVerifikat: string | null
  /** The chip's text is the ochre of what waits for a person (an outlined chip). */
  attn: boolean
  markers: Array<{ kind: PaymentMarkerKind; label: string; toPayments?: boolean }>
  /** Past its due date with money owed. */
  overdue: boolean
}

export interface SupplierInvoicePaymentDisplayOptions {
  locale: string
  /** todayIsoStockholm(): decides which year goes without saying. */
  today?: string
  /** Whether the company attests supplier invoices (companyAttestsSupplierInvoices). */
  attests?: boolean
}

export function supplierInvoicePaymentDisplay(
  t: SupplierInvoicesTranslator,
  invoice: SupplierInvoicePaymentStateFacts,
  state: SupplierInvoicePaymentState | null,
  options: SupplierInvoicePaymentDisplayOptions,
): SupplierInvoicePaymentDisplay {
  const today = options.today ?? todayIsoStockholm()
  const day = (iso: string) => stateDay(iso, options.locale, today)
  const shown = (label: string, chip: StatusChip | null, more: Partial<SupplierInvoicePaymentDisplay> = {}): SupplierInvoicePaymentDisplay => ({
    label,
    chip,
    toPayments: false,
    toBankRow: null,
    toVerifikat: null,
    attn: false,
    markers: [],
    overdue: state?.days_late != null,
    ...more,
  })
  // No state (a status this build does not know, or what decides it could
  // not be read): the stored status as it always read, Förfallen in red; the
  // raw value for a status nobody named.
  if (!state) {
    const stored = supplierInvoiceStatusDisplay(invoice.status, { attests: options.attests })
    if (!stored) return shown(invoice.status, 'secondary')
    return shown(t(stored.labelKey), invoice.status === 'overdue' ? 'destructive' : stored.chip)
  }

  const due = state.due_date
  const dated = (key: string, date: string | null) => (date ? t(`${key}_date`, { date: day(date) }) : t(key))
  const channelMarker = (): SupplierInvoicePaymentDisplay['markers'] => {
    if (state.channel === 'by_hand') return [{ kind: 'bank_entered', label: t('bank_entered_label') }]
    if (state.channel === 'auto_debit' && due) return [{ kind: 'auto_debit', label: t('chip_auto_debit', { date: day(due) }) }]
    if (state.channel === 'payment_file') return [{ kind: 'payment_file', label: t('chip_in_file') }]
    return []
  }
  const overdueChip = () => shown(due ? t('chip_overdue', { date: day(due) }) : t('state_overdue'), 'destructive', { markers: channelMarker() })

  switch (state.code) {
    case 'to_attest':
      return shown(t('state_to_attest'), 'outline')
    case 'to_pay':
      return shown(t('state_to_pay'), null)
    case 'partially_paid':
      return state.days_late !== null ? overdueChip() : shown(t('state_partially_paid'), 'warning')
    case 'overdue':
      return overdueChip()
    case 'looks_booked':
      return shown(
        t('chip_looks_booked', { voucher: state.verifikat ? formatVoucher(state.verifikat) : '' }),
        'outline',
        { attn: true, toVerifikat: state.verifikat?.journal_entry_id ?? null, markers: channelMarker() },
      )
    case 'looks_paid':
      return shown(
        state.date && state.bank_row
          ? t('chip_looks_paid', { date: day(state.date), level: state.bank_row.level })
          : t('state_looks_paid'),
        'outline',
        { attn: true, toBankRow: state.bank_row?.transaction_id ?? null, markers: channelMarker() },
      )
    case 'awaiting_approval':
    case 'awaiting_signature':
      return shown(t(state.code === 'awaiting_approval' ? 'state_awaiting_approval' : 'state_awaiting_signature'), 'outline', {
        toPayments: state.channel === 'bank_order',
        markers: state.channel === 'payment_file' ? channelMarker() : [],
      })
    case 'not_found_at_bank':
    case 'maybe_signed':
      return shown(t(state.code === 'maybe_signed' ? 'state_maybe_signed' : 'state_not_found_at_bank'), 'outline', { attn: true, toPayments: true })
    case 'scheduled':
      if (state.channel === 'auto_debit' && state.date) return shown(t('chip_auto_debit', { date: day(state.date) }), 'outline')
      return shown(dated('state_scheduled', state.date), 'outline', { markers: state.channel === 'by_hand' ? channelMarker() : [] })
    case 'at_payment_provider':
      return shown(t('payment_provider_chip'), 'outline')
    case 'paid_per_bank':
      return shown(dated('state_paid_per_bank', state.date), 'outline')
    case 'paid':
      return shown(dated('state_paid', state.date), null)
    case 'paid_privately':
      return shown(dated('state_paid_privately', state.date), null)
    case 'nothing_to_pay':
      return shown(t('state_nothing_to_pay'), null)
    case 'disputed':
    case 'credited':
    case 'reversed': {
      const display = supplierInvoiceStatusDisplay(state.code)!
      return shown(t(display.labelKey), display.chip)
    }
  }
}
