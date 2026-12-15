'use client'

import { useState, useEffect, useCallback, useId, useRef } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AdjustmentsHorizontalIcon, PrinterIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { EmptyNoFiscalYear, EmptyState, LoadError } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { DimensionFilter, type DimensionFilterValue } from '@/components/reports/DimensionFilter'
import { KPIPanes, KPIBreakdown } from '@/components/kpi/KPIStory'
import { KPIMonthsTable } from '@/components/kpi/KPIMonthsTable'
import { KPISettingsDialog } from '@/components/kpi/KPISettingsDialog'
import { KPIFreshness } from '@/components/kpi/KPIFreshness'
import { ReportPrintHeader } from '@/components/reports/ReportPrintHeader'
import { saveKPIPreferences } from '@/components/kpi/save-preferences'
import { loadKPIPreferences } from '@/components/kpi/load-preferences'
import { failureDescription, type ActionFailure } from '@/lib/browser/action-failure'
import { dimensionScopedPreferences } from '@/lib/reports/kpi-definitions'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { ReportDataStatusResult } from '@/lib/reports/data-status'
import type { KPIReport, KPIPreferences } from '@/types'

/**
 * Nyckeltal in the chosen "Instrumentbrädan" layout: a grid of
 * bordered instrument panes (monthly result bars + the preference-driven
 * KPIs) with the cost story as quiet rows below. Plain SVG bars: no
 * charting bundle on this page anymore.
 */
