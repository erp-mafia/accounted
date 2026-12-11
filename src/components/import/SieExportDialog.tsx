'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { FiscalYearSelector } from '@/components/common/FiscalYearSelector'
import { useSeriesFilterLetters } from '@/components/bookkeeping/use-series-filter-letters'
import { ArrowDownTrayIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCompany } from '@/contexts/CompanyContext'
import { voucherSeriesLabel } from '@/lib/bookkeeping/voucher-series-resolver'
import { useExportDownload } from '@/lib/hooks/use-export-download'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { resolveSIESelection } from '@/lib/reports/sie-export-selection'
import type { FiscalPeriod } from '@/types'

/**
 * Download a fiscal year as an SIE file: all of it, or the verifikat of
 * chosen dates or series for another bookkeeping program to read in.
 */
export function SieExportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('import')
  // Held outside the content, which unmounts on close: a file still on its
  // way shows as busy when the dialog is opened again.
  const download = useExportDownload()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle className="text-lg">
            {t('export_sie_title')}
          </DialogTitle>
          <DialogDescription className="text-[13px] leading-relaxed">
            {t('export_sie_dialog_description')}
          </DialogDescription>
        </DialogHeader>
        <SieExportForm download={download} />
      </DialogContent>
    </Dialog>
  )
}

function SieExportForm({ download }: { download: ReturnType<typeof useExportDownload> }) {
  const t = useTranslations('import')
  const { company } = useCompany()
  const seriesLetters = useSeriesFilterLetters(company?.id, 'all')
  const seriesLabels = useCompanySettings().settings?.voucher_series_labels ?? null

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

  // An emptied date field is that end of the year.
  const from = fromDate || period?.period_start || ''
  const to = toDate || period?.period_end || ''
  const rangeOk = !period || (from >= period.period_start && to <= period.period_end && from <= to)
  const selection = period
    ? resolveSIESelection(period, { fromDate: from, toDate: to }, series.length > 0 ? series : null)
    : null

  const save = () => {
    if (!period) return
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

  return (
    <>
      <div className="space-y-4">
        <FiscalYearSelector
          value={period?.id ?? null}
          onChange={(_id, next) => choosePeriod(next ?? null)}
          includeAllOption={false}
          hideFuturePeriods
          label={t('export_sie_period_label')}
        />
        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="sie-export-from">{t('export_sie_from_label')}</Label>
              <Input
                id="sie-export-from"
                type="date"
                className="mt-1 tabular-nums"
                min={period?.period_start}
                max={period?.period_end}
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                aria-invalid={!rangeOk}
                disabled={!period}
              />
            </div>
            <div>
              <Label htmlFor="sie-export-to">{t('export_sie_to_label')}</Label>
              <Input
                id="sie-export-to"
                type="date"
                className="mt-1 tabular-nums"
                min={period?.period_start}
                max={period?.period_end}
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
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
        {seriesLetters.length > 1 && (
          <fieldset>
            <legend className="text-sm font-medium">{t('export_sie_series_label')}</legend>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {seriesLetters.map((letter) => {
                const name = voucherSeriesLabel(letter, seriesLabels)
                return (
                  <label key={letter} className="flex cursor-pointer items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded-sm border-border"
                      checked={series.includes(letter)}
                      onChange={(e) =>
                        setSeries((chosen) =>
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
        <label className="flex cursor-pointer items-start gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded-sm border-border"
            checked={excludeClosing}
            onChange={(e) => setExcludeClosing(e.target.checked)}
          />
          <span>{t('export_sie_exclude_closing_label')}</span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 rounded-sm border-border"
            checked={cp437}
            onChange={(e) => setCp437(e.target.checked)}
          />
          <span>{t('export_sie_cp437_label')}</span>
        </label>
      </div>
      <DialogFooter>
        <Button onClick={save} disabled={!period || !rangeOk} loading={download.pending}>
          {!download.pending && <ArrowDownTrayIcon className="h-4 w-4" />}
          {t('export_sie_button')}
        </Button>
      </DialogFooter>
    </>
  )
}
