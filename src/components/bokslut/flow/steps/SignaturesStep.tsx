'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useVersionSigningRequests } from '@/components/bokslut/ArsredovisningBankIdSigning'
import { annualReportStepAnchor } from '@/components/bokslut/StepSectionHeader'
import { ArrowRightIcon, LockClosedIcon, PaperAirplaneIcon, PlusIcon, TrashIcon } from '@/components/icons'
import { CopyLink } from '@/components/signing/CopyLink'
import { SigningRequestCard } from '@/components/signing/SigningRequestCard'
import {
  cancelSigningRequest,
  fetchCompanyMemberOptions,
  listSigningRequests,
  requestArsredovisningSigning,
  signingErrorBody,
  type CompanyMemberOption,
} from '@/components/signing/signing-client'
import { useSigningAvailability } from '@/components/signing/use-signing-availability'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import type { AnnualReportComplianceIssue, AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import { flowIssueKind, flowStepForIssue, inFlowTerms, isK3DraftOnly } from '@/lib/bokslut/arsredovisning/flow/issues'
import { contentApproved, flowStepSettled } from '@/lib/bokslut/arsredovisning/flow/state'
import { carryAssignments, rosterToLock } from '@/lib/bokslut/arsredovisning/flow/roster'
import { isApprovableStepKey } from '@/lib/bokslut/arsredovisning/flow/steps'
import type { SignatureRequest } from '@/lib/bokslut/arsredovisning/signature-service'
import {
  createdSignerForSlot,
  deriveArsredovisningSigningTrack,
  expiredBlockingRequests,
} from '@/lib/bokslut/arsredovisning/signing-track'
import { isAuditorRole } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import type { CreatedSigningRequest } from '@/lib/signing/requests'
import { SIGNING_DEFAULT_TTL_DAYS } from '@/lib/signing/types'
import { useAnnualReportFlow, type BoardSigningMethod } from '../flow-context'
import { onePageHref } from '../links'
import { PaperSigning, SigningMethodChoice } from '../paper-signing'
import { FlowFooter, FlowOkLine, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'
import { enqueueFlowSave } from '../save-queue'
import {
  AddSignerForm,
  assignmentErrors,
  NO_ASSIGNMENT,
  SignerAssignmentField,
  SignerRow,
  type SignerAssignment,
} from '../signers'

const JSON_HEADERS = { 'Content-Type': 'application/json' }

/** RowFailure key of the signer roster. */
const ROSTER_ROW = 'roster'

/** Answered by the roster on this step itself (adding people), not on the one page. */
const ANSWERED_HERE: ReadonlySet<string> = new Set(['AR-SIGNERS-MISSING'])

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    return (await response.json()) as Record<string, unknown>
  } catch {
    // Safe to ignore: a body that is not JSON reads as no answer, and the caller reports the failed request.
    return null
  }
}

/** Every signature slot of the year: the roster, and the slots bound to each locked version. */
async function readRoster(base: string): Promise<SignatureRequest[]> {
  const response = await fetch(`${base}/signatures`)
  const body = response.ok ? await readJson(response) : null
  const data = body?.data
  if (!Array.isArray(data)) throw new Error(`roster read failed (${response.status})`)
  return data as SignatureRequest[]
}

/** What stopped a refused lock (its signing-stage checks): the errors among the issues it answered with. */
function refusedIssues(body: Record<string, unknown> | null): AnnualReportComplianceIssue[] {
  const error = body?.error as { details?: { issues?: unknown } } | undefined
  const issues = error?.details?.issues
  return Array.isArray(issues) ? (issues as AnnualReportComplianceIssue[]).filter((issue) => issue.severity === 'error') : []
}

/**
 * Steg 8, Underskrifter: the board and the VD who sign, how they sign, and
 * one button that does what the one-page view does in three steps: it
 * confirms the roster on screen (the same compliance update as its
 * "Bekräfta"), locks the version (finalize, where the signing-stage checks
 * run) and, with BankID, starts the signing for every board member, each by
 * mail, by a link to pass on, or right here for the person at the screen.
 * When the person at the screen is the whole board, they sign at once.
 *
 * How the board signs is a free choice where BankID signing is open for the
 * company: BankID (recommended, the default) or paper, kept while the person
 * moves between the steps. Without BankID, paper is the way. One version is signed one way (ÅRL 2 kap. 7 §, signing-track.ts):
 * a version with a BankID request out or a BankID signature shows no paper
 * form, and a version with a slot recorded by hand is not sent for BankID.
 *
 * After sending with BankID: who has signed and who has not, with Påminn and
 * a new link (SigningRequestCard). On paper: the version to print, the day
 * each board member signed, the signed copy and a tick that everyone listed
 * signed the original, recorded as the one-page view records it
 * (SignatureEvidence.tsx). A change made after the lock reaches the document
 * through "Lås ny version", the one-page view's lock: the board then signs
 * the new version. Signatures made in another e-signature service and the
 * revisor's påteckning are recorded on the one-page view. No version numbers
 * or codes on screen: the version is what was sent.
 */
