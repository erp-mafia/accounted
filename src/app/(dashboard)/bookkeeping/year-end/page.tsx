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
const STEP_LABELS: Record<Step, string> = {
  preflight: 'Kontroll',
  accruals: 'Periodiseringar',
  dispositions: 'Dispositioner',
  preview: 'Förhandsgranska',
  execute: 'Verkställ',
  result: 'Klart',
}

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
          setReportError(getErrorMessage(body?.error) ?? 'Kunde inte ladda bokslutskontroll')
          return
        }
        setReport(body.data as BokslutReadinessReport)
      })
      .catch(() => {
        if (!cancelled) setReportError('Kunde inte ladda bokslutskontroll')
      })
      .finally(() => {
        if (!cancelled) setReportLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedPeriodId, reportAttempt])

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
        setPreviewError(getErrorMessage(body?.error) ?? 'Kunde inte hämta förhandsgranskning')
        return
      }
      setPreview(body.data.preview as YearEndPreview)
    } catch (err) {
      setPreviewError(getErrorMessage(err))
    } finally {
      setPreviewLoading(false)
    }
  }, [selectedPeriodId])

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
        setExecuteError(getErrorMessage(body?.error) ?? 'Bokslutet kunde inte verkställas')
        return
      }
      setResult(body.data as YearEndResult)
      setStep('result')
      // The period is now closed: every picker and form reads the cached list.
      void invalidateReferenceData('ref:fiscal-periods')
      toast({
        title: 'Bokslut verkställt',
        description: `${report?.period.name ?? 'Perioden'} är stängd.`,
      })
    } catch (err) {
      setExecuteError(getErrorMessage(err))
    } finally {
      setExecuting(false)
    }
  }, [selectedPeriodId, report?.period.name, toast])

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
    const refused = (reason: string) => `Kunde inte klarmarkera perioden: ${reason}`
    try {
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${selectedPeriodId}/close-external`,
        { method: 'POST' },
      )
      const body = await res.json()
      if (!res.ok) return refused(getErrorMessage(body?.error))
      toast({
        title: 'Perioden klarmarkerad',
        description: `${selectedOption?.name ?? 'Perioden'} är nu markerad som avslutad i tidigare program.`,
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
  }, [selectedPeriodId, selectedOption?.name, toast])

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
                <Button variant="ghost" size="icon-toolbar" aria-label="Fler åtgärder">
                  <EllipsisHorizontalIcon className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setConfirmExternalOpen(true)}>
                  Klarmarkera perioden…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {showWizard && periods && periods.length > 0 && step !== 'result' && (
            <ContextPicker
              items={periods.map((p) => ({
                id: p.id,
                label: p.name,
                annotation: `${p.period_start} till ${p.period_end}`,
              }))}
              value={selectedPeriodId}
              disabled={navigationBlocked}
              onChange={openYear}
              triggerLabel={
                periods.find((p) => p.id === selectedPeriodId)?.name ?? 'Välj period'
              }
              ariaLabel="Period"
            />
          )}
        </PageHeaderActions>
      </div>

      {canWrite && askMarkClosedExternally && selectedOption && (
        <AttnLine
          action={{ label: 'Klarmarkera perioden', onClick: () => setConfirmExternalOpen(true) }}
        >
          Är bokslutet för {selectedOption.name} redan gjort i ett tidigare bokföringsprogram?
        </AttnLine>
      )}

      <ConfirmDialog
        open={confirmExternalOpen}
        onOpenChange={setConfirmExternalOpen}
        title="Klarmarkera perioden?"
        description={
          <>
            {selectedOption?.name ?? 'Perioden'} markeras som avslutad i ett tidigare
            bokföringsprogram. Perioden stängs och låses: inga nya verifikat kan bokföras i den,
            och inget bokslutsverifikat skapas här eftersom bokslutet redan finns i det gamla
            programmet. Rapporter som bygger på periodens bokslut (t.ex. jämförelseår i nästa
            årsredovisning och INK2 för perioden) kan sakna uppgifter och behöver i så fall
            hämtas från det tidigare programmet. Åtgärden loggas i behandlingshistoriken.
          </>
        }
        confirmLabel="Klarmarkera"
        onConfirm={markClosedExternally}
      />

      {periods === null && !periodsFailed && (
        <LateReveal className="space-y-2">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-4 w-full" />
        </LateReveal>
      )}

      {periodsFailed && <LoadError title="Kunde inte hämta perioder" onRetry={() => void refreshPeriods()} />}

      {periods !== null && periods.length === 0 && (
        hasAnyPeriods ? (
          <>
            <EmptyState
              icon={LockClosedIcon}
              title="Inga perioder att stänga"
              description="Det finns ingen öppen räkenskapsperiod vars slutdatum redan har passerat. Bokslut görs efter att periodens slutdatum är passerat."
            />
            {/* A closed year is not a dead end: its documents are one click away. */}
            <ClosedYears periods={allPeriods} entityType={entityType} className="mx-auto w-full max-w-3xl" />
          </>
        ) : (
          <EmptyState
            icon={CalendarIcon}
            title="Inget räkenskapsår ännu"
            description="Bokslut görs per räkenskapsår. Lägg upp företagets räkenskapsår för att komma igång."
            actionLabel="Lägg upp räkenskapsår"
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
          ariaLabel="Bokslutets steg"
          steps={STEP_ORDER.map((s, i) => ({
            key: s,
            label: STEP_LABELS[s],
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

  return (
    <div className="space-y-2">
      <p>
        Bokslutet görs per räkenskapsår efter att periodens slutdatum har passerat.
        Periodiseringar och dispositioner bokförs när du går vidare från sina steg;
        bokslutsverifikatet bokförs först när du verkställer, och då stängs och låses perioden.
      </p>
      {form !== null && preparesArsredovisning(form) && (
        <p>
          Fram till dess kan bokföringen ändras och ett utkast till årsredovisning granskas, till
          exempel av en revisor. Efteråt kan året öppnas igen så länge årsredovisningen inte är
          undertecknad, fastställd eller inskickad.
        </p>
      )}
      {step === 'preflight' && (
        <p>
          Är bokslutet för året redan gjort i ett tidigare bokföringsprogram klarmarkerar du
          perioden från menyn (⋯) bredvid periodväljaren i stället.
        </p>
      )}
      {step === 'accruals' && (
        <>
          <p>
            Periodiseringar (förutbetalda kostnader 17xx, upplupna kostnader 29xx) bokas
            manuellt. Posteringarna ska vändas på första dagen av nästa räkenskapsår: datumet
            visas per verifikat. Automatisk omvändning är planerad till en kommande version.
          </p>
          {k1 && (
            <p>
              Med förenklat årsbokslut (K1) behöver poster under 5 000 kr normalt inte
              periodiseras.
            </p>
          )}
        </>
      )}
      {step === 'dispositions' && (
        <>
          {corporate && (
            <>
              <p>Justera beloppen och bocka av de dispositioner du vill boka.</p>
              <p>
                Skattemässiga justeringar (återläggningar) påverkar skatten och INK2, men skapar
                inget eget verifikat och ändrar inte en redan bokförd periodiseringsfond.
              </p>
            </>
          )}
          {filesNe && (
            <p>
              Egenavgifter, räntefördelning, periodiseringsfond och expansionsfond beräknas i
              NE-bilagan, inte bokförs. Skatten betalas privat av ägaren.
            </p>
          )}
        </>
      )}
    </div>
  )
}
