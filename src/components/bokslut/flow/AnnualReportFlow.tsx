'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon, ExclamationTriangleIcon } from '@/components/icons'
import { useFiscalScope, useUrlFiscalPeriod } from '@/components/providers/FiscalScopeProvider'
import { StepRail, type StepRailStep } from '@/components/bokslut/StepRail'
import { useReopenClosedYear } from '@/components/bokslut/use-reopen-closed-year'
import { ATTN_ACTION_CLASS, AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyNoFiscalYear, EmptyState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/ui/page-header'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useCompany } from '@/contexts/CompanyContext'
import type { AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import { approvalConfirmations, isK3DraftOnly, issuesByFlowStep } from '@/lib/bokslut/arsredovisning/flow/issues'
import {
  deriveFlowSteps,
  firstOpenFlowStep,
  flowStepFingerprints,
  lockingVersion as lockingVersionOf,
  UNREAD_STEP_FINGERPRINT,
  type FlowFilingState,
  type FlowSignaturesState,
} from '@/lib/bokslut/arsredovisning/flow/state'
import {
  ANNUAL_REPORT_FLOW_STEP_KEYS,
  FLOW_STEP_SLUGS,
  flowStepFromOnePageAnchor,
  flowStepFromSlug,
  type AnnualReportFlowStepKey,
  type ApprovableStepKey,
} from '@/lib/bokslut/arsredovisning/flow/steps'
import {
  askRegisterForRegisteredOffice,
  loadReportWithRegisteredOffice,
} from '@/lib/bokslut/arsredovisning/registered-office-fill'
import type { StepApprovalView } from '@/lib/bokslut/arsredovisning/step-approvals'
import type { ArsredovisningData } from '@/lib/bokslut/arsredovisning/types'
import { isAgmHeld } from '@/lib/bokslut/arsredovisning/agm-date-checks'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { gavaUnderlagOf } from '@/lib/reports/ink2/tax-computation'
import type { INK2Declaration } from '@/lib/reports/ink2/types'
import {
  AnnualReportFlowContext,
  type AnnualReportFlowContextValue,
  type BoardSigningMethod,
  type FlowCompliance,
  type FlowTax,
} from './flow-context'
import { ANNUAL_REPORT_PAGE_PATH, onePageHref, SIE_EXPORT_HREF } from './links'
import { PreviewDialog } from './PreviewDialog'
import { OwnWrites, ReportReadOrder } from './read-order'
import {
  BalanceSheetStep,
  CompanyStep,
  DirectorsReportStep,
  DispositionStep,
  FilingStep,
  IncomeStatementStep,
  NotesStep,
  SignaturesStep,
  TaxStep,
} from './steps'

/** Where a step change scrolls back to: the top of the step rail. */
const FLOW_TOP_ID = 'ar-flow-top'

// The register is asked for a missing säte once per company and visit, not
// once per year picked or retry: every load that finds no säte waits for the
// same answer (registered-office-fill.ts), and the answer is said once.
let registerAnswer: { companyId: string; answer: Promise<string | null> } | null = null

function askRegisterOnce(companyId: string, announce: (office: string) => void): Promise<string | null> {
  if (registerAnswer?.companyId !== companyId) {
    const answer = askRegisterForRegisteredOffice()
    registerAnswer = { companyId, answer }
    void answer.then((office) => {
      if (office) announce(office)
    })
  }
  return registerAnswer.answer
}

interface Loaded {
  report: ArsredovisningData
  compliance: FlowCompliance
  versions: AnnualReportVersionSummary[]
  approvals: Partial<Record<ApprovableStepKey, StepApprovalView>>
  tax: FlowTax
}

/** A finished load, for the try it was made for. */
type LoadState = { attempt: number } & ({ status: 'failed'; message: string } | ({ status: 'ready' } & Loaded))

interface ReportBody {
  error?: unknown
  data?: ArsredovisningData | null
  compliance?: FlowCompliance
}

async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T
  } catch {
    // Safe to ignore: a body that is not JSON reads as no answer, which each caller treats as a failed read.
    return null
  }
}

