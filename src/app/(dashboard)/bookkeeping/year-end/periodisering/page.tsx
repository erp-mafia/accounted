'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { closableFiscalPeriods } from '@/lib/reference-data/fiscal-scope'
import { useTranslations } from 'next-intl'
import { useSearchParams } from 'next/navigation'
import { ArrowRightIcon, LockClosedIcon } from '@/components/icons'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { PageHeader } from '@/components/ui/page-header'
import { StepBar } from '@/components/ui/step-bar'
import { EmptyNoFiscalYear, EmptyState, LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useCompany } from '@/contexts/CompanyContext'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { addDaysIso, hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import {
  buildAccrualItems,
  manualEntryToItem,
  templateOf,
  type AuditFeeState,
  type ManualAccrualEntry,
} from '@/lib/bokslut/accruals/manual-items'
import { ManualAccrualsEditor } from '@/components/bookkeeping/year-end/ManualAccrualsEditor'
import { parseAmountInput } from '@/lib/money'
import type { AccrualsProposal } from '@/lib/bokslut/accruals/types'
import type {
  PeriodiseringSuggestion,
  PeriodiseringConfidence,
} from '@/lib/bokslut/accruals/auto-detect'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'

type Step = 'vacation' | 'audit' | 'auto' | 'manual' | 'review'

const STEP_ORDER: Step[] = ['vacation', 'audit', 'auto', 'manual', 'review']

/**
 * The steps' names (year_end_accruals.step_*). An enskild firma has no
 * revisor, so its step 2 is the bokslutsarvode.
 */
function stepLabels(isEnskildFirma: boolean, t: (key: string) => string): Record<Step, string> {
  return {
    vacation: t('step_vacation'),
    audit: t(isEnskildFirma ? 'step_audit_ef' : 'step_audit'),
    auto: t('step_auto'),
    manual: t('step_manual'),
    review: t('step_review'),
  }
}

interface PeriodOption {
  id: string
  name: string
  period_start: string
  period_end: string
}

/** autoDetected is null when the invoices could not be looked through. */
type ProposalResponse = AccrualsProposal & { autoDetected: PeriodiseringSuggestion[] | null }

interface AutoState {
  /** key = source_invoice_id + '|' + source_type, value = accepted */
  selections: Record<string, boolean>
}

function suggestionKey(s: PeriodiseringSuggestion): string {
  return `${s.source_invoice_id}|${s.source_type}`
}

// High confidence is the normal case and renders as muted text, not a chip.
function confidenceVariant(c: PeriodiseringConfidence): 'secondary' | 'outline' {
  if (c === 'medium') return 'secondary'
  return 'outline'
}

/** The suggestion's confidence in words (year_end_accruals.confidence_*). */
function confidenceLabel(c: PeriodiseringConfidence, t: (key: string) => string): string {
  if (c === 'high') return t('confidence_high')
  if (c === 'medium') return t('confidence_medium')
  return t('confidence_low')
}

export default function PeriodiseringWizardPage() {
  const searchParams = useSearchParams()
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { company } = useCompany()
  // Entity-aware copy: an enskild firma has no revision and normally closes
  // under K1 (BFNAR 2006:1, förenklat årsbokslut). entity_type is a proxy:
  // no stored flag distinguishes förenklat from full årsbokslut, so all
  // K1 wording stays advisory ("behöver normalt inte").
  const isEF = company?.entity_type === 'enskild_firma'

  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const tAccruals = useTranslations('year_end_accruals')
  const tErrors = useTranslations('common')
  const [periods, setPeriods] = useState<PeriodOption[] | null>(null)
  const [selectedPeriodId, setSelectedPeriodId] = useState<string | null>(
    searchParams.get('period') ?? null,
  )

  const [step, setStep] = useState<Step>('vacation')
  const [proposal, setProposal] = useState<ProposalResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  // Bumped by "Försök igen" to fetch the same period's accruals again.
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [loading, setLoading] = useState(false)

  const [vacationAccepted, setVacationAccepted] = useState(true)
  const [auditState, setAuditState] = useState<AuditFeeState>({
    enabled: false,
    amount: '',
    liabilityAccount: '2992',
  })

  // Default the liability account per entity: 2991 (bokslut) for enskild
  // firma, 2992 (revision) for aktiebolag. The company row loads async, so
  // adjust once it arrives, but never override a state the user has touched.
  useEffect(() => {
    if (!isEF) return
    setAuditState((prev) =>
      prev.enabled || prev.amount !== '' ? prev : { ...prev, liabilityAccount: '2991' },
    )
  }, [isEF])
  const [autoState, setAutoState] = useState<AutoState>({ selections: {} })
  const [manualEntries, setManualEntries] = useState<ManualAccrualEntry[]>([])

  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState<string | null>(null)
  const [postSummary, setPostSummary] = useState<{ created: number; skipped: number } | null>(null)

  // ---- Eligible periods, from the session-cached list (lib/reference-data) ----
  const {
    periods: allPeriods,
    isLoading: periodsLoading,
    error: periodsFetchError,
    refresh: refreshPeriods,
  } = useFiscalPeriods()
  const periodsFailed = Boolean(periodsFetchError)
  useEffect(() => {
    if (periodsLoading || periodsFailed) return
    const eligible = closableFiscalPeriods(allPeriods)
    setPeriods(eligible)
    if (!selectedPeriodId && eligible.length > 0) {
      setSelectedPeriodId(eligible[0].id)
    }
  }, [selectedPeriodId, allPeriods, periodsLoading, periodsFailed])

  // When the step opens with nothing to close yet: the day after the first
  // open year ends (closableFiscalPeriods: not closed, no closing entry, last
  // day passed). Null when every year is already closed.
  const opensOn = useMemo(() => {
    const today = todayIsoStockholm()
    const next = allPeriods
      .filter((p) => !p.is_closed && !p.closing_entry_id && !hasEnded(p.period_end, today))
      .sort((a, b) => a.period_end.localeCompare(b.period_end))[0]
    return next ? addDaysIso(next.period_end, 1) : null
  }, [allPeriods])

  // ---- Fetch accruals snapshot once period chosen ----
  useEffect(() => {
    if (!selectedPeriodId) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setProposal(null)
    fetch(`/api/bookkeeping/fiscal-periods/${selectedPeriodId}/accruals`)
      .then(async (res) => {
        const body = await res.json()
        if (cancelled) return
        if (!res.ok) {
          setLoadError(getUserErrorMessage(body?.error) ?? tAccruals('load_failed'))
          return
        }
        const data = body.data as ProposalResponse
        setProposal(data)
        // Default-check all high-confidence suggestions.
        const initial: Record<string, boolean> = {}
        for (const s of data.autoDetected ?? []) {
          initial[suggestionKey(s)] = s.confidence === 'high'
        }
        setAutoState({ selections: initial })
      })
      .catch(() => {
        if (!cancelled) setLoadError(tAccruals('load_failed'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedPeriodId, loadAttempt, tAccruals])

  const vacationProposal = useMemo(
    () => proposal?.proposals.find((p) => p.kind === 'vacation_liability_change') ?? null,
    [proposal],
  )
  const notices = useMemo(() => proposal?.notices ?? [], [proposal])

  const currentStepIndex = STEP_ORDER.indexOf(step)
  const labels = stepLabels(isEF, tAccruals)
  const progressValue = ((currentStepIndex + 1) / STEP_ORDER.length) * 100
  const showWizard = selectedPeriodId !== null && (periods?.length ?? 0) > 0 && !loading && !loadError

  // ---- Final post ----
  const handlePost = useCallback(async () => {
    if (!selectedPeriodId) return
    setPosting(true)
    setPostError(null)
    try {
      // The vacation change, the fee and the manual entries through the one
      // builder the bokslut wizard uses too (lib/bokslut/accruals/manual-items).
      const shared = buildAccrualItems({
        vacation: !!vacationProposal && vacationAccepted,
        auditFee: auditState,
        manual: [],
      })
      const items: unknown[] = [...shared]
      for (const s of proposal?.autoDetected ?? []) {
        if (!autoState.selections[suggestionKey(s)]) continue
        if (s.source_type === 'supplier_invoice') {
          items.push({
            kind: 'manual_prepaid_expense',
            amount: s.periodisering_amount,
            expense_account: '5800', // safe fallback; user can override in manual list
            prepaid_account: s.suggested_prepaid_account ?? '1710',
            description: s.source_label,
          })
        } else {
          items.push({
            kind: 'deferred_revenue',
            amount: s.periodisering_amount,
            revenue_account: '3001',
            deferred_account: s.suggested_deferred_account ?? '2970',
            description: s.source_label,
          })
        }
      }
      for (const m of manualEntries) {
        const item = manualEntryToItem(m)
        if (item) items.push(item)
      }

      if (items.length === 0) {
        toast({
          title: tAccruals('post_nothing_title'),
          description: tAccruals('post_nothing_description'),
        })
        return
      }

      const res = await fetch(`/api/bookkeeping/fiscal-periods/${selectedPeriodId}/accruals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      })
      const body = await res.json()
      if (!res.ok) {
        setPostError(getUserErrorMessage(body?.error) ?? tAccruals('post_failed'))
        return
      }
      const created = body.data?.created?.length ?? 0
      const skipped = body.data?.skipped?.length ?? 0
      setPostSummary({ created, skipped })
      toast({
        title: tAccruals('posted_count', { count: created }),
        description: skipped > 0 ? tAccruals('posted_skipped', { count: skipped }) : undefined,
      })
    } catch (err) {
      setPostError(err instanceof Error ? getUserErrorMessage(err) : tErrors('unknown_error'))
    } finally {
      setPosting(false)
    }
  }, [
    selectedPeriodId,
    vacationProposal,
    vacationAccepted,
    auditState,
    autoState,
    manualEntries,
    proposal,
    toast,
    tAccruals,
    tErrors,
  ])

  const closingYear = useMemo(() => {
    if (!proposal) return null
    return proposal.fiscalPeriod.period_end.slice(0, 4)
  }, [proposal])

  return (
    <div className="space-y-8">
      <PageHeader
        title={closingYear ? tAccruals('page_title_year', { year: closingYear }) : tAccruals('page_title')}
        // The way back to the bokslut is the quiet parent before the title.
        parent={{ label: tNav('v2_closing'), href: '/bookkeeping/year-end' }}
      />

      {periods === null && !periodsFailed && (
        <LateReveal className="space-y-2">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-4 w-full" />
        </LateReveal>
      )}

      {periodsFailed && <LoadError title={tAccruals('periods_load_failed')} onRetry={() => void refreshPeriods()} />}

      {periods !== null && periods.length === 0 && allPeriods.length === 0 && <EmptyNoFiscalYear started={false} />}

      {periods !== null && periods.length === 0 && allPeriods.length > 0 && (
        <EmptyState
          icon={LockClosedIcon}
          title={tAccruals('empty_title')}
          description={opensOn ? tAccruals('empty_opens_on', { date: formatDate(opensOn) }) : tAccruals('empty_all_closed')}
          secondaryActionLabel={tCommon('back_to_closing')}
          secondaryActionHref="/bookkeeping/year-end"
        />
      )}

      {loadError && <LoadError title={loadError} onRetry={() => setLoadAttempt((n) => n + 1)} />}

      {loading && (
        <LateReveal className="space-y-2">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-20 w-full" />
        </LateReveal>
      )}

      {showWizard && proposal && (
        <>
          <Card>
            <CardContent className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="sm:hidden text-primary font-medium">
                  {tAccruals('step_progress', { current: currentStepIndex + 1, total: STEP_ORDER.length, label: labels[step] })}
                </span>
                {STEP_ORDER.map((s, i) => (
                  <span
                    key={s}
                    className={cn(
                      'hidden sm:inline',
                      i <= currentStepIndex ? 'text-primary font-medium' : 'text-muted-foreground',
                    )}
                  >
                    {labels[s]}
                  </span>
                ))}
              </div>
              <Progress value={progressValue} className="h-2" />
            </CardContent>
          </Card>

          {step === 'vacation' && (
            <VacationStep
              proposal={vacationProposal}
              notices={notices}
              accepted={vacationAccepted}
              onChange={setVacationAccepted}
              onNext={() => setStep('audit')}
            />
          )}
          {step === 'audit' && (
            <AuditStep
              isEF={isEF}
              state={auditState}
              onChange={setAuditState}
              onBack={() => setStep('vacation')}
              onNext={() => setStep('auto')}
            />
          )}
          {step === 'auto' && (
            <AutoStep
              isEF={isEF}
              suggestions={proposal.autoDetected}
              onRetry={() => setLoadAttempt((n) => n + 1)}
              selections={autoState.selections}
              onToggle={(key, val) =>
                setAutoState({ selections: { ...autoState.selections, [key]: val } })
              }
              onBack={() => setStep('audit')}
              onNext={() => setStep('manual')}
            />
          )}
          {step === 'manual' && (
            <ManualStep
              entries={manualEntries}
              onChange={setManualEntries}
              onBack={() => setStep('auto')}
              onNext={() => setStep('review')}
            />
          )}
          {step === 'review' && (
            <ReviewStep
              vacationProposal={vacationProposal}
              vacationAccepted={vacationAccepted}
              auditState={auditState}
              suggestions={proposal.autoDetected ?? []}
              selections={autoState.selections}
              manualEntries={manualEntries}
              postError={postError}
              postSummary={postSummary}
              posting={posting}
              canWrite={canWrite}
              onBack={() => setStep('manual')}
              onPost={handlePost}
            />
          )}
        </>
      )}
    </div>
  )
}

// ============================================================
// Step components
// ============================================================

function VacationStep({
  proposal,
  notices,
  accepted,
  onChange,
  onNext,
}: {
  proposal: AccrualsProposal['proposals'][number] | null
  notices: string[]
  accepted: boolean
  onChange: (v: boolean) => void
  onNext: () => void
}) {
  const t = useTranslations('year_end_accruals')
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('vacation_title')}</CardTitle>
          <p className="text-sm text-muted-foreground">{t('vacation_description')}</p>
        </CardHeader>
        <CardContent>
          {proposal ? (
            <div className="flex items-start justify-between gap-4 rounded-lg p-4 bg-control shadow-raised">
              <div className="flex-1 space-y-2">
                <p className="text-sm font-medium">{proposal.label}</p>
                <p className="text-xs text-muted-foreground">{proposal.description}</p>
                <div className="flex items-center gap-2 pt-1">
                  <Checkbox
                    id="accept-vacation"
                    checked={accepted}
                    onCheckedChange={(c) => onChange(Boolean(c))}
                  />
                  <Label htmlFor="accept-vacation" className="text-sm cursor-pointer select-none">
                    {t('vacation_accept')}
                  </Label>
                </div>
              </div>
              <p className="font-display text-2xl tabular-nums shrink-0">
                {formatCurrency(proposal.amount)}
              </p>
            </div>
          ) : notices.length > 0 ? (
            <div className="space-y-2">
              {notices.map((notice) => (
                <p key={notice} className="text-sm text-muted-foreground">
                  {notice}
                </p>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground italic">{t('vacation_none')}</p>
          )}
        </CardContent>
      </Card>
      <StepBar>
        <Button onClick={onNext}>
          {t('next')} <ArrowRightIcon className="h-4 w-4" />
        </Button>
      </StepBar>
    </div>
  )
}

function AuditStep({
  isEF,
  state,
  onChange,
  onBack,
  onNext,
}: {
  isEF: boolean
  state: AuditFeeState
  onChange: (s: AuditFeeState) => void
  onBack: () => void
  onNext: () => void
}) {
  const t = useTranslations('year_end_accruals')
  const tCommon = useTranslations('common')
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t(isEF ? 'audit_title_ef' : 'audit_title')}</CardTitle>
          <p className="text-sm text-muted-foreground">{t(isEF ? 'audit_description_ef' : 'audit_description')}</p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id="audit-enabled"
              checked={state.enabled}
              onCheckedChange={(c) => onChange({ ...state, enabled: Boolean(c) })}
            />
            <Label htmlFor="audit-enabled" className="text-sm cursor-pointer select-none">
              {t('audit_enable')}
            </Label>
          </div>
          {state.enabled && (
            <div className="grid grid-cols-2 gap-4 rounded-lg p-4 bg-control shadow-raised">
              <div className="space-y-1">
                <Label className="text-xs">{t('audit_amount')}</Label>
                <Input
                  type="number"
                  step="1"
                  min="0"
                  value={state.amount}
                  onChange={(e) => onChange({ ...state, amount: e.target.value })}
                  className="tabular-nums h-9"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">{t('audit_account')}</Label>
                <select
                  className={cn(FIELD_CLASS, FIELD_LINE_CLASS)}
                  value={state.liabilityAccount}
                  onChange={(e) =>
                    onChange({ ...state, liabilityAccount: e.target.value as '2991' | '2992' })
                  }
                >
                  <option value="2992">{t('audit_account_2992')}</option>
                  <option value="2991">{t('audit_account_2991')}</option>
                </select>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
      <StepBar>
        <Button variant="ghost" onClick={onBack}>
          {tCommon('back')}
        </Button>
        <Button onClick={onNext}>
          {t('next')} <ArrowRightIcon className="h-4 w-4" />
        </Button>
      </StepBar>
    </div>
  )
}

function AutoStep({
  isEF,
  suggestions,
  onRetry,
  selections,
  onToggle,
  onBack,
  onNext,
}: {
  isEF: boolean
  suggestions: PeriodiseringSuggestion[] | null
  onRetry: () => void
  selections: Record<string, boolean>
  onToggle: (key: string, val: boolean) => void
  onBack: () => void
  onNext: () => void
}) {
  const t = useTranslations('year_end_accruals')
  const tCommon = useTranslations('common')
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('auto_title')}</CardTitle>
          <p className="text-sm text-muted-foreground">{t('auto_description')}</p>
          {isEF && <p className="text-xs text-muted-foreground">{t('auto_ef_note')}</p>}
        </CardHeader>
        <CardContent className="space-y-3">
          {suggestions === null && <LoadError title={t('load_failed')} onRetry={onRetry} />}
          {suggestions?.length === 0 && (
            <p className="text-sm text-muted-foreground italic">{t('auto_none')}</p>
          )}
          {suggestions?.map((s) => {
            const key = suggestionKey(s)
            return (
              <div
                key={key}
                className="flex items-start gap-3 rounded-lg p-3 bg-control shadow-raised"
              >
                <Checkbox
                  id={`auto-${key}`}
                  checked={!!selections[key]}
                  onCheckedChange={(c) => onToggle(key, Boolean(c))}
                  className="mt-1"
                />
                <div className="flex-1 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    {/* data-ph-mask: source_label is counterparty name + invoice number */}
                    <Label
                      data-ph-mask=""
                      htmlFor={`auto-${key}`}
                      className="text-sm font-medium cursor-pointer select-none"
                    >
                      {s.source_label}
                    </Label>
                    {s.confidence === 'high' ? (
                      <span className="text-xs text-muted-foreground">{confidenceLabel(s.confidence, t)}</span>
                    ) : (
                      <Badge variant={confidenceVariant(s.confidence)}>
                        {confidenceLabel(s.confidence, t)}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{s.reason}</p>
                  <div className="flex items-center gap-4 pt-1 text-xs">
                    <span className="text-muted-foreground">
                      {t(s.source_type === 'supplier_invoice' ? 'auto_target_prepaid_expense' : 'auto_target_deferred_revenue')}
                    </span>
                    <span className="ml-auto font-display tabular-nums text-base">
                      {formatCurrency(s.periodisering_amount)}
                    </span>
                  </div>
                </div>
              </div>
            )
          })}
        </CardContent>
      </Card>
      <StepBar>
        <Button variant="ghost" onClick={onBack}>
          {tCommon('back')}
        </Button>
        <Button onClick={onNext}>
          {t('next')} <ArrowRightIcon className="h-4 w-4" />
        </Button>
      </StepBar>
    </div>
  )
}

function ManualStep({
  entries,
  onChange,
  onBack,
  onNext,
}: {
  entries: ManualAccrualEntry[]
  onChange: (entries: ManualAccrualEntry[]) => void
  onBack: () => void
  onNext: () => void
}) {
  const t = useTranslations('year_end_accruals')
  const tCommon = useTranslations('common')
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('manual_title')}</CardTitle>
          <p className="text-sm text-muted-foreground">{t('manual_description')}</p>
        </CardHeader>
        <CardContent>
          <ManualAccrualsEditor entries={entries} onChange={onChange} />
        </CardContent>
      </Card>
      <StepBar>
        <Button variant="ghost" onClick={onBack}>
          {tCommon('back')}
        </Button>
        <Button onClick={onNext}>
          {t('manual_next')} <ArrowRightIcon className="h-4 w-4" />
        </Button>
      </StepBar>
    </div>
  )
}

function ReviewStep({
  vacationProposal,
  vacationAccepted,
  auditState,
  suggestions,
  selections,
  manualEntries,
  postError,
  postSummary,
  posting,
  canWrite,
  onBack,
  onPost,
}: {
  vacationProposal: AccrualsProposal['proposals'][number] | null
  vacationAccepted: boolean
  auditState: AuditFeeState
  suggestions: PeriodiseringSuggestion[]
  selections: Record<string, boolean>
  manualEntries: ManualAccrualEntry[]
  postError: string | null
  postSummary: { created: number; skipped: number } | null
  posting: boolean
  canWrite: boolean
  onBack: () => void
  onPost: () => void
}) {
  const t = useTranslations('year_end_accruals')
  const tCommon = useTranslations('common')
  // A template is named by its kind, as in the editor (accrual_editor.template_<kind>).
  const tEditor = useTranslations('accrual_editor')
  const auditAmount = parseAmountInput(auditState.amount) ?? NaN
  const auditValid = auditState.enabled && Number.isFinite(auditAmount) && auditAmount > 0
  const selectedSuggestions = suggestions.filter((s) => selections[suggestionKey(s)])
  // What the post will book: the entries the shared builder takes.
  const validManual = manualEntries.filter((m) => manualEntryToItem(m) !== null)

  const totalCount =
    (vacationProposal && vacationAccepted ? 1 : 0) +
    (auditValid ? 1 : 0) +
    selectedSuggestions.length +
    validManual.length

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('review_title')}</CardTitle>
          <p className="text-sm text-muted-foreground">
            {totalCount === 0 ? t('review_none') : t('review_count', { count: totalCount })}
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          {vacationProposal && vacationAccepted && (
            <ReviewLine label={vacationProposal.label} amount={vacationProposal.amount} note={t('review_note_rolled')} />
          )}
          {auditValid && (
            <ReviewLine
              label={
                t(auditState.liabilityAccount === '2991' ? 'review_fee_bokslut' : 'review_fee_revision')
              }
              amount={auditAmount}
              note={t('review_note_reversed')}
            />
          )}
          {selectedSuggestions.map((s) => (
            <ReviewLine
              key={suggestionKey(s)}
              label={t('review_auto_label', { label: s.source_label })}
              amount={s.periodisering_amount}
              note={t(s.source_type === 'supplier_invoice' ? 'review_note_prepaid_expense' : 'review_note_deferred_revenue')}
            />
          ))}
          {validManual.map((m) => {
            const tpl = templateOf(m.templateKind)
            const tplName = tpl ? tEditor(`template_${tpl.kind}`) : null
            // The tags the result leg will carry, e.g. "KS01 · P001".
            const dims = Object.entries(m.dimensions ?? {})
              .filter(([, v]) => v)
              .sort(([a], [b]) => Number(a) - Number(b))
              .map(([, v]) => v)
              .join(' · ')
            return (
              <ReviewLine
                key={m.id}
                label={`${tplName ?? t('review_manual_fallback')}: ${m.description}`}
                amount={parseAmountInput(m.amount) ?? 0}
                note={[tplName, dims].filter(Boolean).join(' · ')}
              />
            )
          })}
        </CardContent>
      </Card>

      {postError && (
        <Card>
          <CardContent className="text-sm text-destructive">{postError}</CardContent>
        </Card>
      )}

      {postSummary && (
        <Card>
          <CardContent className="text-sm">
            {t('posted_count', { count: postSummary.created })}.
            {postSummary.skipped > 0 && ` ${t('posted_skipped', { count: postSummary.skipped })}`}
          </CardContent>
        </Card>
      )}

      <StepBar>
        <Button variant="ghost" onClick={onBack} disabled={posting}>
          {tCommon('back')}
        </Button>
        <Button
          onClick={onPost}
          disabled={!canWrite || totalCount === 0 || postSummary !== null}
          loading={canWrite && posting}
          title={!canWrite ? t('review_needs_write') : undefined}
        >
          {!canWrite ? (
            <>
              <LockClosedIcon className="h-4 w-4" /> {t('review_post_all')}
            </>
          ) : posting ? (
            t('review_posting')
          ) : (
            t('review_post_all')
          )}
        </Button>
      </StepBar>
    </div>
  )
}

function ReviewLine({ label, amount, note }: { label: string; amount: number; note?: string }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg px-3 py-2 bg-control shadow-raised">
      <div className="min-w-0">
        <p className="text-sm font-medium truncate">{label}</p>
        {note && <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
      <p className="font-display text-base tabular-nums shrink-0">{formatCurrency(amount)}</p>
    </div>
  )
}
