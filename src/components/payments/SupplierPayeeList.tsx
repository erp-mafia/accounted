'use client'

import { useTranslations } from 'next-intl'
import { maskIban, maskPayeeAccount } from '@/lib/payments/account-mask'
import { batchInOneCurrency } from '@/lib/payments/orders/batch-currency'
import { PayeeList, type PayeeListRow } from './PayeeList'

/** The payments a staged supplier payment proposal states, as its review lists them. */
export interface StagedSupplierPayees {
  payees: PayeeListRow[]
  /** null when the payments are in more than one currency (a payment abroad beside kronor ones). */
  total: { amount: number; currency: string } | null
}

/**
 * An agent's staged bank payments of supplier invoices
 * (prepare_payment_orders), one row per payment, as the person reviews them
 * before the drafts exist: the supplier, the account the payment goes to, the
 * amount, and the total. The staged preview is the dry run of
 * lib/payments/orders/prepare.ts, the lines Betala via banken lists.
 */
export function SupplierPayeeList({ payees, total }: StagedSupplierPayees) {
  const t = useTranslations('bank_payments')
  return <PayeeList rows={payees} total={total} totalLabel={t('total')} />
}

/**
 * The account a staged line pays, as the review shows it: a bankgiro or
 * plusgiro as the app writes it everywhere, an account number masked like an
 * employee's in the salary review (the clearing number and the last four
 * digits; an IBAN's country, check digits and last four). The whole number is
 * on Betalningar, where the drafts are attested and signed. null for a label
 * the preview does not write (formatPayeeLabel, formatForeignPayeeLabel): the
 * review then keeps its plain form rather than show a number in full.
 */
function shownAccount(payee: unknown): string | null {
  if (payee === null || typeof payee !== 'object') return null
  const { type, label } = payee as Record<string, unknown>
  if (typeof label !== 'string') return null
  switch (type) {
    case 'bankgiro':
      return /^BG \d+-\d{4}$/.test(label) ? label : null
    case 'plusgiro':
      return /^PG \d+-\d$/.test(label) ? label : null
    case 'bank_account': {
      // The clearing number and the account, digits only.
      const parts = /^(\d{4,5}) (\d+)$/.exec(label)
      return parts ? maskPayeeAccount(parts[1], parts[2]) : null
    }
    case 'iban': {
      // The IBAN in groups of four, then the BIC in brackets.
      const parts = /^([A-Z]{2}[0-9A-Z ]+?) \([0-9A-Z]+\)$/.exec(label)
      return parts ? maskIban(parts[1]) : null
    }
    default:
      return null
  }
}

function stagedPayee(value: unknown): PayeeListRow | null {
  if (value === null || typeof value !== 'object') return null
  const line = value as Record<string, unknown>
  const account = shownAccount(line.payee)
  if (
    account === null ||
    typeof line.supplier_invoice_id !== 'string' ||
    typeof line.supplier_name !== 'string' ||
    typeof line.amount !== 'number' ||
    !Number.isFinite(line.amount) ||
    typeof line.currency !== 'string'
  ) {
    return null
  }
  return { key: line.supplier_invoice_id, name: line.supplier_name, account, amount: line.amount, currency: line.currency }
}

/**
 * The payments a staged proposal's preview states (preview_data of
 * prepare_payment_orders for supplier invoices), or null when it states none
 * whole. A payment in to the skattekonto states one payee and no lines.
 */
export function stagedSupplierPayees(data: Record<string, unknown> | null | undefined): StagedSupplierPayees | null {
  const lines = data?.lines
  const total = data?.total_amount
  const currency = data?.currency
  if (!Array.isArray(lines) || lines.length === 0) return null
  // null: the dry run states no total for payments in more than one currency.
  const stated = total === null || (typeof total === 'number' && Number.isFinite(total))
  if (!stated || typeof currency !== 'string') return null
  const payees: PayeeListRow[] = []
  for (const line of lines) {
    const payee = stagedPayee(line)
    if (!payee) return null
    payees.push(payee)
  }
  // A total only where the payments share the currency the preview names, as
  // the review's head: a batch staged before the dry run left a sum across
  // currencies out still carries one.
  return { payees, total: typeof total === 'number' && batchInOneCurrency(data) ? { amount: total, currency } : null }
}

/**
 * An order's account on the approve card, from payeeLabel
 * (lib/operations/payment-orders.ts): an employee's account arrives masked
 * already ("8327-****1234") and an IBAN without its BIC; the rest reads as on
 * the prepare card.
 */
function orderAccount(payee: Record<string, unknown>): string | null {
  const { type, source, label } = payee
  if (typeof label !== 'string') return null
  if (type === 'bank_account' && source === 'employee') return /^\d{4,5}-\*{4}\d{4}$/.test(label) ? label : null
  if (type === 'iban' && /^[A-Z]{2}[0-9A-Z ]+$/.test(label)) return maskIban(label)
  return shownAccount(payee)
}

/**
 * The payments an agent's staged approval states (preview_data of
 * approve_payment_orders, the dry run of gnubok_approve_payment_orders), one
 * row per order: who is paid, the account as the review shows it, the
 * amount, and the total when the payments share one currency. null when any
 * order is not stated whole: the review then keeps its plain form.
 */
export function stagedOrderPayees(data: Record<string, unknown> | null | undefined): StagedSupplierPayees | null {
  const orders = data?.payment_orders
  if (!Array.isArray(orders) || orders.length === 0) return null
  const payees: PayeeListRow[] = []
  for (const value of orders) {
    if (value === null || typeof value !== 'object') return null
    const line = value as Record<string, unknown>
    const payee = line.payee
    if (payee === null || typeof payee !== 'object') return null
    const fields = payee as Record<string, unknown>
    const account = orderAccount(fields)
    if (
      account === null ||
      typeof line.payment_order_id !== 'string' ||
      typeof fields.name !== 'string' ||
      typeof line.amount !== 'number' ||
      !Number.isFinite(line.amount) ||
      typeof line.currency !== 'string'
    ) {
      return null
    }
    payees.push({ key: line.payment_order_id, name: fields.name, account, amount: line.amount, currency: line.currency })
  }
  const total = data?.total_amount
  const currency = data?.currency
  return {
    payees,
    total: typeof total === 'number' && Number.isFinite(total) && typeof currency === 'string' ? { amount: total, currency } : null,
  }
}
