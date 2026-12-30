'use client'

import { useTranslations } from 'next-intl'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { rowMonthsStop, rowMonthsText } from '@/components/import/row-months-text'
import { formatDate } from '@/lib/utils'
import type { SIEVoucherMonths } from '@/lib/import/types'

interface RowMonthsChoiceProps {
  months: SIEVoucherMonths
  byMonth: boolean
  onChange: (byMonth: boolean) => void
  /** The verifikat are added to an imported year, where every one takes the next free number. */
  appending?: boolean
}

/**
 * Offered when a file has rows dated in another month than their verifikat
 * and some of them can be booked there (lib/import/sie-voucher-months.ts).
 * The file does not say whether such a date is the month the row belongs to
 * or the day it was registered, so nothing moves unless the importer says so,
 * and the "?" says how to tell, with the first of them as the file has them.
 * When none of them can be, there is nothing to choose: only where they go.
 */
export function RowMonthsChoice({ months, byMonth, onChange, appending = false }: RowMonthsChoiceProps) {
  const t = useTranslations('import')
  const text = rowMonthsText(t, months, byMonth)
  if (!months.movable) return <p className="text-sm text-muted-foreground">{text}</p>
  // Of an append its plan has said so already, with the verifikat's number.
  const stop = appending ? null : rowMonthsStop(t, months, byMonth)
  return (
    <div className="flex items-start justify-between">
      <div className="space-y-0.5 pr-4">
        <div className="flex items-center gap-2">
          <Label htmlFor="rows-by-month" className="font-medium">{t('rows_by_month')}</Label>
          <HelpPopover className="shrink-0">
            <div className="space-y-2">
              <p>{t('rows_by_month_help_when')}</p>
              <p>{t(appending ? 'rows_by_month_help_how_append' : 'rows_by_month_help_how')}</p>
              <p className="font-medium">{t('rows_by_month_help_examples')}</p>
              {months.examples.map(({ voucher, date, rowDates }) => (
                <p key={`${voucher} ${date}`} className="tabular-nums">
                  {t('rows_by_month_example', { voucher, date: formatDate(date), rows: rowDates.map((day) => formatDate(day)).join(', ') })}
                </p>
              ))}
            </div>
          </HelpPopover>
        </div>
        {stop && <p className="text-sm text-attn">{stop}</p>}
        {text && <p className="text-sm text-muted-foreground">{text}</p>}
      </div>
      <Switch id="rows-by-month" checked={byMonth} onCheckedChange={onChange} />
    </div>
  )
}
