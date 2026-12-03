'use client'

import { useTranslations } from 'next-intl'
import type { SalaryBankPaymentPreview } from '@/components/payments/payments-client'
import { formatCurrency } from '@/lib/utils'

type SalaryPayee = SalaryBankPaymentPreview['payees'][number]

/**
 * A salary run's net pay through the bank, one row per employee: the name,
 * the account on the employee card masked to its clearing number and last
 * four digits, the amount, and the total. The dry run of
 * lib/salary/payment/pay-via-bank.ts answers it, and two reviews show it: the
 * run page's Betala via banken, and an agent's staged proposal
 * (prepare_salary_payment_orders), whose preview is that dry run.
 */
export function SalaryPayeeList({ payees, total }: { payees: SalaryPayee[]; total: number }) {
  const t = useTranslations('salary_bank_payment')
  return (
    // Names, accounts and pay: never readable in a session replay.
    <div className="text-[13px]" data-ph-mask="">
      <ul className="divide-y divide-border">
        {payees.map((payee) => (
          <li key={payee.employee_id} className="flex items-baseline justify-between gap-4 py-2">
            {/* Wraps on a phone rather than cut, each part whole: "New
                account" is what the person checks before signing. */}
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="min-w-0 break-words">{payee.name}</span>
              <span className="whitespace-nowrap tabular-nums text-muted-foreground">{payee.masked_account}</span>
              {!payee.known_account && (
                <span className="whitespace-nowrap text-xs text-muted-foreground" title={t('new_account_help')}>
                  {t('new_account')}
                </span>
              )}
            </span>
            <span className="whitespace-nowrap tabular-nums">{formatCurrency(payee.amount)}</span>
          </li>
        ))}
      </ul>
      <div className="flex items-baseline justify-between gap-4 border-t-hairline pt-2 font-medium">
        <span>{t('total')}</span>
        <span className="tabular-nums">{formatCurrency(total)}</span>
      </div>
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
