'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { formatCurrency } from '@/lib/utils'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { fiscalPeriodForVatYear, formatPeriodLabel } from '@/lib/reports/period-dates'
import type { BookedDeclaration } from '@/lib/tax/skattekonto-declared-periods'
import type { VatFilingRecordWithChange } from '@/lib/vat/filed-period-changes'
import type { VatFilingPeriodType, VatPeriodKey } from '@/lib/vat/filing-record'
import {
  comparableDeclaration,
  newestBookedVatPeriod,
  vatSkatteverketDifference,
  type VatSkatteverketDifference,
} from '@/lib/vat/skatteverket-difference'
import { VatFiledChangesLine } from '@/components/reports/VatFiledChangesLine'
import type { VatDeclaration } from '@/types'

export interface VatPeriodOnPage extends VatPeriodKey {
  period_type: VatFilingPeriodType
}

interface VatFiledPeriodNoticeProps {
  /** Filing records with a non-null changed_after_filing, newest filing first. */
  changed: readonly VatFilingRecordWithChange[]
  /** The momsdeklarationer Skatteverket has booked, newest period first. */
  booked: readonly BookedDeclaration[]
  /**
   * The period on screen, what Skatteverket has booked for it, and its
   * declaration once it is read. `fiscal_year_start`: the first day of the
   * räkenskapsår a yearly period is.
   */
  selected: VatPeriodOnPage & {
    fiscal_year_start: string | null
    declaration: BookedDeclaration | null
    rutor: VatDeclaration['rutor'] | null
  }
  fiscalPeriods: ReadonlyArray<{ id: string; period_start: string; period_end: string }>
  /** Changes when the page reads its figures again. */
  refreshKey: string
  onOpen: (period: VatPeriodOnPage) => void
}

/**
 * The Moms page's one attention line (design rule 6) about a period that is
 * already filed: what changed it since (VatFiledChangesLine), or that
 * Skatteverket's moms for it is another amount than the books give
 * (lib/vat/skatteverket-difference). Both states figures and no advice.
 *
 * One line at a time. The changes are shown as before; a difference takes
 * their place only for the period on screen, and only when no change concerns
 * that period or a newer one (for the same period the changes name the
 * verifikat behind the difference).
 *
 * The page opens on the period after the last filed one, so when there is
 * nothing to say about the period on screen, and no changes, the newest
 * period Skatteverket has booked is compared too: one declaration read, once
 * the page has its own.
 */
export function VatFiledPeriodNotice({ changed, booked, selected, fiscalPeriods, refreshKey, onOpen }: VatFiledPeriodNoticeProps) {
  const t = useTranslations('reports')
  const { period_type, year, period, rutor } = selected
  const declarationHere = comparableDeclaration(selected.declaration, booked, selected.fiscal_year_start)
  const here = rutor ? vatSkatteverketDifference(declarationHere, rutor) : null

  const newest = newestBookedVatPeriod(booked, period_type)
  const fiscalYear =
    newest && period_type === 'yearly' ? fiscalPeriodForVatYear(fiscalPeriods, newest.year, todayIsoStockholm()) : null
  const declarationNewest = newest && comparableDeclaration(newest.declaration, booked, fiscalYear?.period_start ?? null)
  const other =
    newest &&
    rutor &&
    !here &&
    changed.length === 0 &&
    declarationNewest &&
    declarationNewest.amount !== null &&
    (period_type !== 'yearly' || fiscalYear) &&
    !(newest.year === year && newest.period === period)
      ? new URLSearchParams({
          periodType: period_type,
          year: String(newest.year),
          period: String(newest.period),
          ...(fiscalYear ? { fiscal_period_id: fiscalYear.id } : {}),
        }).toString()
      : null
  const otherKey = other && `${other}:${refreshKey}`
  const [read, setRead] = useState<{ key: string; rutor: VatDeclaration['rutor'] } | null>(null)
  const readKey = read?.key ?? null
  useEffect(() => {
    // Read already: the page went to another period and back.
    if (!other || !otherKey || readKey === otherKey) return
    let cancelled = false
    fetch(`/api/reports/vat-declaration?${other}`)
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { data?: VatDeclaration } | null
        if (!cancelled && res.ok && json?.data?.rutor) setRead({ key: otherKey, rutor: json.data.rutor })
      })
      .catch(() => {
        // An addition to the page: without the read the line is left out.
      })
    return () => {
      cancelled = true
    }
  }, [other, otherKey, readKey])

  const changesFirst =
    changed.length > 0 &&
    (!here || !declarationHere || changed.some((record) => record.period_end.slice(0, 7) >= declarationHere.to))
  if (changesFirst) return <VatFiledChangesLine changed={changed} onOpen={onOpen} />

  const found: (VatPeriodKey & { difference: VatSkatteverketDifference }) | null = (() => {
    if (here) return { year, period, difference: here }
    if (!newest || !read || read.key !== otherKey) return null
    const difference = vatSkatteverketDifference(declarationNewest, read.rutor)
    return difference && { year: newest.year, period: newest.period, difference }
  })()
  if (!found) return null

  const amount = (value: number) =>
    value === 0
      ? formatCurrency(0)
      : t(value > 0 ? 'vat_booked_to_pay' : 'vat_booked_to_get_back', { amount: formatCurrency(Math.abs(value)) })
  return (
    <p className="attn text-xs">
      {t('vat_booked_differs', {
        period: formatPeriodLabel(period_type, found.year, found.period),
        booked: amount(found.difference.booked),
        books: amount(found.difference.books),
        difference: formatCurrency(found.difference.difference),
      })}
      {!here && (
        <>
          {' '}
          <button
            type="button"
            className="underline underline-offset-[3px]"
            onClick={() => onOpen({ period_type, year: found.year, period: found.period })}
          >
            {t('vat_filed_changed_open')}
          </button>
        </>
      )}
    </p>
  )
}
