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
  /** The period on screen, what Skatteverket has booked for it, and its declaration once it is read. */
  selected: VatPeriodOnPage & { declaration: BookedDeclaration | null; rutor: VatDeclaration['rutor'] | null }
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
 * One line at a time: the newest period's. For the same period the changes
 * are shown, since they name the verifikat behind the difference.
 *
 * The page opens on the period after the last filed one, so when the period
 * on screen has no difference the newest one Skatteverket has booked is
 * compared too: one declaration read, once the page has its own.
 */
export function VatFiledPeriodNotice({ changed, booked, selected, fiscalPeriods, refreshKey, onOpen }: VatFiledPeriodNoticeProps) {
  const t = useTranslations('reports')
  const { period_type, year, period, rutor } = selected
  const here = rutor ? vatSkatteverketDifference(selected.declaration, rutor) : null

  const newest = newestBookedVatPeriod(booked, period_type)
  const fiscalPeriodId =
    newest && period_type === 'yearly'
      ? (fiscalPeriodForVatYear(fiscalPeriods, newest.year, todayIsoStockholm())?.id ?? null)
      : ''
  const other =
    newest &&
    rutor &&
    !here &&
    newest.declaration.amount !== null &&
    fiscalPeriodId !== null &&
    !(newest.year === year && newest.period === period)
      ? new URLSearchParams({
          periodType: period_type,
          year: String(newest.year),
          period: String(newest.period),
          ...(fiscalPeriodId ? { fiscal_period_id: fiscalPeriodId } : {}),
        }).toString()
      : null
  const otherKey = other && `${other}:${refreshKey}`
  const [read, setRead] = useState<{ key: string; rutor: VatDeclaration['rutor'] } | null>(null)
  useEffect(() => {
    if (!other || !otherKey) return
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
  }, [other, otherKey])

  const found: (VatPeriodKey & { declaration: BookedDeclaration; difference: VatSkatteverketDifference }) | null = (() => {
    if (here && selected.declaration) return { year, period, declaration: selected.declaration, difference: here }
    if (!newest || !read || read.key !== otherKey) return null
    const difference = vatSkatteverketDifference(newest.declaration, read.rutor)
    return difference && { ...newest, difference }
  })()

  if (!found || changed.some((record) => record.period_end.slice(0, 7) >= found.declaration.to)) {
    return changed.length > 0 ? <VatFiledChangesLine changed={changed} onOpen={onOpen} /> : null
  }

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
            className="underline underline-offset-2"
            onClick={() => onOpen({ period_type, year: found.year, period: found.period })}
          >
            {t('vat_filed_changed_open')}
          </button>
        </>
      )}
    </p>
  )
}
