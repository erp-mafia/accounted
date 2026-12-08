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
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import type { AnnualReportComplianceIssue, AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import { flowStepForIssue } from '@/lib/bokslut/arsredovisning/flow/issues'
import { contentApproved, flowStepSettled } from '@/lib/bokslut/arsredovisning/flow/state'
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
import type { CreatedSigningRequest } from '@/lib/signing/requests'
import { SIGNING_DEFAULT_TTL_DAYS } from '@/lib/signing/types'
import { useAnnualReportFlow } from '../flow-context'
import { onePageHref } from '../links'
import { FlowFooter, FlowOkLine, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'
import {
  AddSignerForm,
  assignmentErrors,
  NO_ASSIGNMENT,
  SignerAssignmentField,
  SignerRow,
  type SignerAssignment,
} from '../signers'

const JSON_HEADERS = { 'Content-Type': 'application/json' }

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
 * Steg 8, Underskrifter: the board and the VD who sign, and one button,
 * "Skicka för underskrift", that does what the one-page view does in three
 * steps: it confirms the roster on screen (the same compliance update as its
 * "Bekräfta"), locks the version (finalize, where the signing-stage checks
 * run) and starts the BankID signing for every board member, each by mail,
 * by a link to pass on, or right here for the person at the screen. When the
 * person at the screen is the whole board, they sign at once.
 *
 * After sending: who has signed and who has not, with Påminn and a new link
 * (SigningRequestCard), and what comes next. Paper signing, signatures made
 * another way and the revisor's påteckning are recorded on the one-page view.
 * No version numbers or codes on screen: the version is what was sent.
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
  const { periodId, compliance, issues, states, lockingVersion, canWrite, lockedTitle, goTo, reload } = useAnnualReportFlow()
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
  const [busy, setBusy] = React.useState<'add' | 'board' | 'send' | 'remove' | null>(null)
  const [tried, setTried] = React.useState(false)
  const [refusal, setRefusal] = React.useState<AnnualReportComplianceIssue[]>([])
  const [sendError, setSendError] = React.useState<unknown>(null)
  const [created, setCreated] = React.useState<{ result: CreatedSigningRequest; mineSignerId: string | null } | null>(null)
  const [signingReload, setSigningReload] = React.useState(0)
  const requests = useVersionSigningRequests(lockingVersion?.id ?? null, signingReload)

  React.useEffect(() => {
    let cancelled = false
    readRoster(base).then(
      (roster) => {
        if (cancelled) return
        setSlots(roster)
        setSlotsFailed(false)
      },
      () => {
        if (!cancelled) setSlotsFailed(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [base, rosterKey])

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

  const addSigner = async ({ role, name }: { role: string; name: string }): Promise<boolean> => {
    setBusy('add')
    try {
      const response = await fetch(`${base}/signatures`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ role, signer_name: name }),
      })
      if (!response.ok) {
        const body = await readJson(response)
        toast({ title: t('signatures.add_failed'), description: getErrorMessage(body, { locale }), variant: 'destructive' })
        return false
      }
      setRosterKey((n) => n + 1)
      void reload()
      return true
    } finally {
      setBusy(null)
    }
  }

  const addFromBoard = async () => {
    setBusy('board')
    try {
      const response = await fetch(`${base}/signatures/from-roles`, { method: 'POST' })
      const body = await readJson(response)
      if (!response.ok) {
        toast({ title: tBoard('roster_failed'), description: getErrorMessage(body, { locale }), variant: 'destructive' })
        return
      }
      const data = body?.data as { added?: unknown[] } | undefined
      toast({ title: tBoard('roster_added', { count: Array.isArray(data?.added) ? data.added.length : 0 }) })
      setRosterKey((n) => n + 1)
      void reload()
    } finally {
      setBusy(null)
    }
  }

  const removeSigner = async (slotId: string) => {
    setBusy('remove')
    try {
      const response = await fetch(`${base}/signatures/${slotId}`, { method: 'DELETE' })
      if (!response.ok) {
        const body = await readJson(response)
        toast({ title: tStudio('signer_remove_error'), description: getErrorMessage(body, { locale }), variant: 'destructive' })
        return
      }
      setRosterKey((n) => n + 1)
      void reload()
    } finally {
      setBusy(null)
    }
  }

  /**
   * Start the BankID signing of a locked version for its pending board
   * slots, as the one-page view's BankID panel does: an expired request that
   * still blocks is cancelled first. True when the person at the screen is
   * the whole board and was taken to sign.
   */
  const requestSigning = async (versionId: string): Promise<boolean> => {
    const roster = await readRoster(base)
    setSlots(roster)
    const pending = roster.filter(
      (slot) => slot.annual_report_version_id === versionId && slot.status === 'pending' && !isAuditorRole(slot.role),
    )
    if (pending.length === 0) return false
    const existing = await listSigningRequests({ annualReportVersionId: versionId }).catch(() => [])
    for (const expired of expiredBlockingRequests(existing)) {
      await cancelSigningRequest(expired.signing_request_id).catch(() => undefined) // still open: the request below then says why
    }
    const together = oneSitting(pending)
    const result = await requestArsredovisningSigning(periodId, versionId, {
      signers: pending.map((slot) => {
        const assignment = assignmentOf(slot.id)
        const mine = isMine(slot.id)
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
    const mySlot = pending.find((slot) => isMine(slot.id))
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

  const roster = (slots ?? []).filter((slot) => slot.annual_report_version_id === null && slot.status === 'pending')
  const rosterBoard = roster.filter((slot) => !isAuditorRole(slot.role))
  const rosterErrors = assignmentErrors(
    rosterBoard.map((slot) => slot.id),
    assignments,
  )
  const formValid = Object.values(rosterErrors).every((invalid) => !invalid)
  const unsettledSteps = states.filter((state) => isApprovableStepKey(state.key) && !flowStepSettled(state))
  const readyToSend = contentApproved(states) && rosterBoard.length > 0

  const send = async () => {
    setTried(true)
    if (!canWrite || !readyToSend || !formValid || busy) return
    setBusy('send')
    setRefusal([])
    setSendError(null)
    setCreated(null)
    let navigated = false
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
      const version = body?.data as AnnualReportVersionSummary
      if (bankId) navigated = await requestSigning(version.id)
      else toast({ title: tStudio('version_locked') })
    } catch (error) {
      setSendError(signingErrorBody(error) ?? error)
    } finally {
      setBusy(null)
    }
    if (navigated) return
    refreshSigning()
    await reload()
  }

  const resend = async (versionId: string) => {
    if (!canWrite || busy) return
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

  const paperHref = `${onePageHref(periodId)}#${annualReportStepAnchor('signatures')}`
  const questions = issues.signatures.questions.filter((issue) => !ANSWERED_HERE.has(issue.code))
  const failureLine =
    sendError != null && refusal.length === 0 ? (
      <AttnLine>{getErrorMessage(sendError, { locale, fallback: t('signatures.send_failed') })}</AttnLine>
    ) : null

  const footer = (allSigned: boolean) => (
    <FlowFooter
      step="signatures"
      primary={
        <Button variant={allSigned ? 'default' : 'outline'} size="toolbar" onClick={() => goTo('filing')}>
          {t('signatures.continue')}
          <ArrowRightIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      }
    />
  )

  if (!lockingVersion) {
    const together = bankId && oneSitting(rosterBoard)
    const sendBody = availability.known && !bankId
      ? t('signatures.send_body_paper')
      : together
        ? t('signatures.send_body_one_sitting')
        : t('signatures.send_body')
    return (
      <div className="space-y-6">
        <FlowStepHead step="signatures" lead={t('signatures.lead')} />
        <FlowStepIssues issues={issues.signatures.deviations} />
        <FlowStepQuestions step="signatures" issues={questions} />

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
          {bankId ? <p className="text-xs leading-[18px] text-muted-foreground">{tSign('board_name_rule')}</p> : null}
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
                    ) : bankId ? (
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
                    {canWrite ? (
                      <Button
                        variant="ghost"
                        size="icon-toolbar"
                        aria-label={tStudio('remove_signer')}
                        title={tStudio('remove_signer')}
                        disabled={busy !== null}
                        onClick={() => void removeSigner(slot.id)}
                      >
                        <TrashIcon className="h-3.5 w-3.5" aria-hidden="true" />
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
        </FlowSection>

        <div className="space-y-3 rounded-lg bg-control p-4 shadow-raised sm:p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-strong">{t('signatures.send_title')}</div>
              <div className="mt-0.5 text-xs leading-[18px] text-pretty text-muted-foreground">{sendBody}</div>
            </div>
            <Button
              size="toolbar"
              className="shrink-0"
              onClick={() => void send()}
              loading={busy === 'send'}
              disabled={!canWrite || !availability.known || !readyToSend || busy !== null || (tried && !formValid)}
              title={!canWrite ? lockedTitle : undefined}
            >
              {busy !== 'send' ? (
                bankId || !availability.known ? (
                  <PaperAirplaneIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <LockClosedIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )
              ) : null}
              {availability.known && !bankId ? t('signatures.lock_only') : together ? tSign('sign_now') : t('signatures.send')}
            </Button>
          </div>
          {canWrite && unsettledSteps.length > 0 ? (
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
          {refusal.length > 0 ? (
            <div className="space-y-2">
              <div className="text-xs font-medium text-strong">{t('signatures.refused')}</div>
              {refusal.map((issue, i) => {
                const step = flowStepForIssue(issue)
                return (
                  <AttnLine key={`${issue.code}-${i}`} action={{ label: t(`steps.${step}`), onClick: () => goTo(step) }}>
                    {issue.message}
                  </AttnLine>
                )
              })}
            </div>
          ) : null}
          {failureLine}
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <Link href={paperHref} className={QUIET_LINK_CLASS}>
            {t('signatures.paper_link')}
          </Link>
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
  const canResend =
    bankId &&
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
  const byHand = track.kind === 'manual' || (availability.known && !bankId && visible.length === 0)
  const sentOn = lockingVersion.finalized_at ?? lockingVersion.created_at
  const total = board.length
  const fraction = total > 0 ? Math.min(1, (allSigned ? total : signedCount) / total) : allSigned ? 1 : 0

  return (
    <div className="space-y-6">
      <FlowStepHead step="signatures" lead={t('signatures.lead')} />
      <FlowStepIssues issues={issues.signatures.deviations} />
      <FlowStepQuestions step="signatures" issues={questions} />

      <FlowSection title={t('signatures.roster_title')}>
        {allSigned ? (
          <FlowOkLine>{t('signatures.all_signed')}</FlowOkLine>
        ) : (
          <div className="space-y-2">
            <div className="text-[13px] text-foreground">
              {t('signatures.progress', { signed: signedCount, total, date: formatDateLong(sentOn) })}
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

        {nameMismatch ? (
          <AttnLine action={{ label: t('signatures.open_one_page'), href: paperHref }}>{tSign('name_mismatch_attn')}</AttnLine>
        ) : null}

        {visible.length > 0 && !byHand ? (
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

        {byHand && !allSigned ? (
          <AttnLine tone="info" action={{ label: t('signatures.record_by_hand'), href: paperHref }}>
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
                disabled={!canWrite || busy !== null}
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
            <Link href={paperHref} className="font-medium text-foreground hover:underline">
              {t('signatures.record_by_hand')}
            </Link>
          </div>
        ) : null}
      </FlowSection>

      {footer(allSigned)}
    </div>
  )
}
