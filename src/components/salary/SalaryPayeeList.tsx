'use client'

import { useTranslations } from 'next-intl'
import type { SalaryBankPaymentPreview } from '@/components/payments/payments-client'
import { PayeeList } from '@/components/payments/PayeeList'
import { SalaryPaidLines } from '@/components/payments/SalaryPaidLines'

type SalaryPayee = SalaryBankPaymentPreview['payees'][number]

/**
 * A salary run's net pay through the bank, one row per employee: the name,
 * the account on the employee card masked to its clearing number and last
 * four digits, the amount, and the total, and under them each salary whose
 * exact amount has left the account around payday. The dry run of
 * lib/salary/payment/pay-via-bank.ts answers it, and two reviews show it: the
 * run page's Betala via banken, and an agent's staged proposal
 * (prepare_salary_payment_orders), whose preview is that dry run.
 */
export function SalaryPayeeList({ payees, total }: { payees: SalaryPayee[]; total: number }) {
  const t = useTranslations('salary_bank_payment')
  return (
    <div className="space-y-3">
      <PayeeList
        rows={payees.map((payee) => ({
          key: payee.employee_id,
          name: payee.name,
          account: payee.masked_account,
          amount: payee.amount,
          tag: payee.known_account ? null : { label: t('new_account'), help: t('new_account_help') },
        }))}
        total={{ amount: total }}
        totalLabel={t('total')}
      />
      <SalaryPaidLines
        salaries={payees.map((payee) => ({
          id: payee.employee_id,
          payee_name: payee.name,
          amount: payee.amount,
          looks_paid: payee.left_account_on ? [{ code: 'bank_row', date: payee.left_account_on }] : [],
        }))}
      />
    </div>
  )
}

function isPayee(value: unknown): value is SalaryPayee {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    typeof row.employee_id === 'string' &&
    typeof row.name === 'string' &&
    typeof row.masked_account === 'string' &&
    typeof row.amount === 'number' &&
    Number.isFinite(row.amount) &&
    typeof row.known_account === 'boolean'
  )
}

/**
 * The payments a staged proposal's preview states (preview_data of
 * prepare_salary_payment_orders), or null when it states none whole.
 */
export function stagedSalaryPayees(data: Record<string, unknown> | null | undefined): { payees: SalaryPayee[]; total: number } | null {
  const payees = data?.payees
  const total = data?.total
  if (!Array.isArray(payees) || payees.length === 0 || !payees.every(isPayee)) return null
  if (typeof total !== 'number' || !Number.isFinite(total)) return null
  return { payees, total }
}
