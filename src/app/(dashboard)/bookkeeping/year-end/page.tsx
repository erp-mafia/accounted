'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { closableFiscalPeriods, yearEndPeriodToOpen } from '@/lib/reference-data/fiscal-scope'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { PageHeaderActions } from '@/components/ui/page-header-actions'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ContextPicker } from '@/components/common/ContextPicker'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { CalendarIcon, EllipsisHorizontalIcon, LockClosedIcon } from '@/components/icons'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { FiscalPeriod, YearEndPreview, YearEndResult } from '@/types'
import type { BokslutReadinessReport } from '@/lib/bokslut/readiness-aggregator'
import { PreflightStep } from '@/components/bookkeeping/year-end/PreflightStep'
import { DispositionsStep } from '@/components/bookkeeping/year-end/DispositionsStep'
import { AccrualsStep } from '@/components/bookkeeping/year-end/AccrualsStep'
import { PreviewStep } from '@/components/bookkeeping/year-end/PreviewStep'
import { ExecuteStep } from '@/components/bookkeeping/year-end/ExecuteStep'
import { ResultStep } from '@/components/bookkeeping/year-end/ResultStep'
import { CloseImportedYearsOffer } from '@/components/import/CloseImportedYearsOffer'
import { ClosedYears } from '@/components/bookkeeping/year-end/ClosedYears'
import { StepRail } from '@/components/bokslut/StepRail'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import {
  filesIncomeReturn,
  isEntityType,
  preparesArsredovisning,
  simplifiedYearEndRegelverk,
  supportsCorporateTaxDispositions,
} from '@/lib/company/entity-type'

type Step = 'preflight' | 'accruals' | 'dispositions' | 'preview' | 'execute' | 'result'

const STEP_ORDER: Step[] = ['preflight', 'accruals', 'dispositions', 'preview', 'execute', 'result']

interface PeriodOption {
  id: string
  name: string
  period_start: string
  period_end: string
  /**
   * True when the period can actually be closed here (open, ended, no closing
   * entry). The dropdown can also hold a known-but-ineligible period from the
   * URL; the klarmarkera affordance must not render for that one.
   */
  eligible: boolean
}