// A failed read answers null, never an empty list: a signed version read as
// none would show the report as a draft, and missing approvals as unapproved.
async function loadVersions(periodId: string): Promise<AnnualReportVersionSummary[] | null> {
  const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/versions`)
  const body = response.ok ? await readJson<{ data?: AnnualReportVersionSummary[] }>(response) : null
  return Array.isArray(body?.data) ? body.data : null
}

async function loadApprovals(periodId: string): Promise<Partial<Record<ApprovableStepKey, StepApprovalView>> | null> {
  const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/step-approvals`)
  const body = response.ok ? await readJson<{ data?: StepApprovalView[] }>(response) : null
  if (!Array.isArray(body?.data)) return null
  const approvals: Partial<Record<ApprovableStepKey, StepApprovalView>> = {}
  for (const approval of body.data) approvals[approval.step_key] = approval
  return approvals
}

/** The INK2 declaration's tax rutor, as the Inkomstdeklaration page reads them. */
async function loadTax(periodId: string): Promise<FlowTax> {
  try {
    const response = await fetch(`/api/reports/ink2?period_id=${encodeURIComponent(periodId)}`)
    const body = await readJson<{
      data?: Partial<Pick<INK2Declaration, 'confirmedFigures'>> & { ink2s?: Record<string, number | string>; warnings?: string[] }
      error?: unknown
    }>(response)
    if (!response.ok || !body?.data?.ink2s) {
      return { status: 'failed', message: body?.error ? getUserErrorMessage(body.error) : null }
    }
    return {
      status: 'ready',
      facts: { ink2s: body.data.ink2s },
      gavaUnderlag: gavaUnderlagOf(body.data.confirmedFigures ?? []),
      warnings: body.data.warnings ?? [],
    }
  } catch {
    // Safe to ignore: the Skatt step says the computation could not be read and links to the declaration.
    return { status: 'failed', message: null }
  }
}


function FlowSkeleton() {
  const t = useTranslations('annualReportFlow')
  return (
    <div className="space-y-8">
      <PageHeader title={t('title_plain')} />
      <LateReveal className="space-y-6">
        <Skeleton className="mx-auto h-12 w-full max-w-4xl" />
        <div className="mx-auto max-w-3xl space-y-3">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-40 w-full" />
        </div>
      </LateReveal>
    </div>
  )
}

/**
 * The årsredovisning as nine steps, one at a time (concept: Årsredovisning
 * Online's flow in Accounted's own look): Företaget, Resultaträkning,
 * Balansräkning, Skatt, Resultatdisposition, Noter, Förvaltningsberättelse,
 * Underskrifter and Lämna in. Shown to a company with the
 * annual_report_flow switch whose form the steps cover (page.tsx decides);
 * every other company keeps the one-page årsredovisning, which reads and
 * writes the same document.
 *
 * Each year is its own flow: picking another year starts afresh, with its
 * own load and nothing tried yet.
 */
export function AnnualReportFlow({ sendsReturn }: { sendsReturn: boolean }) {
  const t = useTranslations('annualReportFlow')
  const searchParams = useSearchParams()
  const periodId = searchParams.get('period')
  // The year is app-wide context: a visit without ?period takes the sidebar
  // year into the URL, and a pick in the sidebar moves the URL.
  useUrlFiscalPeriod(periodId, ANNUAL_REPORT_PAGE_PATH, { allowAll: false, hideFuture: true })
  const { periodId: scopePeriodId, ready: scopeReady } = useFiscalScope({ allowAll: false, hideFuture: true })

  if (!periodId) {
    if (scopeReady && !scopePeriodId) {
      return (
        <div className="space-y-8">
          <PageHeader title={t('title_plain')} />
          <EmptyNoFiscalYear />
        </div>
      )
    }
    return <FlowSkeleton />
  }
  return <AnnualReportFlowYear key={periodId} periodId={periodId} sendsReturn={sendsReturn} />
}

/**
 * One year's flow. It loads the draft report with its checks, the versions,
 * the approved steps and the tax computation, derives every step's state
 * from them (lib/bokslut/arsredovisning/flow/state.ts) and hands both to the
 * step on screen through AnnualReportFlowContext.
 */