export function SignaturesStep() {
  const t = useTranslations('annualReportFlow')
  const tSign = useTranslations('annualReportSigning')
  const tStudio = useTranslations('annualReportStudio')
  const tSteps = useTranslations('annualReportSteps')
  const tBoard = useTranslations('bolaget_roles')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()
  const { formatDateLong } = useFormat()
  const {
    periodId,
    report,
    compliance,
    issues,
    states,
    lockingVersion,
    canWrite,
    lockedTitle,
    goTo,
    reload,
    readFailed,
    signingMethod,
    setSigningMethod,
  } = useAnnualReportFlow()
  const base = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning`
  const availability = useSigningAvailability()
  const bankId = availability.arsredovisning

  const [slots, setSlots] = React.useState<SignatureRequest[] | null>(null)
  const [slotsFailed, setSlotsFailed] = React.useState(false)
  const [rosterKey, setRosterKey] = React.useState(0)
  const [candidates, setCandidates] = React.useState(0)
  const [members, setMembers] = React.useState<CompanyMemberOption[]>([])
  const [assignments, setAssignments] = React.useState<Record<string, SignerAssignment>>({})
  const [addOpen, setAddOpen] = React.useState(false)
  const [busy, setBusy] = React.useState<'add' | 'board' | 'send' | 'remove' | 'relock' | null>(null)
  // A failed roster change says so under the roster (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // A paper save in PaperSigning: the method choice and "Lås ny version" wait for it as for the step's own changes.
  const [paperSaving, setPaperSaving] = React.useState(false)
  // The version "Lås ny version" was asked for: its confirm closes when another version is the one locked.
  const [relockFor, setRelockFor] = React.useState<string | null>(null)
  const [tried, setTried] = React.useState(false)
  const [refusal, setRefusal] = React.useState<AnnualReportComplianceIssue[]>([])
  const [sendError, setSendError] = React.useState<unknown>(null)
  const [created, setCreated] = React.useState<{ result: CreatedSigningRequest; mineSignerId: string | null } | null>(null)
  const [signingReload, setSigningReload] = React.useState(0)
  const { requests, failed: requestsFailed } = useVersionSigningRequests(lockingVersion?.id ?? null, signingReload)
  // How the board signs where BankID is open: the pick (kept across the steps), BankID until one is made.
  const chosen: BoardSigningMethod = signingMethod ?? 'bankid'
  const lead = availability.known && !bankId ? t('signatures.lead_paper') : t('signatures.lead')
  // Read once: a step left open past midnight keeps the day it opened on, as PaperSigning does.
  const [today] = React.useState(() => todayIsoStockholm())

  // The slots on screen. A roster read carries each person's choice (who signs, by mail or here)
  // from them: a lock that copies the roster gives every slot a new id.
  const shownSlots = React.useRef<readonly SignatureRequest[]>([])
  const showRoster = React.useCallback((roster: SignatureRequest[]) => {
    const before = shownSlots.current
    shownSlots.current = roster
    setSlots(roster)
    setAssignments((current) => carryAssignments(before, roster, current))
  }, [])

  React.useEffect(() => {
    let cancelled = false
    readRoster(base).then(
      (roster) => {
        if (cancelled) return
        showRoster(roster)
        setSlotsFailed(false)
      },
      () => {
        if (!cancelled) setSlotsFailed(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [base, rosterKey, showRoster])

  // The roster read a paper save waits for: applied before the form opens again, so a slot whose
  // mark reached the server (even if its answer was lost) is never offered again. A failed read sets
  // slotsFailed, which holds the paper form and the method choice until a retry succeeds.
  const rereadRoster = React.useCallback(async () => {
    try {
      showRoster(await readRoster(base))
      setSlotsFailed(false)
    } catch {
      setSlotsFailed(true)
    }
  }, [base, showRoster])

  // The board members and VD in Bolaget's register who are not on the roster yet (none outside Bolaget).
  const locked = lockingVersion !== null
  React.useEffect(() => {
    if (locked) return
    let cancelled = false
    fetch(`${base}/signatures/from-roles`)
      .then((response) => (response.ok ? readJson(response) : null))
      .then((body) => {
        const data = body?.data as { candidates?: unknown[] } | undefined
        if (!cancelled) setCandidates(Array.isArray(data?.candidates) ? data.candidates.length : 0)
      })
      .catch(() => undefined) // a convenience: without it the roster is added by hand
    return () => {
      cancelled = true
    }
  }, [base, rosterKey, locked])

  React.useEffect(() => {
    let cancelled = false
    fetchCompanyMemberOptions().then(
      (list) => {
        if (!cancelled) setMembers(list)
      },
      () => undefined, // without the members every link goes by mail or is passed on by hand
    )
    return () => {
      cancelled = true
    }
  }, [])

  const me = members.find((member) => member.is_current_user) ?? null
  const assignmentOf = (slotId: string) => assignments[slotId] ?? NO_ASSIGNMENT
  const isMine = (slotId: string) => me !== null && assignmentOf(slotId).userId === me.user_id
  const oneSitting = (pending: readonly SignatureRequest[]) =>
    me !== null && pending.length > 0 && pending.every((slot) => isMine(slot.id))
  const assign = (slotId: string, next: SignerAssignment) => setAssignments((current) => ({ ...current, [slotId]: next }))

  const refreshSigning = () => {
    setRosterKey((n) => n + 1)
    setSigningReload((n) => n + 1)
  }

  /**
   * After a roster change, the roster and the report are read again before
   * the buttons open: Skicka sends the roster on screen, and reads from the
   * report its confirmation, which the change withdrew.
   */
  const readAfterRosterChange = async () => {
    setRosterKey((n) => n + 1) // Bolaget's candidates are counted again too
    const [fresh] = await Promise.all([
      readRoster(base).catch(() => null), // Safe to ignore: the step's own roster read runs as well
      reload(),
    ])
    if (fresh) showRoster(fresh)
  }

  const addSigner = async ({ role, name }: { role: string; name: string }): Promise<boolean> => {
    if (busy !== null) return false // the form stays open with the name; another change is on its way
    clearRowFailure()
    setBusy('add')
    try {
      const response = await fetch(`${base}/signatures`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ role, signer_name: name }),
      })
      if (!response.ok) {
        const body = await readJson(response)
        failRow(ROSTER_ROW, `${t('signatures.add_failed')}: ${getErrorMessage(body, { locale })}`)
        return false
      }
      await readAfterRosterChange()
      return true
    } finally {
      setBusy(null)
    }
  }

  const addFromBoard = async () => {
    clearRowFailure()
    setBusy('board')
    try {
      const response = await fetch(`${base}/signatures/from-roles`, { method: 'POST' })
      const body = await readJson(response)
      if (!response.ok) {
        failRow(ROSTER_ROW, `${tBoard('roster_failed')}: ${getErrorMessage(body, { locale })}`)
        return
      }
      const data = body?.data as { added?: unknown[] } | undefined
      toast({ title: tBoard('roster_added', { count: Array.isArray(data?.added) ? data.added.length : 0 }) })
      await readAfterRosterChange()
    } finally {
      setBusy(null)
    }
  }

  const removeSigner = async (slotId: string) => {
    clearRowFailure()
    setBusy('remove')
    try {
      const response = await fetch(`${base}/signatures/${slotId}`, { method: 'DELETE' })
      if (!response.ok) {
        const body = await readJson(response)
        failRow(ROSTER_ROW, `${tStudio('signer_remove_error')}: ${getErrorMessage(body, { locale })}`)
        return
      }
      await readAfterRosterChange()
    } finally {
      setBusy(null)
    }
  }

  /**
   * Start the BankID signing of a locked version for its pending board
   * slots, as the one-page view's BankID panel does: an expired request that
   * still blocks is cancelled first. True when the person at the screen is
   * the whole board and was taken to sign. `shown` is the roster the choices
   * were made on: a lock that copied it gave the slots new ids, and each
   * person keeps the choice made for them.
   */
  const requestSigning = async (versionId: string, shown: readonly SignatureRequest[] = []): Promise<boolean> => {
    const roster = await readRoster(base)
    showRoster(roster)
    const pending = roster.filter(
      (slot) => slot.annual_report_version_id === versionId && slot.status === 'pending' && !isAuditorRole(slot.role),
    )
    if (pending.length === 0) return false
    // showRoster carries the choices on screen too; the request is built from them now.
    const chosen = carryAssignments(shown, pending, assignments)
    const choiceOf = (slotId: string) => chosen[slotId] ?? NO_ASSIGNMENT
    const minePick = (slotId: string) => me !== null && choiceOf(slotId).userId === me.user_id
    const existing = await listSigningRequests({ annualReportVersionId: versionId }).catch(() => [])
    for (const expired of expiredBlockingRequests(existing)) {
      await cancelSigningRequest(expired.signing_request_id).catch(() => undefined) // still open: the request below then says why
    }
    const together = me !== null && pending.every((slot) => minePick(slot.id))
    const result = await requestArsredovisningSigning(periodId, versionId, {
      signers: pending.map((slot) => {
        const assignment = choiceOf(slot.id)
        const mine = minePick(slot.id)
        return {
          signatureId: slot.id,
          email: mine ? null : assignment.email.trim() || null,
          userId: assignment.userId,
          personalNumber: null,
        }
      }),
      message: null,
      expiresInDays: SIGNING_DEFAULT_TTL_DAYS,
      sendEmail: !together,
    })
    const mySlot = pending.find((slot) => minePick(slot.id))
    const mine = mySlot ? createdSignerForSlot(pending, result.signers, mySlot.id) : null
    if (together && mine) {
      router.push(`/signering/${mine.signer_id}`)
      return true
    }
    setCreated({ result, mineSignerId: mine?.signer_id ?? null })
    toast({ title: tSign('created_title') })
    return false
  }

  // ── Before sending: the roster, then one button ───────────────────

  // The unbound slots, or after a year reopened the version's roster a lock copies (roster.ts).
  const roster = rosterToLock(slots ?? [])
  const rosterBoard = roster.filter((slot) => !isAuditorRole(slot.role))
  // On paper the lock sends nothing.
  const sendsBankId = bankId && chosen === 'bankid'
  const rosterErrors = assignmentErrors(
    rosterBoard.map((slot) => slot.id),
    assignments,
  )
  const formValid = !sendsBankId || Object.values(rosterErrors).every((invalid) => !invalid)
  const unsettledSteps = states.filter((state) => isApprovableStepKey(state.key) && !flowStepSettled(state))
  // A granskningsutkast is never locked (AR-K3-DRAFT-ONLY, completeness.ts): Skicka waits and
  // says so, instead of recording the roster confirmation for a lock that is refused.
  const k3DraftOnly = isK3DraftOnly(compliance.validation.issues)
  // A year still running is not locked: its bokslut is not booked yet, so the board would sign
  // figures that still change. Skicka waits for the day after the last day, and says so.
  const yearEnded = hasEnded(report.fiscal_period.period_end, today)
  const yearOpenLine = (
    <div className="text-xs leading-[18px] text-muted-foreground">
      {t('signatures.year_not_ended', { date: formatDateLong(report.fiscal_period.period_end) })}
    </div>
  )
  const readyToSend = contentApproved(states) && rosterBoard.length > 0 && !k3DraftOnly && yearEnded

  /**
   * Lock a version of what is stored now: the finalize the one-page view's
   * "Lås version" sends, where the signing-stage checks run. Saves from the
   * other steps still on their way land first, so the lock holds them. A
   * refused lock lists what stopped it.
   */
  const lockVersion = async (): Promise<AnnualReportVersionSummary> => {
    await Promise.all([
      enqueueFlowSave(periodId, 'narrative', async () => undefined),
      enqueueFlowSave(periodId, 'compliance', async () => undefined),
    ])
    const response = await fetch(`${base}/versions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ action: 'finalize' }),
    })
    const body = await readJson(response)
    if (!response.ok) {
      setRefusal(refusedIssues(body))
      throw body ?? new Error(String(response.status))
    }
    return body?.data as AnnualReportVersionSummary
  }

  const send = async () => {
    setTried(true)
    if (!canWrite || !readyToSend || !formValid || busy || readFailed) return
    setBusy('send')
    setRefusal([])
    setSendError(null)
    setCreated(null)
    let navigated = false
    const shown = roster
    try {
      // The roster on screen is the one confirmed: the one-page view's "Bekräfta", recorded by this click.
      if (!compliance.profile.signer_roster_confirmed_at) {
        const response = await fetch(`${base}/compliance`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ signer_roster_confirmed: true }),
        })
        if (!response.ok) throw (await readJson(response)) ?? new Error(String(response.status))
      }
      const version = await lockVersion()
      if (sendsBankId) navigated = await requestSigning(version.id, shown)
      else toast({ title: tStudio('version_locked') })
    } catch (error) {
      setSendError(signingErrorBody(error) ?? error)
    } finally {
      // Skicka opens again only once the step shows the locked version (a page left to sign reads nothing).
      if (!navigated) {
        refreshSigning()
        await reload()
      }
      setBusy(null)
    }
  }

  const resend = async (versionId: string) => {
    if (!canWrite || busy || readFailed) return
    setBusy('send')
    setSendError(null)
    setCreated(null)
    let navigated = false
    try {
      navigated = await requestSigning(versionId)
    } catch (error) {
      setSendError(signingErrorBody(error) ?? error)
    } finally {
      setBusy(null)
    }
    if (!navigated) refreshSigning()
  }

  /**
   * Issues that stop a lock, each with the step that answers it; one this
   * step holds itself links nowhere, the step is already here. A deviation
   * says what to do about it, as the step showing it does (FlowStepIssues),
   * in the steps' terms (inFlowTerms). A question or an approval is settled
   * on its step, with that step's own controls: its text names the one-page
   * view's, so it is not repeated here.
   */
  const issueLines = (list: readonly AnnualReportComplianceIssue[]) =>
    list.map(inFlowTerms).map((issue, i) => {
      const step = flowStepForIssue(issue)
      const remediation = flowIssueKind(issue, report) === 'deviation' ? issue.remediation : undefined
      return (
        <AttnLine
          key={`${issue.code}-${i}`}
          action={step === 'signatures' ? undefined : { label: t(`steps.${step}`), onClick: () => goTo(step) }}
        >
          {remediation ? `${issue.message} ${remediation}` : issue.message}
        </AttnLine>
      )
    })
  const refusalList =
    refusal.length > 0 ? (
      <div className="space-y-2">
        <div className="text-xs font-medium text-strong">{t('signatures.refused')}</div>
        {issueLines(refusal)}
      </div>
    ) : null

  const onePageSignatures = `${onePageHref(periodId)}#${annualReportStepAnchor('signatures')}`
  const questions = issues.signatures.questions.filter((issue) => !ANSWERED_HERE.has(issue.code))
  const failureLine =
    sendError != null && refusal.length === 0 ? (
      <AttnLine>{getErrorMessage(sendError, { locale, fallback: t('signatures.send_failed') })}</AttnLine>
    ) : null
  // The newest read of the report failed: the step may show an older state than the stored one
  // (a version locked a moment ago), so sending and locking wait for a read.
  const readLine =
    readFailed && canWrite ? (
      <AttnLine action={{ label: tCommon('retry'), onClick: () => void reload() }}>{t('load_error')}</AttnLine>
    ) : null

  const footer = (allSigned: boolean) => (
    <FlowFooter
      step="signatures"
      primary={
        <Button variant={allSigned ? 'default' : 'outline'} size="toolbar" onClick={() => goTo('filing')}>
          {t('signatures.continue')}
          <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
        </Button>
      }
    />
  )

  const methodSection = (
    <FlowSection title={t('signatures.method_title')}>
      <SigningMethodChoice
        value={chosen}
        onChange={setSigningMethod}
        disabled={!canWrite || busy !== null || paperSaving || slotsFailed}
        title={!canWrite ? lockedTitle : undefined}
      />
    </FlowSection>
  )

  if (!lockingVersion) {
    const together = sendsBankId && oneSitting(rosterBoard)
    const locksOnly = availability.known && !sendsBankId
    const sendBody = locksOnly
      ? t('signatures.send_body_paper')
      : together
        ? t('signatures.send_body_one_sitting')
        : t('signatures.send_body')
    return (
      <div className="space-y-6">
        <FlowStepHead step="signatures" lead={lead} />
        <FlowStepIssues issues={issues.signatures.deviations} />
        <FlowStepQuestions step="signatures" issues={questions} />
        {readLine}

        {bankId ? methodSection : null}

        <FlowSection
          title={t('signatures.roster_title')}
          right={
            candidates > 0 && canWrite ? (
              <Button variant="outline" size="toolbar" onClick={() => void addFromBoard()} loading={busy === 'board'} disabled={busy !== null}>
                {tBoard('roster_from_board', { count: candidates })}
              </Button>
            ) : null
          }
        >
          {sendsBankId ? <p className="text-xs leading-[18px] text-muted-foreground">{tSign('board_name_rule')}</p> : null}
          {slotsFailed ? (
            <AttnLine action={{ label: tCommon('retry'), onClick: () => setRosterKey((n) => n + 1) }}>
              {tSteps('board_load_failed')}
            </AttnLine>
          ) : slots === null ? (
            <LateReveal className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </LateReveal>
          ) : roster.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t('signatures.roster_empty')}</p>
          ) : (
            <ul className="list-none p-0">
              {roster.map((slot) => {
                const auditor = isAuditorRole(slot.role)
                return (
                  <SignerRow key={slot.id} name={slot.signer_name} role={slot.role}>
                    {auditor ? (
                      <span className="text-xs text-muted-foreground">{t('signatures.auditor_by_hand')}</span>
                    ) : sendsBankId ? (
                      <SignerAssignmentField
                        slot={slot}
                        assignment={assignmentOf(slot.id)}
                        me={me}
                        members={members}
                        invalid={tried && rosterErrors[slot.id] === true}
                        disabled={!canWrite || busy === 'send'}
                        title={lockedTitle}
                        onChange={(next) => assign(slot.id, next)}
                      />
                    ) : null}
                    {/* Before a lock every slot of the roster can go: an unbound one is deleted, and
                        for one a reopened year's version has bound, the roster starts from that
                        version's and the person leaves the copy (the route decides; the version keeps its slot). */}
                    {canWrite && (slot.annual_report_version_id !== null || slot.status === 'pending') ? (
                      <Button
                        variant="ghost"
                        size="icon-toolbar"
                        aria-label={tStudio('remove_signer')}
                        title={tStudio('remove_signer')}
                        disabled={busy !== null}
                        onClick={() => void removeSigner(slot.id)}
                      >
                        <TrashIcon className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </SignerRow>
                )
              })}
            </ul>
          )}
          {canWrite ? (
            addOpen ? (
              <AddSignerForm busy={busy === 'add'} onAdd={addSigner} onCancel={() => setAddOpen(false)} />
            ) : (
              <button type="button" className={`${QUIET_LINK_CLASS} inline-flex items-center gap-1`} onClick={() => setAddOpen(true)}>
                <PlusIcon className="h-3 w-3" aria-hidden="true" />
                {t('signatures.add_person')}
              </button>
            )
          ) : null}
          <RowFailure>{failureFor(ROSTER_ROW)}</RowFailure>
        </FlowSection>

        <div className="space-y-3 rounded-lg bg-control p-4 shadow-raised sm:p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-strong">
                {locksOnly ? t('signatures.lock_only') : t('signatures.send_title')}
              </div>
              <div className="mt-0.5 text-xs leading-[18px] text-pretty text-muted-foreground">{sendBody}</div>
            </div>
            <Button
              size="toolbar"
              className="shrink-0"
              onClick={() => void send()}
              loading={busy === 'send'}
              disabled={!canWrite || !availability.known || !readyToSend || busy !== null || readFailed || (tried && !formValid)}
              title={!canWrite ? lockedTitle : undefined}
            >
              {busy !== 'send' ? (
                locksOnly ? (
                  <LockClosedIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <PaperAirplaneIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )
              ) : null}
              {locksOnly ? t('signatures.lock_only') : together ? tSign('sign_now') : t('signatures.send')}
            </Button>
          </div>
          {canWrite && !yearEnded ? (
            yearOpenLine
          ) : canWrite && k3DraftOnly ? (
            <div className="text-xs leading-[18px] text-muted-foreground">{t('signatures.k3_draft_only')}</div>
          ) : canWrite && unsettledSteps.length > 0 ? (
            <div className="text-xs leading-[18px] text-muted-foreground">
              {t('signatures.wait_steps')}{' '}
              {unsettledSteps.map((state, i) => (
                <React.Fragment key={state.key}>
                  {i > 0 ? ', ' : null}
                  <button type="button" className="font-medium text-foreground hover:underline" onClick={() => goTo(state.key)}>
                    {t(`steps.${state.key}`)}
                  </button>
                </React.Fragment>
              ))}
            </div>
          ) : canWrite && slots !== null && rosterBoard.length === 0 ? (
            <div className="text-xs leading-[18px] text-muted-foreground">{t('signatures.wait_roster')}</div>
          ) : null}
          {tried && !formValid ? <AttnLine>{t('signatures.form_invalid')}</AttnLine> : null}
          {refusalList}
          {failureLine}
        </div>

        {footer(false)}
      </div>
    )
  }

  // ── After sending: who has signed, and what comes next ────────────

  const versionSlots = (slots ?? []).filter((slot) => slot.annual_report_version_id === lockingVersion.id)
  const board = versionSlots.filter((slot) => !isAuditorRole(slot.role))
  const pendingBoard = board.filter((slot) => slot.status === 'pending')
  const signedCount = board.filter((slot) => slot.status === 'signed').length
  const allSigned = lockingVersion.status !== 'ready_for_signature'
  const auditorPending = versionSlots.some((slot) => isAuditorRole(slot.role) && slot.status === 'pending')
  const track = deriveArsredovisningSigningTrack(versionSlots, requests ?? [])
  const openRequest = track.kind === 'bankid' ? track.open : null
  const list = requests ?? []
  const shown = list.filter((request) => request.state === 'open' || request.state === 'completed')
  const visible = shown.length > 0 ? shown : list.slice(0, 1)
  const mySigner =
    openRequest && me
      ? (openRequest.signers.find((signer) => signer.user_id === me.user_id && signer.status === 'pending') ?? null)
      : null
  const nameMismatch = visible.some((request) => request.signers.some((signer) => signer.last_error_code === 'SIGNING_NAME_MISMATCH'))
  // How the board signs this version. A version on a track keeps it: BankID,
  // or by hand (paper here; another e-signature service on the one-page
  // view). On neither track: the pick where BankID is open, else paper.
  // Undecided while the requests load: an open one puts the version on BankID.
  const otherService = board.some((slot) => slot.status === 'signed' && slot.signing_method === 'advanced_e_signature')
  const way: BoardSigningMethod | 'elsewhere' | null =
    track.kind === 'bankid'
      ? 'bankid'
      : track.kind === 'manual'
        ? otherService
          ? 'elsewhere'
          : 'paper'
        : !availability.known || requests === null
          ? null
          : bankId
            ? chosen
            : 'paper'
  const choosable = bankId && track.kind === 'none' && requests !== null && !allSigned
  const canResend =
    bankId &&
    way === 'bankid' &&
    !allSigned &&
    requests !== null &&
    openRequest === null &&
    track.kind !== 'manual' &&
    slots !== null &&
    pendingBoard.length > 0
  const resendErrors = assignmentErrors(
    pendingBoard.map((slot) => slot.id),
    assignments,
  )
  const resendValid = Object.values(resendErrors).every((invalid) => !invalid)
  const byHand = way === 'paper' || way === 'elsewhere'
  const sentOn = lockingVersion.finalized_at ?? lockingVersion.created_at
  const total = board.length
  const fraction = total > 0 ? Math.min(1, (allSigned ? total : signedCount) / total) : allSigned ? 1 : 0

  // A change made after the lock reaches the document only in a new locked
  // version: offered, as on the one-page view, until the version is filed,
  // and held back by the same blocking errors as its "Lås version".
  const relockable = lockingVersion.status === 'ready_for_signature' || lockingVersion.status === 'signed'
  const blocking = compliance.validation.issues.filter((issue) => issue.severity === 'error')
  // The roster changed after the lock (someone added or removed, on the one-page view or by an
  // agent): the unbound slots are the whole roster the next lock binds. This step shows the locked
  // version's signing, not that list, and its lock does not confirm it. So the new version is
  // locked where the person sees and confirms the list: on the one-page view.
  const rosterChangedAfterLock = (slots ?? []).some((slot) => slot.annual_report_version_id === null && slot.status === 'pending')
  const relockHeld =
    !canWrite || busy !== null || paperSaving || slotsFailed || blocking.length > 0 || rosterChangedAfterLock || readFailed || !yearEnded
  /** Runs in its ConfirmDialog: a failure is returned and said in the dialog's footer. */
  const relock = async (): Promise<string | null> => {
    if (!relockable || relockHeld) return null
    setBusy('relock')
    setRefusal([])
    setSendError(null)
    setCreated(null)
    // The roster is untouched here: with no unbound slot the lock copies this version's roster.
    let relocked = false
    let failure: string | null = null
    try {
      const version = await lockVersion()
      relocked = true
      // Content that a version was locked with before gives that version back: nothing new goes out.
      const isNew = version.id !== lockingVersion.id && version.status === 'ready_for_signature'
      toast({ title: isNew ? tStudio('version_locked') : t('signatures.relock_same') })
      // The new version and its roster are read together; the copied slots
      // take each person's choice from the slots on screen (showRoster).
      const [fresh] = await Promise.all([
        readRoster(base).catch(() => null), // Safe to ignore: the step's own roster read runs again below
        reload(),
      ])
      if (fresh) showRoster(fresh)
      else setRosterKey((n) => n + 1)
    } catch (error) {
      failure = `${tStudio('lock_error')}: ${getErrorMessage(error, { locale })}`
    } finally {
      // A refused lock leaves the year as it was; an answer lost on the way may not have.
      if (!relocked) await reload()
      refreshSigning()
      setBusy(null)
    }
    return failure
  }

  return (
    <div className="space-y-6">
      <FlowStepHead step="signatures" lead={lead} />
      <FlowStepIssues issues={issues.signatures.deviations} />
      <FlowStepQuestions step="signatures" issues={questions} />
      {readLine}

      {choosable ? methodSection : null}

      <FlowSection title={t('signatures.roster_title')}>
        {allSigned ? (
          <FlowOkLine>{t('signatures.all_signed')}</FlowOkLine>
        ) : (
          <div className="space-y-2">
            <div className="text-[13px] text-foreground">
              {t(byHand ? 'signatures.progress_paper' : 'signatures.progress', {
                signed: signedCount,
                total,
                date: formatDateLong(sentOn),
              })}
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-secondary" aria-hidden="true">
              <div
                className="h-full rounded-full bg-success transition-[width] duration-300 ease-emphasized"
                style={{ width: `${Math.round(fraction * 100)}%` }}
              />
            </div>
          </div>
        )}

        {mySigner && canWrite ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-control px-4 py-3 shadow-raised">
            <span className="text-[13px] font-medium text-strong">{tSign('your_turn')}</span>
            <Button asChild size="toolbar">
              <Link href={`/signering/${mySigner.signer_id}`}>{tSign('sign_now')}</Link>
            </Button>
          </div>
        ) : null}

        {created ? (
          <div className="space-y-3">
            <ul className="list-none space-y-3 p-0 text-[13px]">
              {created.result.signers.map((signer) => (
                <li key={signer.signer_id} className="space-y-2">
                  <div data-ph-mask="">
                    <span>{signer.name}</span>
                    <span className="text-muted-foreground">
                      {` ${
                        signer.signer_id === created.mineSignerId
                          ? tSign('created_mine')
                          : signer.email_sent
                            ? tSign('created_mailed', { email: signer.email ?? '' })
                            : signer.email
                              ? tSign('created_mail_failed')
                              : tSign('created_link')
                      }`}
                    </span>
                  </div>
                  {signer.url && signer.signer_id !== created.mineSignerId ? (
                    <CopyLink url={signer.url} label={tSign('link_label', { name: signer.name })} />
                  ) : null}
                </li>
              ))}
            </ul>
            {created.result.signers.some((signer) => signer.url && signer.signer_id !== created.mineSignerId) ? (
              <p className="text-xs text-muted-foreground">{tSign('created_link_hint')}</p>
            ) : null}
          </div>
        ) : null}

        {nameMismatch && !byHand ? (
          <AttnLine action={{ label: t('signatures.open_one_page'), href: onePageSignatures }}>
            {tSign('name_mismatch_attn')}
          </AttnLine>
        ) : null}

        {slotsFailed ? (
          <AttnLine action={{ label: tCommon('retry'), onClick: () => setRosterKey((n) => n + 1) }}>
            {tSteps('board_load_failed')}
          </AttnLine>
        ) : null}
        {requestsFailed ? (
          <AttnLine action={{ label: tCommon('retry'), onClick: () => setSigningReload((n) => n + 1) }}>
            {tSign('requests_load_failed')}
          </AttnLine>
        ) : null}
        {way === 'paper' && !allSigned ? (
          <PaperSigning
            versionId={lockingVersion.id}
            board={board}
            expired={expiredBlockingRequests(list)}
            pdfHref={`${base}/pdf?version=${encodeURIComponent(lockingVersion.id)}`}
            onRecorded={async () => {
              setSigningReload((n) => n + 1)
              await Promise.all([rereadRoster(), reload()])
            }}
            onSavingChange={setPaperSaving}
            rosterStale={slotsFailed}
            stepBusy={busy !== null}
          />
        ) : visible.length > 0 && !byHand ? (
          <div className="space-y-6">
            {visible.map((request) => (
              <SigningRequestCard
                key={request.signing_request_id}
                request={request}
                available={bankId}
                onChanged={refreshSigning}
                showHeading={false}
              />
            ))}
          </div>
        ) : board.length > 0 ? (
          <ul className="list-none p-0">
            {board.map((slot) => (
              <SignerRow key={slot.id} name={slot.signer_name} role={slot.role}>
                {slot.status === 'signed' ? (
                  <span className="text-xs font-medium text-success">
                    {slot.signed_at ? t('signatures.signed_on', { date: formatDateLong(slot.signed_at) }) : t('signatures.signed')}
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">{t('signatures.waiting')}</span>
                )}
              </SignerRow>
            ))}
          </ul>
        ) : null}

        {way === 'elsewhere' && !allSigned ? (
          <AttnLine tone="info" action={{ label: t('signatures.record_by_hand'), href: onePageSignatures }}>
            {t('signatures.by_hand')}
          </AttnLine>
        ) : null}

        {canResend ? (
          <div className="space-y-3 rounded-lg bg-control p-4 shadow-raised sm:p-5">
            <div>
              <div className="text-[13px] font-medium text-strong">{t('signatures.resend_title')}</div>
              <div className="mt-0.5 text-xs leading-[18px] text-muted-foreground">{t('signatures.resend_body')}</div>
            </div>
            <ul className="list-none p-0">
              {pendingBoard.map((slot) => (
                <SignerRow key={slot.id} name={slot.signer_name} role={slot.role}>
                  <SignerAssignmentField
                    slot={slot}
                    assignment={assignmentOf(slot.id)}
                    me={me}
                    members={members}
                    invalid={tried && resendErrors[slot.id] === true}
                    disabled={!canWrite || busy === 'send'}
                    title={lockedTitle}
                    onChange={(next) => assign(slot.id, next)}
                  />
                </SignerRow>
              ))}
            </ul>
            {tried && !resendValid ? <AttnLine>{t('signatures.form_invalid')}</AttnLine> : null}
            {failureLine}
            <div className="flex justify-end">
              <Button
                size="toolbar"
                onClick={() => {
                  setTried(true)
                  if (resendValid) void resend(lockingVersion.id)
                }}
                loading={busy === 'send'}
                disabled={!canWrite || busy !== null || paperSaving || readFailed}
                title={!canWrite ? lockedTitle : undefined}
              >
                {busy !== 'send' ? <PaperAirplaneIcon className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                {oneSitting(pendingBoard) ? tSign('sign_now') : t('signatures.send')}
              </Button>
            </div>
          </div>
        ) : (
          failureLine
        )}

        {auditorPending ? (
          <div className="text-xs leading-[18px] text-muted-foreground">
            {t('signatures.auditor_pending')}{' '}
            <Link href={onePageSignatures} className="font-medium text-foreground hover:underline">
              {t('signatures.record_by_hand')}
            </Link>
          </div>
        ) : null}
      </FlowSection>

      {relockable ? (
        <FlowSection title={t('signatures.relock_title')}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 text-xs leading-[18px] text-pretty text-muted-foreground">
              {t('signatures.relock_body')}
            </p>
            <Button
              variant="outline"
              size="toolbar"
              className="shrink-0"
              onClick={() => setRelockFor(lockingVersion.id)}
              loading={busy === 'relock'}
              disabled={relockHeld}
              title={!canWrite ? lockedTitle : undefined}
            >
              {busy !== 'relock' ? <LockClosedIcon className="h-3.5 w-3.5" aria-hidden="true" /> : null}
              {t('signatures.relock')}
            </Button>
          </div>
          {canWrite && !yearEnded ? (
            yearOpenLine
          ) : canWrite && rosterChangedAfterLock ? (
            <AttnLine action={{ label: t('signatures.open_one_page'), href: onePageSignatures }}>
              {t('signatures.relock_roster_changed')}
            </AttnLine>
          ) : canWrite && blocking.length > 0 ? (
            <div className="space-y-2">
              <div className="text-xs font-medium text-strong">{t('signatures.relock_blocked')}</div>
              {issueLines(blocking)}
            </div>
          ) : null}
          {refusalList}
        </FlowSection>
      ) : null}

      <ConfirmDialog
        open={relockable && relockFor === lockingVersion.id}
        onOpenChange={(open) => setRelockFor(open ? lockingVersion.id : null)}
        title={t('signatures.relock_confirm_title')}
        description={t('signatures.relock_confirm_body')}
        confirmLabel={t('signatures.relock')}
        onConfirm={relock}
      />

      {footer(allSigned)}
    </div>
  )
}
