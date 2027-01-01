'use client'

import * as React from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { DigitalInlamning } from '@/components/bokslut/DigitalInlamning'
import { ArrowTopRightOnSquareIcon, DocumentArrowDownIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Input } from '@/components/ui/input'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/use-toast'
import { KAPITAL_PATH } from '@/lib/bolaget/meetings/types'
import type { MeetingSummary } from '@/lib/bolaget/meetings/view'
import {
  bolagsverketProgress,
  digitalFilingOffered,
  digitalFrameworkIssue,
  filingHubProgress,
  fiscalYearLabelOf,
  ink2DeadlineForYear,
  type BolagsverketSubmissionLike,
  type DeadlineRowLike,
} from '@/lib/bokslut/arsredovisning/flow/filing'
import { isK3DraftOnly } from '@/lib/bokslut/arsredovisning/flow/issues'
import { agmDateIssues, agmDateIssueText, isAgmHeld } from '@/lib/bokslut/arsredovisning/agm-date-checks'
import type { AgmDecisionBooking } from '@/lib/bokslut/arsredovisning/agm-decision-booking'
import { isAgmRecorded } from '@/lib/bokslut/arsredovisning/workflow-steps'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { ANNUAL_MEETING_MONTHS, BOLAGSVERKET_FILING_MONTHS, deadlineAfterYearEnd } from '@/lib/tax/annual-report-deadlines'
import { useAnnualReportFlow } from '../flow-context'
import { DoneCard, HubBadge, HubRow, Timeline, type DoneFile, type HubGlyphState, type TimelinePoint } from '../filing-parts'
import { FlowContinueButton, FlowFooter, FlowOkLine, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'
import { AnswerChoice, FlowQuestion } from '../questions'
import { enqueueFlowSave } from '../save-queue'

const JSON_HEADERS = { 'Content-Type': 'application/json' }

/** Answered by the årsstämma row on this step itself, not on the one page. */
const ANSWERED_HERE: ReadonlySet<string> = new Set(['AR-AGM-DATE', 'AR-AGM-DISPOSITION-OUTCOME', 'AR-AGM-ALTERNATIVE-MISSING'])

type AgmOutcome = 'proposal_approved' | 'alternative_decision'
type HubKey = 'agm' | 'bolagsverket' | 'ink2' | 'book'

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    return (await response.json()) as Record<string, unknown>
  } catch {
    // Safe to ignore: a body that is not JSON reads as no answer, and the caller reports the failed request.
    return null
  }
}

/**
 * Steg 9, Lämna in: the things that finish the year, one row each, the
 * first not done open. The årsstämma (its date and its decision on the
 * result, saved as the one-page view saves them, and its minutes in Bolaget
 * where the company has it), the årsredovisning at Bolagsverket (the digital
 * filing reused as it is, then a timeline of what Bolagsverket answered; on
 * paper the same instructions as the one-page view), the INK2 with its
 * deadline from the calendar (ticked off as the deadline list ticks it), and
 * booking the stämma's decision, which is done where it is done today and
 * read from the books (agm-decision-booking.ts). Once the årsstämma is
 * recorded, the årsredovisning registered, the INK2 ticked off and the
 * decision booked, the year is done and the step says so first.
 */
