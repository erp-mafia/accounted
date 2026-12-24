'use client'

import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { SalaryPaidSign } from './payments-client'

/** A salary payment about to be signed, and why it looks paid already. */
interface SalaryToSign {
  id: string
  payee_name: string
  amount: number
  /** Kronor when absent. */
  currency?: string
  looks_paid?: readonly SalaryPaidSign[]
}

/**
 * The salaries that look paid already (lib/payments/orders/salary-looks-paid.ts),
 * each by name and amount with what speaks for it, said the same way wherever a
 * salary is signed (the run's Betala via banken, the sign dialog, a signing
 * link) and over the rows on Betalningar. One salary is one attention line;
 * several are counted there and named in a quiet list under it, which scrolls
 * when a whole run is in it. Renders nothing without one. A warning only: the
 * person may know that the pay has not gone out.
 */
export function SalaryPaidLines({ salaries }: { salaries: readonly SalaryToSign[] }) {
  const t = useTranslations('bank_payments')
  const locale = useLocale()
  const paid = salaries.filter((salary) => (salary.looks_paid ?? []).length > 0)
  if (paid.length === 0) return null

  const reason = (sign: SalaryPaidSign): string => {
    if (sign.code === 'bank_row') return t('salary_paid_bank_row', { date: formatDate(sign.date) })
    if (sign.code === 'payment_file') return t('salary_paid_file', { date: formatDate(sign.date) })
    return t('salary_paid_run')
  }
  const named = (salary: SalaryToSign) => ({
    name: salary.payee_name,
    amount: formatCurrency(Number(salary.amount), salary.currency),
    reasons: new Intl.ListFormat(locale, { type: 'conjunction' }).format((salary.looks_paid ?? []).map(reason)),
  })

  if (paid.length === 1) {
    return (
      <div data-ph-mask="">
        <AttnLine>{t('salary_looks_paid', named(paid[0]))}</AttnLine>
      </div>
    )
  }
  return (
    <>
      <AttnLine>{t('salaries_look_paid', { count: paid.length })}</AttnLine>
      <ul className="max-h-40 space-y-1 overflow-y-auto text-xs tabular-nums text-muted-foreground" data-ph-mask="">
        {paid.map((salary) => (
          <li key={salary.id}>{t('salary_looks_paid_row', named(salary))}</li>
        ))}
      </ul>
    </>
  )
}