function AnnualReportFlowYear({ periodId, sendsReturn }: { periodId: string; sendsReturn: boolean }) {
  const t = useTranslations('annualReportFlow')
  const tStudio = useTranslations('annualReportStudio')
  const tCommon = useTranslations('common')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { canWrite, lockedTitle } = useViewerLock()
  const { toast } = useToast()
  const { company, role } = useCompany()
  const tSettings = useTranslations('settings_bookkeeping')
  const reopenYear = useReopenClosedYear(periodId)

  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<LoadState | null>(null)
  // What the page shows: the load made for the try in hand; an older one is still loading.
  const load = loaded && loaded.attempt === attempt ? loaded : null
  const [tried, setTried] = useState<ReadonlySet<AnnualReportFlowStepKey>>(() => new Set())
  const [signingMethod, setSigningMethod] = useState<BoardSigningMethod | null>(null)
  // Reads of the report run side by side: the page shows the newest one in,
  // and holds every approval while the newest one failed (read-order.ts).
  const [reads] = useState(() => new ReportReadOrder())
  const [readFailed, setReadFailed] = useState(false)
  const [approveFailure, setApproveFailure] = useState<{ step: ApprovableStepKey; text: string } | null>(null)
  // What the page set itself after an approval came back: a read that started
  // before and comes back after it does not hold it, so it is laid over that
  // read again until a read started after it is shown (#4705).
  const [ownWrites] = useState(() => new OwnWrites<Loaded>())
  const [previewOpen, setPreviewOpen] = useState(false)
  // A link written for the one-page årsredovisning (#ar-step-agm) opens the step that holds it now.
  const [anchorStep] = useState(() =>
    typeof window === 'undefined' ? null : flowStepFromOnePageAnchor(window.location.hash),
  )

  // Storing a säte is an owner's or admin's write, like every company
  // setting: nobody else asks the register.
  const companyId = company?.id ?? null
  const mayAskRegister = role === 'owner' || role === 'admin'

  const readReport = useCallback(async (id: string): Promise<{ ok: true; report: ArsredovisningData; compliance: FlowCompliance } | { ok: false; message: string }> => {
    const body = await loadReportWithRegisteredOffice<ReportBody>({
      loadReport: () =>
        fetch(`/api/bookkeeping/fiscal-periods/${id}/arsredovisning`).then(
          async (response) => (await readJson<ReportBody>(response)) ?? { error: 'unreadable' },
        ),
      askRegister: () =>
        companyId && mayAskRegister
          ? askRegisterOnce(companyId, (office) =>
              toast({
                title: tStudio('registered_office_fetched_title'),
                description: tStudio('registered_office_fetched_description', { office }),
              }),
            )
          : Promise.resolve(null),
    })
    if (body.error || !body.data || !body.compliance) {
      return { ok: false, message: body.error ? getUserErrorMessage(body.error) : t('load_error') }
    }
    return { ok: true, report: body.data, compliance: body.compliance }
  }, [companyId, mayAskRegister, toast, t, tStudio])

  useEffect(() => {
    let cancelled = false
    const read = reads.start()
    void Promise.all([readReport(periodId), loadVersions(periodId), loadApprovals(periodId), loadTax(periodId)])
      .then(([report, versions, approvals, tax]) => {
        if (cancelled) return
        if (!report.ok) {
          setLoaded({ attempt, status: 'failed', message: report.message })
          return
        }
        if (!versions || !approvals) {
          setLoaded({ attempt, status: 'failed', message: t('load_error') })
          return
        }
        // A read started after this one and already shown for the same try holds a newer report.
        const newest = reads.arrived(read)
        setLoaded((current) =>
          !newest && current?.status === 'ready' && current.attempt === attempt
            ? current
            : { attempt, status: 'ready', report: report.report, compliance: report.compliance, versions, approvals, tax },
        )
        setReadFailed(reads.stale)
      })
      .catch(() => {
        if (!cancelled) setLoaded({ attempt, status: 'failed', message: t('load_error') })
      })
    return () => {
      cancelled = true
    }
  }, [periodId, attempt, readReport, reads, t])

  /**
   * Read the report again. True once the page shows a report read after the
   * call began: this read, or one started after it that came back first (an
   * older read coming back later is not shown). False when the read failed:
   * the page keeps what it showed, which may be older than what is stored,
   * and every approval waits (readFailed) until a later read is in.
   */
  const reload = useCallback(async (): Promise<boolean> => {
    const read = reads.start()
    const result = await Promise.all([
      readReport(periodId),
      loadVersions(periodId),
      loadApprovals(periodId),
      loadTax(periodId),
    ]).catch(() => null) // Safe to ignore: a dropped read is told below, and the page keeps what it showed.
    const failed = (title: string): boolean => {
      reads.fail(read)
      const stale = reads.stale
      setReadFailed(stale)
      // A read started after this one is shown already: the page holds what this one would have.
      if (!stale) return true
      toast({ title, variant: 'destructive' })
      return false
    }
    if (!result) return failed(t('load_error'))
    const [report, versions, approvals, tax] = result
    if (!report.ok || !versions || !approvals) return failed(report.ok ? t('load_error') : report.message)
    if (reads.arrived(read)) {
      const shown = ownWrites.layOver(
        { report: report.report, compliance: report.compliance, versions, approvals, tax },
        read,
        periodId,
      )
      setLoaded((current) => (current?.status === 'ready' ? { ...current, ...shown } : current))
    }
    setReadFailed(reads.stale)
    return true
  }, [periodId, readReport, reads, ownWrites, toast, t])

  const ready = load?.status === 'ready' ? load : null
  const lockingVersion = useMemo(() => (ready ? lockingVersionOf(ready.versions) : null), [ready])
  const fingerprints = useMemo(
    () =>
      ready
        ? flowStepFingerprints({
            report: ready.report,
            profile: ready.compliance.profile,
            tax: ready.tax.status === 'ready' ? ready.tax.facts : null,
          })
        : null,
    [ready],
  )
  const issues = useMemo(
    () => (ready ? issuesByFlowStep(ready.compliance.validation.issues, ready.report) : null),
    [ready],
  )
  const states = useMemo(() => {
    if (!ready || !fingerprints) return null
    // Out for signature until every signer has signed; signed, filed or registered after.
    const signatures: FlowSignaturesState = !lockingVersion
      ? 'open'
      : lockingVersion.status === 'ready_for_signature'
        ? 'waiting'
        : 'done'
    const filing: FlowFilingState =
      lockingVersion?.status === 'registered' ? 'done' : lockingVersion?.status === 'filed' ? 'waiting' : 'open'
    return deriveFlowSteps({
      approvals: Object.fromEntries(
        Object.entries(ready.approvals).map(([key, approval]) => [key, approval?.fingerprint]),
      ),
      fingerprints,
      issues: ready.compliance.validation.issues,
      report: ready.report,
      locked: Boolean(lockingVersion),
      signatures,
      filing,
      // Held, as step 9 counts it: a saved date the filing would refuse is not.
      agmRecorded: isAgmHeld(ready.report.forvaltningsberattelse, {
        periodEnd: ready.report.fiscal_period.period_end,
        signedAt: ready.report.signatures.map((signature) => signature.signed_at),
        today: todayIsoStockholm(),
      }),
    })
  }, [ready, fingerprints, lockingVersion])

  const slugStep = flowStepFromSlug(searchParams.get('steg'))
  const step: AnnualReportFlowStepKey = slugStep ?? anchorStep ?? (states ? firstOpenFlowStep(states) : 'company')
  const stepIndex = ANNUAL_REPORT_FLOW_STEP_KEYS.indexOf(step)
  const nextStep = ANNUAL_REPORT_FLOW_STEP_KEYS[stepIndex + 1] ?? null
  const previousStep = stepIndex > 0 ? ANNUAL_REPORT_FLOW_STEP_KEYS[stepIndex - 1] : null

  const goTo = useCallback(
    (target: AnnualReportFlowStepKey) => {
      // The address as it is now: an approval answered after the person picked
      // another year, or left for another page, must not take them back here.
      const params = new URLSearchParams(window.location.search)
      if (window.location.pathname !== pathname || params.get('period') !== periodId) return
      params.set('steg', FLOW_STEP_SLUGS[target])
      router.push(`${pathname}?${params.toString()}`, { scroll: false })
      document.getElementById(FLOW_TOP_ID)?.scrollIntoView({ block: 'start' })
    },
    [pathname, router, periodId],
  )

  const markTried = useCallback((target: AnnualReportFlowStepKey) => {
    setTried((current) => (current.has(target) ? current : new Set(current).add(target)))
  }, [])

  const approveAndContinue = useCallback(
    async (target: ApprovableStepKey): Promise<boolean> => {
      if (!states || !fingerprints || !issues) return false
      // The page may show an older report than the one stored: an approval would record its fingerprint.
      if (reads.stale) return false
      const state = states.find((candidate) => candidate.key === target)
      // A required question left, or a year outside what Accounted supports: not approved.
      if (state && (state.required > 0 || state.blocked > 0)) {
        markTried(target)
        return false
      }
      // A refused approval is said in the footer's note, where Godkänn was pressed.
      setApproveFailure(null)
      const refuse = (error: unknown) => {
        setApproveFailure({
          step: target,
          text: error ? `${t('footer.approve_failed')}: ${getUserErrorMessage(error)}` : t('footer.approve_failed'),
        })
        return false
      }
      // A step whose content could not be read is approved as such; it asks again once it can be read.
      const fingerprint = fingerprints[target] ?? UNREAD_STEP_FINGERPRINT
      let approval: StepApprovalView
      try {
        // Approving records what the approval stands for, the confirmation the
        // one-page årsredovisning's own button records (the K2 assessment on
        // Företaget, the texts on Förvaltningsberättelse), through the same route.
        const confirmations = approvalConfirmations(issues[target])
        if (Object.keys(confirmations).length > 0) {
          const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/compliance`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(confirmations),
          })
          const body = await readJson<{ data?: FlowCompliance; error?: unknown }>(response)
          if (!response.ok || !body?.data) return refuse(body?.error)
          const compliance = body.data
          ownWrites.keep({ periodId, after: reads.latest, apply: (state) => ({ ...state, compliance }) })
          setLoaded((current) => (current?.status === 'ready' ? { ...current, compliance } : current))
        }
        const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/step-approvals`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ step_key: target, fingerprint }),
        })
        const body = await readJson<{ data?: StepApprovalView; error?: unknown }>(response)
        if (!response.ok || !body?.data) return refuse(body?.error)
        approval = body.data
      } catch {
        // The request never reached the server (offline, a dropped connection).
        return refuse(null)
      }
      ownWrites.keep({
        periodId,
        after: reads.latest,
        apply: (state) => ({ ...state, approvals: { ...state.approvals, [target]: approval } }),
      })
      setLoaded((current) =>
        current?.status === 'ready' ? { ...current, approvals: { ...current.approvals, [target]: approval } } : current,
      )
      const following = ANNUAL_REPORT_FLOW_STEP_KEYS[ANNUAL_REPORT_FLOW_STEP_KEYS.indexOf(target) + 1]
      if (following) goTo(following)
      return true
    },
    [periodId, states, fingerprints, issues, reads, ownWrites, markTried, t, goTo],
  )

  const contextValue = useMemo<AnnualReportFlowContextValue | null>(() => {
    if (!ready || !states || !issues || !fingerprints) return null
    return {
      periodId,
      report: ready.report,
      compliance: ready.compliance,
      tax: ready.tax,
      versions: ready.versions,
      lockingVersion,
      approvals: ready.approvals,
      states,
      issues,
      fingerprints,
      step,
      tried,
      canWrite,
      lockedTitle,
      sendsReturn,
      goTo,
      nextStep,
      previousStep,
      approveAndContinue,
      markTried,
      reload,
      readFailed,
      approveFailure,
      openPreview: () => setPreviewOpen(true),
      signingMethod,
      setSigningMethod,
    }
  }, [ready, periodId, states, issues, fingerprints, lockingVersion, step, tried, canWrite, lockedTitle, sendsReturn, goTo, nextStep, previousStep, approveAndContinue, markTried, reload, readFailed, approveFailure, signingMethod])

  if (load?.status === 'failed') {
    // The one page reads the year without the steps' approvals, so it is a
    // way on while trying again cannot help (a read that keeps failing).
    return (
      <div className="space-y-8">
        <PageHeader title={t('title_plain')} />
        <EmptyState tone="error" icon={ExclamationTriangleIcon} title={load.message} description={tCommon('load_error_hint')}>
          <Button variant="outline" size="toolbar" onClick={() => setAttempt((n) => n + 1)}>
            {tCommon('retry')}
          </Button>
          <Button asChild variant="link">
            <Link href={onePageHref(periodId)}>{t('load_error_one_page')}</Link>
          </Button>
        </EmptyState>
      </div>
    )
  }

  if (!contextValue) return <FlowSkeleton />

  const { report } = contextValue
  const statusLabel = lockingVersion ? t(`status.${lockingVersion.status}`) : t('status.draft')
  const pdfBase = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/pdf`
  const pdfSrc = lockingVersion ? `${pdfBase}?version=${encodeURIComponent(lockingVersion.id)}` : pdfBase
  // The K3 document is a granskningsutkast until K3 is released (completeness.ts,
  // AR-K3-DRAFT-ONLY): said from steg 1 and on every step, as the one-page view
  // says it at its top, with what can be done with it instead. Its PDF link is
  // the live draft (pdfBase), never a version locked while K3 was released.
  const k3DraftOnly = isK3DraftOnly(contextValue.compliance.validation.issues)

  const railSteps: StepRailStep[] = contextValue.states.map((state, i) => {
    const settled = state.status === 'approved' || state.status === 'done'
    let sub: string | null = null
    let warn = false
    if (state.status === 'changed') {
      sub = t('rail.changed')
      warn = true
    } else if (!settled && state.deviations > 0) {
      sub = t('rail.deviations', { count: state.deviations })
      warn = true
    } else if (!settled && state.questions > 0) {
      sub = t('rail.questions', { count: state.questions })
      warn = tried.has(state.key)
    } else if (state.status === 'waiting') {
      sub = t('rail.waiting')
    } else if (settled) {
      sub = i >= 7 ? t('rail.done') : t('rail.approved')
    }
    return {
      key: state.key,
      label: t(`rail_steps.${state.key}`),
      state: state.key === step ? 'current' : settled ? 'done' : 'upcoming',
      sub,
      warn,
    }
  })

  return (
    <AnnualReportFlowContext.Provider value={contextValue}>
      <div className="space-y-8">
        <PageHeader
          title={t('title', { year: report.fiscal_period.name })}
          description={
            <span data-ph-mask="">
              {report.company.org_number ? `${report.company.name} · ${report.company.org_number}` : report.company.name}
            </span>
          }
          action={
            <div className="flex items-center gap-2">
              <Badge variant={lockingVersion?.status === 'registered' ? 'outline' : 'default'}>{statusLabel}</Badge>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-toolbar" aria-label={t('menu.label')}>
                    <EllipsisHorizontalIcon className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem asChild>
                    <Link href={`/bookkeeping/year-end?period=${encodeURIComponent(periodId)}`}>{t('menu.bokslut')}</Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <a href={pdfSrc} download>
                      {t('menu.download')}
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link href={onePageHref(periodId)}>{t('menu.one_page')}</Link>
                  </DropdownMenuItem>
                  {reopenYear.offered ? (
                    <DropdownMenuItem onSelect={reopenYear.ask}>
                      {tSettings('fy_reopen_closed_submit')}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          }
        />

        <div id={FLOW_TOP_ID} className="scroll-mt-24" />
        <StepRail
          stacked
          className="mx-auto max-w-4xl"
          ariaLabel={t('rail_label')}
          steps={railSteps}
          onSelect={(key) => goTo(key as AnnualReportFlowStepKey)}
        />

        <div className="mx-auto w-full max-w-3xl space-y-6">
          {k3DraftOnly ? (
            <AttnLine>
              {t.rich('k3_draft', {
                pdf: (chunks) => (
                  <a href={pdfBase} download className={ATTN_ACTION_CLASS}>
                    {chunks}
                  </a>
                ),
                sie: (chunks) => (
                  <Link href={SIE_EXPORT_HREF} className={ATTN_ACTION_CLASS}>
                    {chunks}
                  </Link>
                ),
              })}
            </AttnLine>
          ) : null}
          {report.result_pending_close ? (
            <AttnLine
              action={{
                label: t('not_closed_action'),
                href: `/bookkeeping/year-end?period=${encodeURIComponent(periodId)}`,
              }}
            >
              {t('not_closed', { year: report.fiscal_period.name })}
            </AttnLine>
          ) : null}
          <StepScreen step={step} />
        </div>
      </div>
      {reopenYear.dialog}
      <PreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        src={pdfSrc}
        title={t('title', { year: report.fiscal_period.name })}
        status={statusLabel}
      />
    </AnnualReportFlowContext.Provider>
  )
}

function StepScreen({ step }: { step: AnnualReportFlowStepKey }) {
  switch (step) {
    case 'company':
      return <CompanyStep />
    case 'income_statement':
      return <IncomeStatementStep />
    case 'balance_sheet':
      return <BalanceSheetStep />
    case 'tax':
      return <TaxStep />
    case 'disposition':
      return <DispositionStep />
    case 'notes':
      return <NotesStep />
    case 'directors_report':
      return <DirectorsReportStep />
    case 'signatures':
      return <SignaturesStep />
    case 'filing':
      return <FilingStep />
  }
}
