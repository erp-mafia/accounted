'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AccountNumber } from '@/components/ui/account-number'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { correctionBalances } from '@/components/bookkeeping/correction-balances'
import { buildCorrectionRows, type CorrectionLineInput } from '@/components/bookkeeping/correction-preview-rows'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { cn, formatAmount, formatDate } from '@/lib/utils'
import type { JournalEntryLine } from '@/types'

interface Props {
  /** The account's huvudbok. */
  accountHref: (accountNumber: string) => string
  originalLines: JournalEntryLine[]
  correctedLines: CorrectionLineInput[]
  originalDate: string
  /** Empty when the original's date is locked and no other was typed. */
  entryDate: string
  originalLocked: boolean
}

/** Closing balances of the touched accounts, now and after the rättelse. */
export default function CorrectionBalances({
  accountHref,
  originalLines,
  correctedLines,
  originalDate,
  entryDate,
  originalLocked,
}: Props) {
  const t = useTranslations('journal_detail')
  const { periods } = useFiscalPeriods()
  const date = entryDate || todayIsoStockholm()
  const period = periods.find((p) => p.period_start <= date && date <= p.period_end)
  const rows = buildCorrectionRows(originalLines, correctedLines)
  const key = period ? `${rows.map((r) => r.account_number).join(',')}@${period.period_end}` : ''
  const [read, setRead] = useState<{ key: string; balances: Map<string, number> } | null>(null)

  useEffect(() => {
    const [accounts, asOf] = key.split('@')
    if (!accounts) return
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch(`/api/bookkeeping/account-balances?${new URLSearchParams({ accounts, as_of: asOf })}`)
        if (!res.ok) return
        const body = (await res.json()) as { data: Array<{ account_number: string; balance: number | null }> }
        if (cancelled) return
        const balances = new Map<string, number>()
        for (const row of body.data) if (row.balance != null) balances.set(row.account_number, row.balance)
        setRead({ key, balances })
      } catch {
        // No figure: the dialog says nothing about a balance it could not read.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [key])

  if (!period || read?.key !== key) return null
  const shown = correctionBalances(rows, read.balances, {
    periodStart: period.period_start,
    originalDate,
    originalLocked,
  })
  if (shown.length === 0) return null

  return (
    <div className="space-y-2">
      <div>
        <p className="text-sm font-medium">{t('correction_balances_heading')}</p>
        <p className="text-xs text-muted-foreground">
          {t('correction_balances_hint', { date: formatDate(period.period_end) })}
        </p>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th className={cn(VTH_CLASS, 'pl-0')}>{t('correction_preview_col_account')}</th>
            <th className={cn(VTH_CLASS, 'text-right')}>{t('correction_balances_before')}</th>
            <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('correction_balances_after')}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row) => (
            <tr key={row.account_number} className="border-t-hairline">
              <td className={cn(VTD_CLASS, 'pl-0')}>
                <Link href={accountHref(row.account_number)} target="_blank" className="[&_*]:cursor-pointer">
                  <AccountNumber number={row.account_number} size="sm" />
                </Link>
              </td>
              <td className={cn(VTD_CLASS, 'text-right tabular-nums whitespace-nowrap')}>
                {formatAmount(row.before)}
              </td>
              <td
                className={cn(
                  VTD_CLASS,
                  'pr-0 text-right tabular-nums whitespace-nowrap',
                  row.after !== row.before && 'font-medium',
                )}
              >
                {formatAmount(row.after)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
