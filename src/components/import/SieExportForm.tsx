'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { FiscalYearSelector } from '@/components/common/FiscalYearSelector'
import { useSeriesInUse } from '@/components/bookkeeping/use-series-filter-letters'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCompany } from '@/contexts/CompanyContext'
import { voucherSeriesLabel } from '@/lib/bookkeeping/voucher-series-resolver'
import { useExportDownload } from '@/lib/hooks/use-export-download'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { datesInYear, resolveSIESelection } from '@/lib/reports/sie-export-selection'
import type { FiscalPeriod } from '@/types'

/**
 * The SIE export's choices and its download: a fiscal year, all of it or the
 * verifikat of chosen dates or series for another bookkeeping program to read
 * in. The export page holds this, so the download button in its top bar and
 * the fields below it are one form.
 */
export function useSieExportForm() {
  const { company } = useCompany()
  const seriesInUse = useSeriesInUse(company?.id)
  const seriesLabels = useCompanySettings().settings?.voucher_series_labels ?? null
  const download = useExportDownload()

  const [period, setPeriod] = useState<FiscalPeriod | null>(null)
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [series, setSeries] = useState<string[]>([])
  const [excludeClosing, setExcludeClosing] = useState(true)
  // Off by default: UTF-8 is the deliberate default (2026-08-08); CP437 is for
  // older desktop programs that read #FORMAT PC8 literally.
  const [cp437, setCp437] = useState(false)

  const choosePeriod = (next: FiscalPeriod | null) => {
    setPeriod(next)
    setFromDate(next?.period_start ?? '')
    setToDate(next?.period_end ?? '')
  }

  const rangeOk = !period || datesInYear(period, fromDate, toDate)
  const selection = period
    ? resolveSIESelection(period, { fromDate, toDate }, series.length > 0 ? series : null)
    : null

  const save = () => {
    if (!period || !rangeOk) return
    const params = new URLSearchParams({ period_id: period.id })
    if (selection) {
      params.set('from_date', selection.from_date)
      params.set('to_date', selection.to_date)
      if (selection.voucher_series) params.set('voucher_series', selection.voucher_series.join(','))
    }
    if (excludeClosing) params.set('exclude_closing', 'true')
    if (cp437) params.set('encoding', 'cp437')
    void download.download(`/api/reports/sie-export?${params.toString()}`, selection ? 'export.si' : 'export.se')
  }

  return {
    period,
    choosePeriod,
    fromDate,
    setFromDate,
    toDate,
    setToDate,
    series,
    setSeries,
    excludeClosing,
    setExcludeClosing,
    cp437,
    setCp437,
    rangeOk,
    selection,
    seriesInUse,
    seriesLabels,
    canSave: period !== null && rangeOk,
    pending: download.pending,
    save,
  }
}

export type SieExportFormState = ReturnType<typeof useSieExportForm>

/** The fields of the SIE export; the page's top bar holds the download button. */
export function SieExportFields({ form }: { form: SieExportFormState }) {
  const t = useTranslations('import')
  const { period, fromDate, toDate, series, rangeOk, selection, seriesInUse, seriesLabels } = form

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
          {/* The year the form opens on is the one the selector restores:
              the download works at once, and another year is one pick away. */}
          <FiscalYearSelector
            value={period?.id ?? null}
            onChange={(_id, next) => form.choosePeriod(next ?? null)}
            includeAllOption={false}
            hideFuturePeriods
            label={t('export_sie_period_label')}
            className="w-full sm:w-auto"
          />
          <div className="w-40">
            <Label htmlFor="sie-export-from">{t('export_sie_from_label')}</Label>
            <Input
              id="sie-export-from"
              type="date"
              className="mt-1 tabular-nums"
              min={period?.period_start}
              max={period?.period_end}
              value={fromDate}
              onChange={(e) => form.setFromDate(e.target.value)}
              aria-invalid={!rangeOk}
              disabled={!period}
            />
          </div>
          <div className="w-40">
            <Label htmlFor="sie-export-to">{t('export_sie_to_label')}</Label>
            <Input
              id="sie-export-to"
              type="date"
              className="mt-1 tabular-nums"
              min={period?.period_start}
              max={period?.period_end}
              value={toDate}
              onChange={(e) => form.setToDate(e.target.value)}
              aria-invalid={!rangeOk}
              disabled={!period}
            />
          </div>
        </div>
        {!rangeOk && (
          <p role="alert" className="text-xs leading-5 text-destructive">{t('export_sie_range_error')}</p>
        )}
      </div>
      {/* A company with one series has nothing to choose between. */}
      {seriesInUse.length > 1 && (
        <fieldset>
          <legend className="text-xs font-medium">{t('export_sie_series_label')}</legend>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
            {seriesInUse.map((letter) => {
              const name = voucherSeriesLabel(letter, seriesLabels)
              return (
                <label key={letter} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded-sm border-border"
                    checked={series.includes(letter)}
                    onChange={(e) =>
                      form.setSeries((chosen) =>
                        e.target.checked ? [...chosen, letter].sort() : chosen.filter((s) => s !== letter),
                      )
                    }
                  />
                  <span>
                    <span className="font-mono">{letter}</span>
                    {name && <span className="ml-1.5 text-muted-foreground">{name}</span>}
                  </span>
                </label>
              )
            })}
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{t('export_sie_series_hint')}</p>
        </fieldset>
      )}
      {selection && rangeOk && (
        <p className="text-xs leading-5 text-muted-foreground">{t('export_sie_selection_note')}</p>
      )}
      <div className="space-y-2">
        <label className="flex cursor-pointer items-start gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded-sm border-border"
            checked={form.excludeClosing}
            onChange={(e) => form.setExcludeClosing(e.target.checked)}
          />
          <span>{t('export_sie_exclude_closing_label')}</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded-sm border-border"
            checked={form.cp437}
            onChange={(e) => form.setCp437(e.target.checked)}
          />
          <span>{t('export_sie_cp437_label')}</span>
        </label>
      </div>
    </div>
  )
}
