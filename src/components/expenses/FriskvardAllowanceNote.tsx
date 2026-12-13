'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  countsAsFriskvard,
  FRISKVARD_ACCOUNT,
  friskvardAfter,
  mayCountNextYear,
  type FriskvardAllowance,
} from '@/lib/expenses/friskvard-allowance'
import { ISO_DATE_RE } from '@/lib/invariants'
import { formatCurrency } from '@/lib/utils'

/**
 * While an employee's utlägg is booked on 7699: what they have used of the
 * year's friskvårdsbidrag, and an attention line when this receipt takes them
 * over it (lib/expenses/friskvard-allowance.ts). Says nothing for any other
 * account, for the owner, or for a year without loaded figures. Never blocks.
 */
export function FriskvardAllowanceNote({
  employeeId,
  employeeName,
  expenseAccount,
  expenseDate,
  amountSek,
}: {
  /** The employee who paid; null when the owner did. */
  employeeId: string | null
  employeeName: string
  /** The cost account the claim is stored under. */
  expenseAccount: string
  expenseDate: string
  /** Gross amount in kronor, or null for a receipt in another currency (converted when it is booked). */
  amountSek: number | null
}) {
  const t = useTranslations('expense_claims')
  const year = ISO_DATE_RE.test(expenseDate) ? expenseDate.slice(0, 4) : null
  const query = year && countsAsFriskvard(expenseAccount, employeeId) ? `employee_id=${employeeId}&year=${year}` : null
  const [answer, setAnswer] = useState<{ query: string; allowance: FriskvardAllowance | null; failed: boolean } | null>(
    null,
  )

  useEffect(() => {
    if (!query) return
    const controller = new AbortController()
    fetch(`/api/expense-claims/friskvard-allowance?${query}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const body = (await res.json()) as { data: FriskvardAllowance | null }
        setAnswer({ query, allowance: body.data, failed: false })
      })
      .catch(() => {
        if (!controller.signal.aborted) setAnswer({ query, allowance: null, failed: true })
      })
    return () => controller.abort()
  }, [query])

  if (!query || answer?.query !== query) return null
  if (answer.failed) return <p className="text-xs text-muted-foreground">{t('friskvard_unread', { year: String(year) })}</p>
  if (!answer.allowance) return null

  const after = friskvardAfter(answer.allowance, amountSek ?? 0)
  const limit = formatCurrency(after.limit_sek)
  return (
    <div data-ph-mask="" className="space-y-1">
      <p className="text-xs text-muted-foreground">
        {t('friskvard_used', {
          year: String(after.year),
          name: employeeName,
          account: FRISKVARD_ACCOUNT,
          used: formatCurrency(after.used_before_sek),
          limit,
        })}{' '}
        {amountSek === null
          ? t('friskvard_foreign')
          : t('friskvard_with_this', { total: formatCurrency(after.used_after_sek) })}
      </p>
      {after.over_limit && (
        <p className="text-xs text-attn">
          {t('friskvard_over', { limit })}
          {mayCountNextYear(expenseDate) && <> {t('friskvard_next_year')}</>}
        </p>
      )}
    </div>
  )
}