export default function YearEndPage() {
  const router = useRouter()
  // The top bar says what the menu row says.
  const tNav = useTranslations('nav')
  const t = useTranslations('year_end_wizard')
  const searchParams = useSearchParams()
  const { toast } = useToast()

  // ---- Period selection ----
  const [periods, setPeriods] = useState<PeriodOption[] | null>(null)
  // Whether the company has ANY fiscal periods (eligible or not) - separates
  // "inget att stänga ännu" from "inget räkenskapsår har skapats".
  const [hasAnyPeriods, setHasAnyPeriods] = useState(true)
  const [selectedPeriodId, setSelectedPeriodId] = useState<string | null>(
    searchParams.get('period') ?? null,
  )

  const { canWrite } = useViewerLock()

  // ---- Wizard state ----
  const [step, setStep] = useState<Step>('preflight')
  const [report, setReport] = useState<BokslutReadinessReport | null>(null)
  const [reportLoading, setReportLoading] = useState(false)
  const [reportError, setReportError] = useState<string | null>(null)
  // Bumped by "Försök igen" to run the readiness fetch again for the same period.
  const [reportAttempt, setReportAttempt] = useState(0)
  const [preview, setPreview] = useState<YearEndPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [executing, setExecuting] = useState(false)
  const [executeError, setExecuteError] = useState<string | null>(null)
  const [result, setResult] = useState<YearEndResult | null>(null)
  const [navigationBlocked, setNavigationBlocked] = useState(false)

  // ---- Eligible periods, from the session-cached list (lib/reference-data) ----
  // Recomputed whenever the cached list changes: the close actions below
  // invalidate it, which is what drops a just-closed year out of the picker.
  const {
    periods: allPeriods,
    isLoading: periodsLoading,
    error: periodsFetchError,
    refresh: refreshPeriods,
  } = useFiscalPeriods()
  const periodsFailed = Boolean(periodsFetchError)
  // The closed years' documents follow the legal form (ClosedYears).
  const companyEntityType = useCompanyOptional()?.company?.entity_type
  const entityType = isEntityType(companyEntityType) ? companyEntityType : undefined
  // The form has an årsredovisning: a draft while the year is open, and a
  // closed year that can be opened again until it is signed, adopted or filed.
  const hasAnnualReport = entityType !== undefined && preparesArsredovisning(entityType)
  useEffect(() => {
    if (periodsLoading || periodsFailed) return
    const all: FiscalPeriod[] = allPeriods
    const eligible: PeriodOption[] = closableFiscalPeriods(all).map((p) => ({ ...p, eligible: true }))
    setHasAnyPeriods(all.length > 0)
    const toOpen = yearEndPeriodToOpen(all)?.id ?? null

    // The URL ?period= param may point anywhere: at an ineligible period
    // (e.g. a year that has not ended) or, after a company switch, at a
    // period that does not exist in this company at all. An unknown id is
    // reset to the year the page opens on; a known-but-ineligible one is
    // kept selectable in the dropdown so the user can navigate away from
    // it instead of being stuck (the readiness step explains why it
    // cannot be closed).
    let options = eligible
    if (selectedPeriodId) {
      const known = all.find((p) => p.id === selectedPeriodId)
      if (!known) {
        setSelectedPeriodId(toOpen)
      } else if (!eligible.some((p) => p.id === selectedPeriodId)) {
        options = [...eligible, { ...known, eligible: false }].sort((a, b) =>
          a.period_start.localeCompare(b.period_start),
        )
      }
    } else if (toOpen) {
      setSelectedPeriodId(toOpen)
    }
    setPeriods(options)
  }, [selectedPeriodId, allPeriods, periodsLoading, periodsFailed])

  // ---- Sync selected period to URL so users can bookmark / share ----
  useEffect(() => {
    if (!selectedPeriodId) return
    const params = new URLSearchParams(searchParams.toString())
    if (params.get('period') === selectedPeriodId) return
    params.set('period', selectedPeriodId)
    router.replace(`/bookkeeping/year-end?${params.toString()}`, { scroll: false })
  }, [selectedPeriodId, router, searchParams])

  // ---- Fetch readiness report whenever selected period changes ----
  useEffect(() => {
    if (!selectedPeriodId) return
    let cancelled = false
    setReportLoading(true)
    setReportError(null)
    setReport(null)
    fetch(`/api/bookkeeping/fiscal-periods/${selectedPeriodId}/bokslut-readiness`)
      .then(async (res) => {
        const body = await res.json()
        if (cancelled) return
        if (!res.ok) {
          setReportError(getErrorMessage(body?.error) ?? t('report_load_failed'))
          return
        }
        setReport(body.data as BokslutReadinessReport)
      })
      .catch(() => {
        if (!cancelled) setReportError(t('report_load_failed'))
      })
      .finally(() => {
        if (!cancelled) setReportLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedPeriodId, reportAttempt, t])

  // ---- Step navigation ----
  const goToPreview = useCallback(async () => {
    if (!selectedPeriodId) return
    setPreviewLoading(true)
    setPreviewError(null)
    setStep('preview')
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${selectedPeriodId}/year-end`)
      const body = await res.json()
      if (!res.ok) {
        setPreviewError(getErrorMessage(body?.error) ?? t('preview_load_failed'))
        return
      }
      setPreview(body.data.preview as YearEndPreview)
    } catch (err) {
      setPreviewError(getErrorMessage(err))
    } finally {
      setPreviewLoading(false)
    }
  }, [selectedPeriodId, t])

  const executeYearEnd = useCallback(async () => {
    if (!selectedPeriodId) return
    setExecuting(true)
    setExecuteError(null)
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${selectedPeriodId}/year-end`, {
        method: 'POST',
      })
      const body = await res.json()
      if (!res.ok) {
        // body.error.message is the localized Swedish message picked by
        // the structured-error registry. Do NOT interpolate raw details
        // here: they can contain DB-sourced strings (V2.3 finding).
        setExecuteError(getErrorMessage(body?.error) ?? t('execute_failed'))
        return
      }
      setResult(body.data as YearEndResult)
      setStep('result')
      // The period is now closed: every picker and form reads the cached list.
      void invalidateReferenceData('ref:fiscal-periods')
      toast({
        title: t('executed_title'),
        description: report?.period.name ? t('executed_description', { period: report.period.name }) : t('executed_description_unnamed'),
      })
    } catch (err) {
      setExecuteError(getErrorMessage(err))
    } finally {
      setExecuting(false)
    }
  }, [selectedPeriodId, report?.period.name, toast, t])

  const currentStepIndex = STEP_ORDER.indexOf(step)

  const showWizard = useMemo(
    () => selectedPeriodId !== null && (periods?.length ?? 0) > 0,
    [selectedPeriodId, periods],
  )

  // ---- Klarmarkera: year already closed in a previous bookkeeping system ----
  // Imported historical years (SIE) land here as "pending bokslut" even though
  // the bokslut was done in the old software. The confirm dialog POSTs
  // close-external, which closes + locks the period without a closing entry.
  // The ochre question is asked only for a year that holds imported history
  // (readiness report); every eligible year keeps the action in the ⋯ menu.
  const [confirmExternalOpen, setConfirmExternalOpen] = useState(false)
  const selectedOption = periods?.find((p) => p.id === selectedPeriodId) ?? null
  const canMarkClosedExternally =
    showWizard && step === 'preflight' && Boolean(selectedOption?.eligible) && !navigationBlocked
  const askMarkClosedExternally =
    canMarkClosedExternally &&
    report !== null &&
    report.period.id === selectedPeriodId &&
    report.holdsImportedHistory

  // Answers why the period could not be marked, said in the confirm's footer, or null.
  const markClosedExternally = useCallback(async (): Promise<string | null> => {
    if (!selectedPeriodId) return null
    const refused = (reason: string) => t('mark_closed_failed', { reason })
    try {
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${selectedPeriodId}/close-external`,
        { method: 'POST' },
      )
      const body = await res.json()
      if (!res.ok) return refused(getErrorMessage(body?.error))
      toast({
        title: t('marked_closed_title'),
        description: selectedOption?.name
          ? t('marked_closed_description', { period: selectedOption.name })
          : t('marked_closed_description_unnamed'),
      })
      // Refresh the cached list, then drop back to "no selection": the effect
      // above picks the year to open again. In the other order it would pick
      // the marked year from the list that still shows it as open.
      await invalidateReferenceData('ref:fiscal-periods')
      setPeriods(null)
      setSelectedPeriodId(null)
      setStep('preflight')
      return null
    } catch (err) {
      return refused(getErrorMessage(err))
    }
  }, [selectedPeriodId, selectedOption?.name, toast, t])

  // Another year on the page, from the picker or from a row that points to it.
  const openYear = useCallback((periodId: string) => {
    setSelectedPeriodId(periodId)
    setStep('preflight')
    setPreview(null)
    setResult(null)
    setExecuteError(null)
  }, [])

  // Several earlier years marked as closed in one press: the year shown may be
  // one of them, and its readiness check reads the year before. With no
  // selection the effect above opens the year again and the check runs anew.
  const afterEarlierYearsClosed = useCallback(() => setSelectedPeriodId(null), [])

  return (
    <div className="space-y-8">
      <div className="page-header flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <h1 className="page-header-title">{tNav('v2_closing')}</h1>
          <HelpPopover>
            <StepHelp step={step} entityType={report?.entityType ?? null} />
          </HelpPopover>
        </div>
        <PageHeaderActions className="flex items-center gap-2">
          {canMarkClosedExternally && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-toolbar" aria-label={t('more_actions')}>
                  <EllipsisHorizontalIcon className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setConfirmExternalOpen(true)}>
                  {t('mark_closed_menu')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {showWizard && periods && periods.length > 0 && step !== 'result' && (
            <ContextPicker
              items={periods.map((p) => ({
                id: p.id,
                label: p.name,
                annotation: t('period_range', { start: p.period_start, end: p.period_end }),
              }))}
              value={selectedPeriodId}
              disabled={navigationBlocked}
              onChange={openYear}
              triggerLabel={
                periods.find((p) => p.id === selectedPeriodId)?.name ?? t('choose_period')
              }
              ariaLabel={t('period_aria')}
            />
          )}
        </PageHeaderActions>
      </div>

      {canWrite && askMarkClosedExternally && selectedOption && (
        <AttnLine
          action={{ label: t('mark_closed_action'), onClick: () => setConfirmExternalOpen(true) }}
        >
          {t('mark_closed_question', { period: selectedOption.name })}
        </AttnLine>
      )}

      <ConfirmDialog
        open={confirmExternalOpen}
        onOpenChange={setConfirmExternalOpen}
        title={t('mark_closed_confirm_title')}
        description={
          selectedOption?.name
            ? t('mark_closed_confirm_description', { period: selectedOption.name })
            : t('mark_closed_confirm_description_unnamed')
        }
        confirmLabel={t('mark_closed_confirm_label')}
        onConfirm={markClosedExternally}
      />

      {periods === null && !periodsFailed && (
        <LateReveal className="space-y-2">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-4 w-full" />
        </LateReveal>
      )}

      {periodsFailed && <LoadError title={t('periods_load_failed')} onRetry={() => void refreshPeriods()} />}

      {periods !== null && periods.length === 0 && (
        hasAnyPeriods ? (
          <>
            <EmptyState
              icon={LockClosedIcon}
              title={t('empty_title')}
              description={t('empty_description')}
            />
            {/* A closed year is not a dead end: its documents are one click away. */}
            <ClosedYears periods={allPeriods} entityType={entityType} className="mx-auto w-full max-w-3xl" />
          </>
        ) : (
          <EmptyState
            icon={CalendarIcon}
            title={t('no_year_title')}
            description={t('no_year_description')}
            actionLabel={t('no_year_action')}
            actionHref="/settings/fiscal-years"
          />
        )
      )}

      {/* Stegen (concept scene 34): steps behind the current one are
          clickable for going back; forward navigation stays with each
          step's own continue action. */}
      {showWizard && step !== 'result' && (
        <StepRail
          className="mx-auto max-w-4xl"
          ariaLabel={t('steps_aria')}
          steps={STEP_ORDER.map((s, i) => ({
            key: s,
            label: t(`step_${s}`),
            state: i < currentStepIndex ? 'done' : s === step ? 'current' : 'upcoming',
          }))}
          canSelect={(_s, i) => !navigationBlocked && i < currentStepIndex}
          onSelect={(key) => setStep(key as Step)}
        />
      )}

      {/* One earlier year is marked on its own; several take one press here. */}
      {canWrite && showWizard && step === 'preflight' && (
        <CloseImportedYearsOffer
          minYears={2}
          showUnderlagLink
          onClosed={afterEarlierYearsClosed}
          className="mx-auto w-full max-w-3xl"
        />
      )}

      {showWizard && step === 'preflight' && (
        <div className="mx-auto w-full max-w-3xl"><PreflightStep
          report={report}
          isLoading={reportLoading}
          error={reportError}
          onRetry={() => setReportAttempt((n) => n + 1)}
          onContinue={() => setStep('accruals')}
          onOpenYear={openYear}
        /></div>
      )}

      {/* Below the first step only: the later steps are the closing itself. */}
      {showWizard && step === 'preflight' && (
        <ClosedYears periods={allPeriods} entityType={entityType} className="mx-auto w-full max-w-3xl" />
      )}

      {showWizard && step === 'accruals' && selectedPeriodId && (
        <AccrualsStep
          periodId={selectedPeriodId}
          onBack={() => setStep('preflight')}
          onContinue={() => setStep('dispositions')}
        />
      )}

      {showWizard && step === 'dispositions' && selectedPeriodId && (
        <DispositionsStep
          periodId={selectedPeriodId}
          onBack={() => setStep('accruals')}
          onContinue={goToPreview}
          onNavigationBlockedChange={setNavigationBlocked}
        />
      )}

      {showWizard && step === 'preview' && (
        <div className="mx-auto w-full max-w-3xl"><PreviewStep
          preview={preview}
          isLoading={previewLoading}
          error={previewError}
          onRetry={() => void goToPreview()}
          draftReportHref={
            hasAnnualReport && selectedPeriodId
              ? `/bookkeeping/year-end/arsredovisning?period=${selectedPeriodId}`
              : null
          }
          onBack={() => setStep('dispositions')}
          onContinue={() => setStep('execute')}
        /></div>
      )}

      {showWizard && step === 'execute' && report && (
        <div className="mx-auto w-full max-w-3xl"><ExecuteStep
          periodName={report.period.name}
          isRunning={executing}
          error={executeError}
          bolagsskattMissing={preview?.bolagsskattMissing ?? false}
          canBeReopened={hasAnnualReport}
          onBack={() => setStep('preview')}
          onExecute={executeYearEnd}
        /></div>
      )}

      {step === 'result' && result && (
        <div className="mx-auto w-full max-w-3xl"><ResultStep
          result={result}
          periodName={report?.period.name ?? ''}
          onReopened={() => {
            openYear(result.closingEntry.fiscal_period_id)
            setReportAttempt((n) => n + 1)
          }}
        /></div>
      )}
    </div>
  )
}

type ReportEntityType = BokslutReadinessReport['entityType']

/**
 * The wizard's "?" (UI-migration convention 7): what the current step does
 * and the rules that apply to it. The guidance that used to sit in
 * instruction-only step cards and in the Kontroll step's always-on reminders
 * lives here, so the flow carries only the year's own figures and findings.
 */
function StepHelp({ step, entityType }: { step: Step; entityType: ReportEntityType | null }) {
  const form = entityType && isEntityType(entityType) ? entityType : null
  const filesNe = form !== null && filesIncomeReturn(form) === 'NE'
  const corporate = form !== null && supportsCorporateTaxDispositions(form)
  // The 5 000 kr relief belongs to förenklat årsbokslut (K1), by capability.
  const k1 = form !== null && simplifiedYearEndRegelverk(form) === 'K1'
  const t = useTranslations('year_end_wizard')

  return (
    <div className="space-y-2">
      <p>{t('help_intro')}</p>
      {form !== null && preparesArsredovisning(form) && (
        <p>{t('help_reopen')}</p>
      )}
      {step === 'preflight' && (
        <p>{t('help_preflight')}</p>
      )}
      {step === 'accruals' && (
        <>
          <p>{t('help_accruals')}</p>
          {k1 && (
            <p>{t('help_accruals_k1')}</p>
          )}
        </>
      )}
      {step === 'dispositions' && (
        <>
          {corporate && (
            <>
              <p>{t('help_dispositions')}</p>
              <p>{t('help_dispositions_adjustments')}</p>
            </>
          )}
          {filesNe && (
            <p>{t('help_dispositions_ne')}</p>
          )}
        </>
      )}
    </div>
  )
}