export default function KpiPage() {
  const t = useTranslations('kpi')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  // The fiscal year is app-wide context (the sidebar); a KPI view needs one started year.
  const { periodId: scopedPeriodId, ready: fyReady } = useFiscalScope({ allowAll: false, hideFuture: true })
  const selectedPeriod = scopedPeriodId ?? ''
  // The catalog flags nyckeltal as dimension-filterable; the API narrows the
  // P&L figures and leaves the balance-side ones company-wide.
  const [dimensionFilter, setDimensionFilter] = useState<DimensionFilterValue | null>(null)
  const [report, setReport] = useState<KPIReport | null>(null)
  // How current the figures are (unbooked bank rows, last bank sync): the
  // route's data_status, landing with the report it describes.
  const [dataStatus, setDataStatus] = useState<ReportDataStatusResult | null>(null)
  // null = the stored layout is not known: still loading, or the read failed
  // (prefsError). It never holds a fabricated value.
  const [preferences, setPreferences] = useState<KPIPreferences | null>(null)
  const [prefsError, setPrefsError] = useState<ActionFailure | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [isLoadingReport, setIsLoadingReport] = useState(false)
  const [isSavingPrefs, setIsSavingPrefs] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A 4xx about the company or year (not applicable, not allowed): the
  // server's sentence, with no retry, since a retry gets the same answer.
  const [refusal, setRefusal] = useState<string | null>(null)
  const prefsStatusId = useId()

  // A page that could not read the stored layout must not render one, and above
  // all must not let the user save over it. The previous version fell back to
  // getDefaultPreferences() on any failed read, silently: the grid presented
  // the defaults as though they were the user's, the settings dialog seeded
  // its draft from them, and the next save PUT a complete defaults-based
  // object over the stored row (the route merges key by key, so a payload
  // carrying every key replaces the row outright). A transient read failure
  // became permanent loss of the user's layout.
  //
  // So the unknown stays unknown: preferences stays null, the preference-driven
  // panes do not render, "Anpassa" is disabled, and one AttnLine says the
  // layout could not be read. An expired session (401/403) is the only case
  // where the reason changes what the user must do, so there the status-map
  // sentence replaces the retry; everything else is transient and the retry is
  // the whole answer.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setPrefsError(null)
      const result = await loadKPIPreferences({ locale })
      if (cancelled) return
      if (result.ok) {
        setPreferences(result.preferences)
      } else {
        setPreferences(null)
        setPrefsError(result)
      }
    })()
    return () => { cancelled = true }
  }, [reloadKey, locale])

  // Only the newest request may land: picking and clearing a filter value
  // puts two reports in flight, and the filtered one is the slower. A
  // superseded response is dropped rather than shown, or cleared after the
  // newer one landed (which left the page blank).
  const requestSeq = useRef(0)

  const fetchReport = useCallback(async (periodId: string) => {
    const seq = ++requestSeq.current
    setIsLoadingReport(true)
    setError(null)
    setRefusal(null)
    try {
      const params = new URLSearchParams({ period_id: periodId })
      if (dimensionFilter) {
        params.set('dim_no', dimensionFilter.dimNo)
        for (const code of dimensionFilter.codes) params.append('dim_code', code)
      }
      const res = await fetch(`/api/reports/kpi?${params}`)
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        const body = await res.json().catch(() => null)
        if (seq === requestSeq.current) {
          setReport(null)
          setDataStatus(null)
          setRefusal(getErrorMessage(body, { locale, statusCode: res.status, fallback: t('fetch_failed') }))
        }
        return
      }
      if (!res.ok) throw new Error(t('fetch_failed'))
      const { data, data_status } = await res.json()
      if (seq === requestSeq.current) {
        setReport(data)
        setDataStatus(data_status ?? null)
      }
    } catch {
      if (seq === requestSeq.current) setError(t('fetch_failed'))
    } finally {
      if (seq === requestSeq.current) setIsLoadingReport(false)
    }
  }, [t, dimensionFilter, locale])

  useEffect(() => {
    if (!selectedPeriod) return
    void fetchReport(selectedPeriod)
  }, [selectedPeriod, fetchReport])

  /**
   * Resolves true only when the row was written. The dialog keeps itself open on
   * false, so the draft the user assembled survives a failed save.
   *
   * The previous version swallowed both the `!res.ok` throw and every thrown
   * fetch behind "Silently fail: user can retry": the dialog closed, this grid
   * went on rendering the layout the user had just picked, and the next page
   * load read the untouched row back and reverted it. Exactly one toast per
   * outcome, since TOAST_LIMIT is 1.
   */
  async function handleSavePreferences(prefs: KPIPreferences): Promise<boolean> {
    let result
    setIsSavingPrefs(true)
    try {
      result = await saveKPIPreferences({ preferences: prefs, locale })
    } finally {
      // The busy state covers the save and nothing else. The report refetch
      // below is unbounded and has its own skeleton, and holding `saving` open
      // across it would keep the dialog locked on a request that is not the save.
      setIsSavingPrefs(false)
    }

    if (!result.ok) {
      toast({
        title: t('save_failed_title'),
        description: failureDescription(result, {
          // A timeout on a write is genuinely ambiguous: the row may have been
          // written. Say that instead of claiming the save failed.
          timeout: t('save_timeout'),
          network: t('save_network'),
        }),
        variant: 'destructive',
      })
      return false
    }

    setPreferences(result.preferences)
    // Not awaited: the layout is stored, so the dialog closes now. A failing
    // refetch reports itself through the `error` surface below.
    if (selectedPeriod) void fetchReport(selectedPeriod)
    return true
  }

  const isLoadingPrefs = preferences === null && prefsError === null
  // From the first paint, not from the first request: the fiscal year is read
  // before the report is asked for, and the line below was missing until then.
  const awaitingReport =
    !fyReady || isLoadingReport || (Boolean(selectedPeriod) && report === null && !error && !refusal)

  return (
    <div className="space-y-8">
      {/* Header and read-status share one flow child so the always-mounted
          live region adds no vertical rhythm while it is empty. */}
      <div>
        <PageHeader
          title={t('title')}
          help={
            <HelpPopover>
              <p>{t('help_text')}</p>
            </HelpPopover>
          }
          action={
            <div className="flex items-center gap-2">
              {/* The browser's print dialog also saves a PDF. The shell's print
                  rules (globals.css) leave only the page on paper, and
                  ReportPrintHeader below states company, period and date. */}
              <Button
                size="toolbar"
                variant="outline"
                className="gap-1.5"
                onClick={() => window.print()}
                disabled={!report || isLoadingReport}
                title={t('print_hint')}
              >
                <PrinterIcon className="h-3.5 w-3.5" />
                {t('print')}
              </Button>
              {preferences ? (
                <KPISettingsDialog
                  preferences={preferences}
                  onSave={handleSavePreferences}
                  saving={isSavingPrefs}
                />
              ) : (
                // The dialog seeds its draft from `preferences` and saves the
                // complete draft, so while the stored layout is unknown the
                // control that opens it must not exist: a save from here would
                // overwrite the row with a layout the user never chose.
                <Button size="toolbar"
                  variant="outline"
                  className="gap-1.5"
                  disabled
                  aria-describedby={prefsError ? prefsStatusId : undefined}
                >
                  <AdjustmentsHorizontalIcon className="h-3.5 w-3.5" />
                  {t('customize')}
                </Button>
              )}
            </div>
          }
        />

        <ReportPrintHeader period={report?.period ?? null} className="mb-3" />

        {/* Live region always mounted so a failed read is announced when it
            appears, not merely inserted. Inline, never a toast: TOAST_LIMIT is
            1 and a toast here could evict a save failure's toast. */}
        <div id={prefsStatusId} role="status" aria-live="polite">
          {prefsError && (
            <AttnLine
              className="mt-3"
              action={
                prefsError.reason === 'server' &&
                (prefsError.status === 401 || prefsError.status === 403)
                  ? undefined
                  : { label: t('load_retry'), onClick: () => setReloadKey((k) => k + 1) }
              }
            >
              {failureDescription(prefsError, {
                timeout: t('load_timeout'),
                network: t('load_network'),
              })}
            </AttnLine>
          )}
        </div>

        {/* Shown with the figures it describes, so it never speaks for a
            report that is still loading or failed. Prints with the page. */}
        {!isLoadingReport && !error && report && dataStatus ? (
          <KPIFreshness status={dataStatus} quiet={prefsError !== null} className="mt-3" />
        ) : awaitingReport ? (
          // Its line, kept while the report loads (leading-5, like the line).
          <div className="mt-3 h-5" aria-hidden="true" />
        ) : null}
      </div>

      {/* Renders nothing unless the company uses dimensions; when a value is
          picked it shows the partial-view chip the filtered reports carry.
          Several values are summed (a group of kostnadsställen). */}
      <DimensionFilter value={dimensionFilter} onChange={setDimensionFilter} multiple />

      {fyReady && !selectedPeriod && <EmptyNoFiscalYear />}

      {refusal && selectedPeriod && !isLoadingReport && <EmptyState title={refusal} />}

      {error && selectedPeriod && (
        <LoadError title={error} onRetry={() => void fetchReport(selectedPeriod)} />
      )}

      {(awaitingReport || (!error && report !== null && isLoadingPrefs)) && (
        <LoadingSkeleton />
      )}

      {!isLoadingReport && !error && report && !isLoadingPrefs && (
        <div className="stagger-enter space-y-10">
          {/* The panes are the preference-driven surface: with the layout
              unknown they stay off rather than render defaults as if they
              were the user's. The cost story below reads only the report. */}
          {/* Under a dimension filter the company-wide figures (cash, VAT,
              receivables, payment days) are hidden: next to a project's
              result they would read as the project's. */}
          {preferences && (
            <KPIPanes
              report={report}
              preferences={dimensionFilter ? dimensionScopedPreferences(preferences) : preferences}
              linked={!dimensionFilter}
            />
          )}
          {/* Same rule as the panes: a layout flag is only honoured once the
              stored layout is known. */}
          {preferences?.showMonthlyTable && <KPIMonthsTable report={report} />}
          <KPIBreakdown report={report} />
        </div>
      )}
    </div>
  )
}

function LoadingSkeleton() {
  return (
    // The figures row and the result bars, in KPIPanes' own boxes.
    <LateReveal className="space-y-8">
      <div className="flex flex-wrap gap-x-12 gap-y-5 border-b-hairline pb-6">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="min-w-[180px]">
            <div className="flex h-4 items-center">
              <Skeleton className="h-3 w-24" />
            </div>
            <div className="mt-2 flex h-8 items-center">
              <Skeleton className="h-6 w-36" />
            </div>
            <div className="mt-2 flex h-5 items-center">
              <Skeleton className="h-3 w-16" />
            </div>
          </div>
        ))}
      </div>
      <div>
        <div className="flex h-4 items-center">
          <Skeleton className="h-3 w-28" />
        </div>
        <Skeleton className="mt-3 aspect-[5/1] w-full rounded-lg" />
      </div>
    </LateReveal>
  )
}
