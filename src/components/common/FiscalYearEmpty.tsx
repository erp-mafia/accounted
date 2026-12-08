'use client'

import { useMemo, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DataListEmpty } from '@/components/ui/data-list'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { fiscalYearShortName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { emptyYearOffer, type EmptyYearOffer } from '@/lib/reference-data/fiscal-scope'

/**
 * What an empty list scoped to one year can offer (emptyYearOffer), or null
 * when it shows every year. `periodId` is the year the list shows: the
 * app-wide year, or a page's own visit scope.
 */
export function useEmptyYearOffer(periodId: string | null): EmptyYearOffer | null {
  const { periods } = useFiscalScope()
  return useMemo(() => emptyYearOffer(periods, periodId), [periods, periodId])
}

interface FiscalYearEmptyProps {
  offer: EmptyYearOffer
  icon?: ReactNode
  /** The list's sentence for the year it shows ("Inga fakturor i 2025/2026"), given its short name. */
  title: (year: string) => ReactNode
  description?: ReactNode
  /** The list can show every year: offer that too. */
  allowAll?: boolean
  /** Runs before the year moves (a page resets its paging or its own visit scope). */
  onScopeChange?: () => void
}

/**
 * An empty list scoped to a year that is not where the rows are: it names
 * the year it shows and moves to the current year in one click (the person's
 * pick, which clears a stored older year), or to all years for this visit
 * only, so the empty state never becomes the year the app opens on later.
 */
export function FiscalYearEmpty({ offer, icon, title, description, allowAll = true, onScopeChange }: FiscalYearEmptyProps) {
  const t = useTranslations('fiscal_year')
  const { setPeriodId, followPeriodId } = useFiscalScope()
  const current = offer.current
  return (
    <DataListEmpty
      icon={icon}
      title={title(fiscalYearShortName(offer.shown.name))}
      description={description}
      action={
        current || allowAll ? (
          <div className="flex flex-wrap items-center justify-center gap-3">
            {current && (
              <Button
                variant="outline"
                size="toolbar"
                onClick={() => {
                  onScopeChange?.()
                  setPeriodId(current.id)
                }}
              >
                {t('empty_show_year', { year: fiscalYearShortName(current.name) })}
              </Button>
            )}
            {allowAll && (
              <Button
                variant={current ? 'link' : 'outline'}
                size={current ? undefined : 'toolbar'}
                onClick={() => {
                  onScopeChange?.()
                  followPeriodId(null)
                }}
              >
                {t('empty_show_all')}
              </Button>
            )}
          </div>
        ) : undefined
      }
    />
  )
}