export function FilingStep() {
  const t = useTranslations('annualReportFlow')
  const tSteps = useTranslations('annualReportSteps')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { formatDateLong } = useFormat()
  const { periodId, report, compliance, issues, lockingVersion, canWrite, lockedTitle, sendsReturn, goTo, reload } = useAnnualReportFlow()
  const base = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning`
  const fb = report.forvaltningsberattelse
  const periodEnd = report.fiscal_period.period_end
  const today = todayIsoStockholm()
  const agmDeadline = deadlineAfterYearEnd(periodEnd, ANNUAL_MEETING_MONTHS)
  const bolagsverketDeadline = deadlineAfterYearEnd(periodEnd, BOLAGSVERKET_FILING_MONTHS)
  const declarationHref = `/reports/ink2-declaration?from_date=${periodEnd}&to_date=${periodEnd}`
  const digitalOffered = digitalFilingOffered(compliance)
  // Why a K3 report is not filed digitally yet: said in the Bolagsverket row in the check's
  // own words (eligibility.ts), never in a copy of them here.
  const frameworkNotDigital = digitalFrameworkIssue(compliance.eligibility.digital_issues)
  // A granskningsutkast is never signed (isK3DraftOnly): no row leads it to Underskrifter,
  // where nothing can be done with it; the line above every step says what applies.
  const toSignatures = isK3DraftOnly(compliance.validation.issues)
    ? undefined
    : { label: t('filing.to_signatures'), onClick: () => goTo('signatures') }
  const signedVersion = lockingVersion && lockingVersion.status !== 'ready_for_signature' ? lockingVersion : null

  // ── What the step loads besides the flow's own data ──────────────

  // The year's årsstämma in Bolaget, for its minutes. Not ok: Bolaget is not on for the company.
  const [meetings, setMeetings] = React.useState<{ available: boolean; meeting: MeetingSummary | null } | null>(null)
  React.useEffect(() => {
    let cancelled = false
    fetch(`/api/bolaget/meetings?kind=arsstamma&fiscal_period_id=${encodeURIComponent(periodId)}`)
      .then(async (response) => {
        if (!response.ok) return { available: false, meeting: null }
        const body = await readJson(response)
        const list = (body?.data as { meetings?: MeetingSummary[] } | undefined)?.meetings ?? []
        const meeting = [...list].sort((a, b) => b.meeting_date.localeCompare(a.meeting_date))[0] ?? null
        return { available: true, meeting }
      })
      .catch(() => ({ available: false, meeting: null })) // the minutes are a link: without the read the row offers none
      .then((value) => {
        if (!cancelled) setMeetings(value)
      })
    return () => {
      cancelled = true
    }
  }, [periodId])

  // The INK2 deadline the calendar holds for the year (none: nothing to tick off).
  const [deadlineKey, setDeadlineKey] = React.useState(0)
  const [ink2, setInk2] = React.useState<{ row: DeadlineRowLike | null } | 'failed' | null>(null)
  React.useEffect(() => {
    let cancelled = false
    fetch(`/api/deadlines?type=tax&from=${encodeURIComponent(periodEnd)}`)
      .then(async (response) => {
        const body = response.ok ? await readJson(response) : null
        const rows = body?.data
        return Array.isArray(rows) ? { row: ink2DeadlineForYear(rows as DeadlineRowLike[], periodEnd) } : ('failed' as const)
      })
      .catch(() => 'failed' as const) // the row then says the deadline could not be read
      .then((value) => {
        if (!cancelled) setInk2(value)
      })
    return () => {
      cancelled = true
    }
  }, [periodEnd, deadlineKey])

  // What Bolagsverket answered: the digital filing's submissions (none while it is not offered).
  const [submissionsKey, setSubmissionsKey] = React.useState(0)
  const [submissions, setSubmissions] = React.useState<BolagsverketSubmissionLike[]>([])
  React.useEffect(() => {
    if (!digitalOffered) return
    let cancelled = false
    fetch(`/api/extensions/ext/bolagsverket/submissions?fiscal_period_id=${encodeURIComponent(periodId)}`)
      .then(async (response) => {
        const body = response.ok ? await readJson(response) : null
        const rows = body?.data
        return Array.isArray(rows) ? (rows as BolagsverketSubmissionLike[]) : []
      })
      .catch(() => [] as BolagsverketSubmissionLike[]) // the version's own status still says filed or registered
      .then((rows) => {
        if (!cancelled) setSubmissions(rows)
      })
    return () => {
      cancelled = true
    }
  }, [periodId, digitalOffered, submissionsKey])

  const progress = bolagsverketProgress(lockingVersion, submissions)
  const registered = progress.reached === 4

  // Back from Bolagsverket's e-tjänst in another tab: read again what it answered.
  const following = digitalOffered && signedVersion !== null && !registered
  React.useEffect(() => {
    if (!following) return
    const onFocus = () => {
      setSubmissionsKey((n) => n + 1)
      void reload()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [following, reload])

  // ── The årsstämma ──────────────────────────────────────────────────

  const saved = {
    date: fb.agm_date ?? '',
    outcome: fb.agm_disposition_outcome ?? null,
    decision: fb.agm_disposition_decision ?? '',
  }
  const [agmDate, setAgmDate] = React.useState(saved.date)
  const [agmOutcome, setAgmOutcome] = React.useState<AgmOutcome | null>(saved.outcome)
  const [agmDecision, setAgmDecision] = React.useState(saved.decision)
  const [savingAgm, setSavingAgm] = React.useState(false)
  // A stämma that could not be saved says so beside its button (RowFailure), never in a toast.
  const [agmFailure, setAgmFailure] = React.useState<string | null>(null)
  const agmRecorded = isAgmRecorded(fb)
  // The date's own checks, the ones the filing runs (agm-date-checks.ts):
  // shown next to the date as it is typed, and a saved date one of them
  // stops is not a held stämma yet. A stämma held late is held, flagged.
  const agmFacts = { periodEnd, signedAt: report.signatures.map((signature) => signature.signed_at), today }
  const agmInputIssues = agmDateIssues({ ...agmFacts, agmDate })
  const savedAgmIssues = agmDateIssues({ ...agmFacts, agmDate: saved.date })
  const agmDone = isAgmHeld(fb, agmFacts)
  const agmLate = savedAgmIssues.some((issue) => issue.severity === 'warning')
  const agmDirty =
    agmDate !== saved.date ||
    agmOutcome !== saved.outcome ||
    (agmOutcome === 'alternative_decision' && agmDecision.trim() !== saved.decision.trim())
  const agmComplete = isAgmRecorded({
    agm_date: agmDate,
    agm_disposition_outcome: agmOutcome,
    agm_disposition_decision: agmDecision,
  })
  // Held after the board signed: the form opens once a version is locked (or a stämma is already saved).
  const agmOpenForEntry = lockingVersion !== null || agmRecorded || saved.date !== ''

  // Whether the books hold the stämma's decision: read once it is held, and again when its date or decision changes.
  // undefined: not read yet. null: nothing to follow (a form without a carry).
  const [bookingKey, setBookingKey] = React.useState(0)
  const [bookingRead, setBookingRead] = React.useState<AgmDecisionBooking | 'failed' | null | undefined>(undefined)
  React.useEffect(() => {
    if (!agmDone) return
    let cancelled = false
    fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/agm-decision-booking`)
      .then(async (response) => {
        const body = response.ok ? await readJson(response) : null
        return body && 'data' in body ? (body.data as AgmDecisionBooking | null) : ('failed' as const)
      })
      .catch(() => 'failed' as const) // the row then says it could not be read
      .then((value) => {
        if (!cancelled) setBookingRead(value)
      })
    return () => {
      cancelled = true
    }
  }, [periodId, agmDone, saved.date, saved.outcome, bookingKey])
  const bookingFailed = agmDone && bookingRead === 'failed'
  const booking = agmDone && bookingRead !== 'failed' ? (bookingRead ?? null) : null
  const booked = booking?.status === 'booked'

  const saveAgm = async () => {
    setAgmFailure(null)
    if (!canWrite || savingAgm || !agmDirty) return
    setSavingAgm(true)
    try {
      // The fields the one-page view's "Spara stämman" sends, and only those: the narrative route writes what it is sent.
      // It waits its turn behind the other steps' saves to the same route (save-queue.ts).
      const response = await enqueueFlowSave(periodId, 'narrative', () =>
        fetch(`${base}/narrative`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            agm_date: agmDate || null,
            agm_disposition_outcome: agmOutcome,
            agm_disposition_decision: agmOutcome === 'alternative_decision' ? agmDecision.trim() || null : null,
          }),
        }).catch(() => null), // never sent (offline): the toast below says the stämma was not saved
      )
      if (!response || !response.ok) {
        const body = response ? await readJson(response) : null
        setAgmFailure(`${t('filing.agm_save_failed')}: ${getErrorMessage(body, { locale })}`)
        return
      }
      await reload()
      toast({ title: t('filing.agm_saved') })
    } finally {
      setSavingAgm(false)
    }
  }

  // ── The INK2 ───────────────────────────────────────────────────────

  const ink2Row = ink2 !== null && ink2 !== 'failed' ? ink2.row : null
  const [markingInk2, setMarkingInk2] = React.useState(false)
  // What is uploaded or sent is an utkast until it is signed on Mina sidor, so
  // ticking the deadline off asks first whether the return is signed.
  const [confirmInk2Open, setConfirmInk2Open] = React.useState(false)
  const [ink2Failure, setInk2Failure] = React.useState<string | null>(null)
  // Answers why the mark failed (its confirm says it; the unmark link says it under the links), null when saved.
  const markInk2 = async (completed: boolean): Promise<string | null> => {
    if (!ink2Row || !canWrite || markingInk2) return null
    setInk2Failure(null)
    setMarkingInk2(true)
    try {
      // The target state, as the deadline list sends it: never a toggle.
      const response = await fetch(`/api/deadlines/${ink2Row.id}/complete`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ is_completed: completed }),
      }).catch(() => null) // never sent (offline): the toast below says the mark was not saved
      if (!response || !response.ok) {
        const body = response ? await readJson(response) : null
        return `${t('filing.ink2_mark_failed')}: ${getErrorMessage(body, { locale })}`
      }
      setDeadlineKey((n) => n + 1)
      return null
    } finally {
      setMarkingInk2(false)
    }
  }

  // ── Where the year stands ──────────────────────────────────────────

  const hub = filingHubProgress({
    agmRecorded: agmDone,
    registered,
    // Not done while the deadline loads or could not be read, so the year never reads as done before it is.
    ink2Filed: ink2 === null || ink2 === 'failed' ? false : ink2Row ? ink2Row.is_completed : null,
    // Nor while the booking loads or could not be read; left out only when the books cannot tell.
    decisionBooked: agmDone && bookingRead !== undefined && !bookingFailed && !booking?.status ? null : booked,
  })
  const firstOpen: HubKey | null = !agmDone
    ? 'agm'
    : !registered
      ? 'bolagsverket'
      : ink2 === 'failed' || (ink2Row && !ink2Row.is_completed)
        ? 'ink2'
        : bookingFailed || booking?.status === 'not_booked'
          ? 'book'
          : null
  const [openRow, setOpenRow] = React.useState<HubKey | null | undefined>(undefined)
  const open = openRow === undefined ? firstOpen : openRow
  const toggle = (key: HubKey) => setOpenRow(open === key ? null : key)
  const [paperOpen, setPaperOpen] = React.useState(false)
  const [historyOpen, setHistoryOpen] = React.useState(false)

  const late = (due: string) => isPastDue(due, today)
  const yearLabel = fiscalYearLabelOf(periodEnd) ?? report.fiscal_period.name
  const versionPdf = (versionId: string) => `${base}/pdf?version=${encodeURIComponent(versionId)}`
  const bolaget = meetings?.available === true
  const meeting = meetings?.meeting ?? null
  const minutesPdf = meeting ? `/api/bolaget/meetings/${encodeURIComponent(meeting.corporate_meeting_id)}/pdf` : null
  // Kapital books a dividend and nothing else: what is left of the result, or all of it without a dividend, takes a verifikat.
  const noDividend = saved.outcome === 'proposal_approved' && fb.proposed_dividend === 0
  const bookInKapital = bolaget && !noDividend && !booking?.dividend_booked
  const questions = issues.filing.questions.filter((issue) => !ANSWERED_HERE.has(issue.code))

  // ── The årsstämma row ──────────────────────────────────────────────

  const agmBadge = agmDone ? (
    <HubBadge tone={agmLate ? 'attention' : 'done'}>{t('filing.agm_held', { date: formatDateLong(saved.date) })}</HubBadge>
  ) : agmRecorded ? (
    <HubBadge tone="attention">{t('filing.agm_date_wrong')}</HubBadge>
  ) : (
    <HubBadge tone={late(agmDeadline) ? 'attention' : 'open'}>{t('filing.agm_not_held')}</HubBadge>
  )

  const agmBody = !agmOpenForEntry ? (
    <AttnLine tone="info" action={toSignatures}>
      {t('filing.agm_after_signing')}
    </AttnLine>
  ) : registered && agmRecorded ? (
    <div className="space-y-2">
      <FlowOkLine>{t('filing.agm_held_on', { date: formatDateLong(saved.date) })}</FlowOkLine>
      <p className="max-w-[560px] text-[13px] leading-5 whitespace-pre-line text-foreground/80">
        {saved.outcome === 'alternative_decision' ? saved.decision : fb.resultatdisposition}
      </p>
    </div>
  ) : (
    <div>
      {lockingVersion?.status === 'ready_for_signature' ? (
        <AttnLine tone="info" className="pb-2">
          {t('filing.agm_after_signing')}
        </AttnLine>
      ) : null}
      <FlowQuestion
        question={t('filing.agm_date')}
        help={t('filing.agm_date_help')}
        className="pt-0"
        answer={
          <Input
            type="date"
            value={agmDate}
            onChange={(event) => setAgmDate(event.target.value)}
            aria-label={t('filing.agm_date')}
            disabled={!canWrite}
            title={lockedTitle}
            className="w-40"
          />
        }
      >
        {agmInputIssues.length > 0 ? (
          <div className="space-y-2">
            {agmInputIssues.map((issue) => (
              <AttnLine key={issue.code}>{agmDateIssueText(issue)}</AttnLine>
            ))}
          </div>
        ) : null}
      </FlowQuestion>
      <FlowQuestion
        question={t('filing.agm_decision')}
        help={t('filing.agm_decision_help')}
        answer={
          <AnswerChoice<AgmOutcome>
            value={agmOutcome}
            options={[
              { value: 'proposal_approved', label: t('filing.agm_proposal') },
              { value: 'alternative_decision', label: t('filing.agm_alternative') },
            ]}
            onChange={setAgmOutcome}
            label={t('filing.agm_decision')}
            disabled={!canWrite}
            title={lockedTitle}
          />
        }
      >
        {agmOutcome === 'proposal_approved' && fb.resultatdisposition ? (
          <div className="rounded-lg bg-secondary/35 px-3.5 py-3 text-[13px] leading-5 whitespace-pre-line text-foreground/80">
            {fb.resultatdisposition}
          </div>
        ) : agmOutcome === 'alternative_decision' ? (
          <div className="space-y-1">
            <label htmlFor="ar-flow-agm-decision" className="text-xs text-muted-foreground">
              {t('filing.agm_alternative_label')}
            </label>
            <Textarea
              id="ar-flow-agm-decision"
              value={agmDecision}
              onChange={(event) => setAgmDecision(event.target.value)}
              rows={3}
              disabled={!canWrite}
              title={lockedTitle}
            />
          </div>
        ) : null}
      </FlowQuestion>
      <div className="flex flex-wrap items-center justify-end gap-3 pt-3">
        {agmDirty && !agmComplete ? <span className="text-xs text-muted-foreground">{t('filing.agm_incomplete')}</span> : null}
        <Button
          size="toolbar"
          variant={agmDirty ? 'default' : 'outline'}
          onClick={() => void saveAgm()}
          loading={savingAgm}
          disabled={!canWrite || !agmDirty || savingAgm}
          title={lockedTitle}
        >
          {t('filing.agm_save')}
        </Button>
        <RowFailure className="basis-full text-right">{agmFailure}</RowFailure>
      </div>
    </div>
  )

  // The minutes follow the stämma, so they show once its form is open.
  const minutes = bolaget && agmOpenForEntry ? (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t-hairline pt-4">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-strong">{t('filing.minutes_title')}</div>
        <div className="text-xs text-muted-foreground">
          {meeting ? t('filing.minutes_in_bolaget', { date: formatDateLong(meeting.meeting_date) }) : t('filing.minutes_none')}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {meeting && minutesPdf ? (
          <>
            <Button asChild variant="outline" size="toolbar">
              <a href={minutesPdf} target="_blank" rel="noopener noreferrer">
                <DocumentArrowDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
                {t('filing.minutes_pdf')}
              </a>
            </Button>
            <Button asChild variant="outline" size="toolbar">
              <Link href={`/bolaget/moten?id=${encodeURIComponent(meeting.corporate_meeting_id)}`}>{t('filing.minutes_open')}</Link>
            </Button>
          </>
        ) : (
          <Button asChild variant="outline" size="toolbar">
            <Link href="/bolaget/moten">{t('filing.minutes_write')}</Link>
          </Button>
        )}
      </div>
    </div>
  ) : null

  // ── The Bolagsverket row ───────────────────────────────────────────

  const bvBadge = registered ? (
    <HubBadge tone="done">{t('filing.bv_registered')}</HubBadge>
  ) : progress.attention ? (
    <HubBadge tone="attention">{t(`filing.bv_attention_${progress.attention}`)}</HubBadge>
  ) : progress.reached === 3 ? (
    <HubBadge tone="open">{t('filing.bv_review')}</HubBadge>
  ) : progress.reached === 1 ? (
    <HubBadge tone="open">{t('filing.bv_awaiting_certificate')}</HubBadge>
  ) : (
    <HubBadge tone={late(bolagsverketDeadline) ? 'attention' : 'open'}>{t('filing.bv_not_filed')}</HubBadge>
  )
  const bvGlyph: HubGlyphState = registered ? 'done' : progress.reached > 0 || progress.attention ? 'now' : 'empty'

  const submission = progress.submission
  const timeline: TimelinePoint[] = [
    {
      key: 'sent',
      title: t('filing.tl_sent'),
      detail: submission?.uploaded_at ? formatDateLong(submission.uploaded_at) : null,
    },
    {
      key: 'certificate',
      title:
        progress.reached > 1
          ? submission?.undertecknare_namn
            ? t('filing.tl_certificate_signed_by', { name: submission.undertecknare_namn })
            : t('filing.tl_certificate_signed')
          : submission?.undertecknare_namn
            ? t('filing.tl_certificate_by', { name: submission.undertecknare_namn })
            : t('filing.tl_certificate'),
      detail: progress.reached === 1 ? t('filing.tl_certificate_now') : null,
      actions: submission?.bolagsverket_url ? (
        <Button asChild variant="outline" size="toolbar">
          <a href={submission.bolagsverket_url} target="_blank" rel="noopener noreferrer">
            <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('filing.open_bolagsverket')}
          </a>
        </Button>
      ) : null,
    },
    { key: 'received', title: t('filing.tl_received') },
    {
      key: 'registered',
      title: t('filing.tl_registered'),
      detail: registered
        ? submission?.registered_at
          ? formatDateLong(submission.registered_at)
          : null
        : t('filing.tl_registered_now'),
    },
  ]

  const paperSteps = (
    <div className="space-y-3 rounded-lg bg-secondary/35 px-4 py-3.5">
      <p className="text-[13px] font-medium text-strong">{tSteps('filing_paper_title')}</p>
      <ol className="list-decimal space-y-1.5 pl-5 text-[13px] leading-5 text-foreground/80">
        <li>{tSteps('filing_paper_step_sign')}</li>
        <li>{tSteps('filing_paper_step_agm', { date: formatDateLong(agmDeadline) })}</li>
        <li>{tSteps('filing_paper_step_certify')}</li>
        <li>
          {tSteps('filing_paper_step_send')} {tSteps('filing_due_after_meeting', { date: formatDateLong(bolagsverketDeadline) })}
        </li>
      </ol>
      {lockingVersion ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild variant="outline" size="toolbar">
            <a href={versionPdf(lockingVersion.id)} target="_blank" rel="noopener noreferrer">
              <DocumentArrowDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('filing.download_for_signing')}
            </a>
          </Button>
          <span className="text-xs text-muted-foreground">{tSteps('filing_pdf_not_digital')}</span>
        </div>
      ) : null}
    </div>
  )

  const attentionLine = progress.attention ? <AttnLine>{t(`filing.bv_${progress.attention}`)}</AttnLine> : null

  let bvBody: React.ReactNode
  if (!signedVersion) {
    bvBody = (
      <AttnLine tone="info" action={toSignatures}>
        {t('filing.bv_after_signing')}
      </AttnLine>
    )
  } else if (registered) {
    bvBody = (
      <div className="space-y-4">
        <Timeline points={timeline} reached={4} />
        <Button asChild variant="outline" size="toolbar">
          <a href={versionPdf(signedVersion.id)} target="_blank" rel="noopener noreferrer">
            <DocumentArrowDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
            {t('filing.bv_download_registered')}
          </a>
        </Button>
      </div>
    )
  } else if (!digitalOffered) {
    bvBody = paperSteps
  } else if (progress.reached > 0 && progress.attention === null) {
    bvBody = (
      <div className="space-y-4">
        <Timeline points={timeline} reached={progress.reached} />
        <button
          type="button"
          className={QUIET_LINK_CLASS}
          onClick={() => setHistoryOpen((value) => !value)}
          aria-expanded={historyOpen}
        >
          {historyOpen ? t('filing.bv_history_hide') : t('filing.bv_history_show')}
        </button>
        {historyOpen ? <DigitalInlamning periodId={periodId} /> : null}
      </div>
    )
  } else {
    bvBody = (
      <div className="space-y-4">
        {progress.reached > 0 ? <Timeline points={timeline} reached={progress.reached} /> : null}
        {attentionLine}
        {progress.reached === 0 ? (
          // The paper steps' sentence, reused: the row's date is the last day, and the month after the stämma may end sooner.
          <p className="max-w-[560px] text-[13px] leading-5 text-pretty text-foreground/80">
            {tSteps('filing_due_after_meeting', { date: formatDateLong(bolagsverketDeadline) })}
          </p>
        ) : null}
        <DigitalInlamning periodId={periodId} />
        <button type="button" className={QUIET_LINK_CLASS} onClick={() => setPaperOpen((value) => !value)} aria-expanded={paperOpen}>
          {t('filing.paper_instead')}
        </button>
        {paperOpen ? paperSteps : null}
      </div>
    )
  }

  // ── The INK2 row ───────────────────────────────────────────────────

  const ink2Done = ink2Row?.is_completed === true
  const ink2Badge = ink2Done ? (
    <HubBadge tone="done">{t('filing.ink2_filed')}</HubBadge>
  ) : ink2 === 'failed' ? null : (
    <HubBadge tone={ink2Row && late(ink2Row.due_date) ? 'attention' : 'open'}>{t('filing.ink2_not_filed')}</HubBadge>
  )
  let ink2Body: React.ReactNode
  if (ink2 === null) {
    ink2Body = (
      <LateReveal className="space-y-2">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-8 w-48" />
      </LateReveal>
    )
  } else if (ink2Done && ink2Row) {
    ink2Body = (
      <div className="space-y-3">
        <FlowOkLine>
          {ink2Row.completed_at ? t('filing.ink2_marked_on', { date: formatDateLong(ink2Row.completed_at) }) : t('filing.ink2_marked')}
        </FlowOkLine>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Link href={declarationHref} className={QUIET_LINK_CLASS}>
            {t('filing.ink2_open')}
          </Link>
          {canWrite ? (
            <button type="button" className={QUIET_LINK_CLASS} onClick={() => void markInk2(false).then(setInk2Failure)} disabled={markingInk2}>
              {t('filing.ink2_unmark')}
            </button>
          ) : null}
        </div>
        <RowFailure>{ink2Failure}</RowFailure>
      </div>
    )
  } else {
    ink2Body = (
      <div className="space-y-4">
        <p className="max-w-[560px] text-[13px] leading-5 text-pretty text-foreground/80">{sendsReturn ? t('filing.ink2_body_send') : t('filing.ink2_body')}</p>
        {ink2 === 'failed' ? (
          <AttnLine
            tone="info"
            action={{
              label: tCommon('retry'),
              onClick: () => {
                setInk2(null)
                setDeadlineKey((n) => n + 1)
              },
            }}
          >
            {t('filing.ink2_deadline_failed')}
          </AttnLine>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="toolbar">
            <Link href={declarationHref}>{t('filing.ink2_open')}</Link>
          </Button>
          {ink2Row ? (
            <Button size="toolbar" onClick={() => setConfirmInk2Open(true)} loading={markingInk2} disabled={!canWrite || markingInk2} title={lockedTitle}>
              {t('filing.ink2_mark')}
            </Button>
          ) : null}
        </div>
        <ConfirmDialog
          open={confirmInk2Open}
          onOpenChange={setConfirmInk2Open}
          title={t('filing.ink2_confirm_title')}
          description={t('filing.ink2_confirm_body')}
          confirmLabel={t('filing.ink2_confirm_yes')}
          onConfirm={() => markInk2(true)}
        />
      </div>
    )
  }

  // ── Klart ──────────────────────────────────────────────────────────

  const doneFiles: DoneFile[] = []
  if (signedVersion) {
    doneFiles.push({
      key: 'report',
      label: t('done.file_report', { year: yearLabel }),
      sub: t('done.file_report_sub'),
      href: versionPdf(signedVersion.id),
      external: true,
    })
  }
  if (meeting && minutesPdf) {
    doneFiles.push({
      key: 'minutes',
      label: t('done.file_minutes'),
      sub: formatDateLong(meeting.meeting_date),
      href: minutesPdf,
      external: true,
    })
  }
  if (ink2Done && ink2Row) {
    doneFiles.push({
      key: 'ink2',
      label: t('done.file_ink2'),
      sub: ink2Row.completed_at ? t('done.file_ink2_sub', { date: formatDateLong(ink2Row.completed_at) }) : t('filing.ink2_filed'),
      href: declarationHref,
    })
  }

  return (
    <div className="space-y-6">
      <FlowStepHead step="filing" lead={hub.complete ? t('filing.lead_done') : t('filing.lead')} />
      <FlowStepIssues issues={issues.filing.deviations} />
      <FlowStepQuestions step="filing" issues={questions} />

      {hub.complete ? (
        <DoneCard
          title={t('done.title', { year: yearLabel })}
          body={
            submission?.registered_at
              ? t('done.registered_on', { date: formatDateLong(submission.registered_at) })
              : t('done.registered')
          }
          files={doneFiles}
        />
      ) : null}

      <div className="space-y-3">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span className="shrink-0">{t('filing.progress', { done: hub.done, total: hub.total })}</span>
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-secondary" aria-hidden="true">
            <div
              className="h-full rounded-full bg-success transition-[width] duration-300 ease-emphasized"
              style={{ width: `${hub.total > 0 ? Math.round((hub.done / hub.total) * 100) : 0}%` }}
            />
          </div>
        </div>

        <div className="border-t-hairline">
          <HubRow
            id="ar-filing-agm"
            open={open === 'agm'}
            onToggle={() => toggle('agm')}
            glyph={agmDone ? 'done' : lockingVersion || agmRecorded ? 'now' : 'empty'}
            title={t('filing.agm_title')}
            sub={t('filing.due', { date: formatDateLong(agmDeadline) })}
            badge={agmBadge}
          >
            {agmBody}
            {minutes}
          </HubRow>
          <HubRow
            id="ar-filing-bolagsverket"
            open={open === 'bolagsverket'}
            onToggle={() => toggle('bolagsverket')}
            glyph={bvGlyph}
            title={t('filing.bv_title')}
            sub={t('filing.due', { date: formatDateLong(bolagsverketDeadline) })}
            badge={bvBadge}
          >
            {/* Its message only: what to do instead is the row's own body (the paper steps once
                signed), and for a granskningsutkast the line above every step. */}
            {frameworkNotDigital ? <AttnLine tone="info">{frameworkNotDigital.message}</AttnLine> : null}
            {bvBody}
          </HubRow>
          <HubRow
            id="ar-filing-ink2"
            open={open === 'ink2'}
            onToggle={() => toggle('ink2')}
            glyph={ink2Done ? 'done' : 'empty'}
            title={t('filing.ink2_title')}
            sub={ink2Row ? t('filing.due', { date: formatDateLong(ink2Row.due_date) }) : sendsReturn ? t('filing.ink2_sub_no_deadline_send') : t('filing.ink2_sub_no_deadline')}
            badge={ink2Badge}
          >
            {ink2Body}
          </HubRow>
          <HubRow
            id="ar-filing-book"
            open={open === 'book'}
            onToggle={() => toggle('book')}
            glyph={booked ? 'done' : agmDone && !booking?.status ? null : 'empty'}
            title={t('filing.book_title')}
            sub={bookInKapital ? t('filing.book_sub_kapital') : t('filing.book_sub_voucher')}
            badge={
              booked ? (
                <HubBadge tone="done">{t('filing.book_booked')}</HubBadge>
              ) : booking?.status === 'not_booked' ? (
                <HubBadge tone="open">{t('filing.book_not_booked')}</HubBadge>
              ) : null
            }
          >
            {booked ? (
              <FlowOkLine>{t('filing.book_done')}</FlowOkLine>
            ) : (
              <>
                {bookingFailed ? (
                  <AttnLine
                    tone="info"
                    action={{
                      label: tCommon('retry'),
                      onClick: () => {
                        setBookingRead(undefined)
                        setBookingKey((n) => n + 1)
                      },
                    }}
                  >
                    {t('filing.book_read_failed')}
                  </AttnLine>
                ) : null}
                <p className="max-w-[560px] text-[13px] leading-5 text-pretty text-foreground/80">
                  {bookInKapital ? t('filing.book_body_kapital') : t('filing.book_body_voucher')}
                  {booking?.status === 'not_booked'
                    ? ` ${t('filing.book_done_when', { from: booking.from_account, retained: booking.retained_account })}`
                    : null}
                </p>
                <Button asChild variant="outline" size="toolbar">
                  <Link href={bookInKapital ? KAPITAL_PATH : '/bookkeeping?new'}>
                    {bookInKapital ? t('filing.book_open_kapital') : t('filing.book_new_voucher')}
                  </Link>
                </Button>
              </>
            )}
          </HubRow>
        </div>
      </div>

      <FlowFooter step="filing" primary={<FlowContinueButton />} />
    </div>
  )
}
