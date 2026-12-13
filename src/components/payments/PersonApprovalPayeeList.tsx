'use client'

import { useTranslations } from 'next-intl'
import { formatDate } from '@/lib/utils'
import { PayeeList, type PayeeListRow } from './PayeeList'

const REASONS = ['new_account', 'changed_account', 'first_salary'] as const
type Reason = (typeof REASONS)[number]

/** One payment of a person's approval, as its staged preview states it. */
export interface StagedPersonApprovalPayment {
  payment_order_id: string
  payee_name: string
  payee_account: string
  /** Why a person, not an agent, approves it (lib/payments/orders/person-approval.ts). */
  reason: Reason
  amount: number
  currency: string
  execution_date: string | null
  invoice_number: string | null
  /** The account paid from, as the preview names it (the IBAN masked). */
  paying_account: string | null
}

export interface StagedPersonApproval {
  payments: StagedPersonApprovalPayment[]
  /** null when the payments are in more than one currency. */
  total: { amount: number; currency: string } | null
}

function payingAccountText(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null
  const { name, bank_name, iban } = value as Record<string, unknown>
  const parts = [name, bank_name, iban].filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
  return parts.length > 0 ? parts.join(' ') : null
}

/**
 * The payments a staged person's approval states (preview_data of
 * approve_payment_orders_new_payee, the dry run of
 * gnubok_request_payment_approval), or null when any is not stated whole: the
 * review then keeps its plain form. For whoever may decide it, the approval
 * queue (GET /api/pending-operations) reads each account in full before the
 * card shows it; the stored preview masks an employee's.
 */
export function stagedPersonApproval(data: Record<string, unknown> | null | undefined): StagedPersonApproval | null {
  const orders = data?.payment_orders
  if (!Array.isArray(orders) || orders.length === 0) return null
  const payments: StagedPersonApprovalPayment[] = []
  for (const value of orders) {
    if (value === null || typeof value !== 'object') return null
    const line = value as Record<string, unknown>
    if (
      typeof line.payment_order_id !== 'string' ||
      typeof line.payee_name !== 'string' ||
      typeof line.payee_account !== 'string' ||
      !(REASONS as readonly unknown[]).includes(line.reason) ||
      typeof line.amount !== 'number' ||
      !Number.isFinite(line.amount) ||
      typeof line.currency !== 'string'
    ) {
      return null
    }
    payments.push({
      payment_order_id: line.payment_order_id,
      payee_name: line.payee_name,
      payee_account: line.payee_account,
      reason: line.reason as Reason,
      amount: line.amount,
      currency: line.currency,
      execution_date: typeof line.execution_date === 'string' ? line.execution_date : null,
      invoice_number: typeof line.invoice_number === 'string' ? line.invoice_number : null,
      paying_account: payingAccountText(line.paying_account),
    })
  }
  const total = data?.total_amount
  const currency = data?.currency
  return {
    payments,
    total: typeof total === 'number' && Number.isFinite(total) && typeof currency === 'string' ? { amount: total, currency } : null,
  }
}

/**
 * Draft bank payments to an account nobody confirmed, as the person who
 * approves them reviews them: each payee with the account they confirm, why
 * a person approves it (a new account, one that differs from the supplier
 * card, an employee's first salary there), the amount, the day, the account
 * paid from and the invoice.
 */
export function PersonApprovalPayeeList({ payments, total }: StagedPersonApproval) {
  const t = useTranslations('bank_payments')
  const rows: PayeeListRow[] = payments.map((p) => ({
    key: p.payment_order_id,
    name: p.payee_name,
    account: p.payee_account,
    amount: p.amount,
    currency: p.currency,
    tag: { label: t(`person_reason_${p.reason}`), help: t(`person_reason_${p.reason}_help`) },
    detail:
      [
        p.execution_date ? t('person_day', { date: formatDate(p.execution_date) }) : null,
        p.paying_account ? t('person_from', { account: p.paying_account }) : null,
        p.invoice_number ? t('person_invoice', { number: p.invoice_number }) : null,
      ]
        .filter(Boolean)
        .join(' · ') || null,
  }))
  return <PayeeList rows={rows} total={total} totalLabel={t('total')} />
}
