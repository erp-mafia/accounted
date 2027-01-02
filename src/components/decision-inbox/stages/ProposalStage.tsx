'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { RowFailure } from '@/components/ui/row-failure'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { AttestInPlace } from '@/components/supplier-invoices/attest/AttestInPlace'
import { FOCUS_SHEET_CLASS, FocusDesk } from '@/components/inkorg/FocusDesk'
import {
  ReviewActionButtons,
  ReviewAmount,
  ReviewAttention,
  ReviewFinalChip,
  ReviewHistory,
  ReviewProposal,
  ReviewRejectChips,
  ReviewUnderlag,
  drawerSetsUnderlagBeside,
  useIrreversiblePrimary,
  useReviewGate,
  type RejectFeedback,
  type ReviewPrimary,
} from '@/components/pending-operations/ProposalReview'
import { AccountNamesContext } from '@/components/pending-operations/OperationPreview'
import { originLabel } from '@/components/pending-operations/origin-label'
import { useAccountNamesSource } from '@/components/pending-operations/use-account-names'
import { useAttestRegistered, useProposalInvoice } from '@/components/pending-operations/use-proposal-invoice'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { proposalNumberLabel } from '@/components/pending-operations/ProposalNumber'
import { headlineAmount, periodStatusOf } from '@/components/pending-operations/review-model'
import { signingUrlOf } from '@/components/pending-operations/SigningStep'
import { afterCommitAnswer, approvedToast } from '@/components/pending-operations/approval-outcome'
import { operationLabel, singleActionWarning } from '@/components/pending-operations/vocabulary'
import { cannotBeUndone } from '@/lib/pending-operations/risk-tiers'
import { useAttribution } from '@/lib/attribution/use-attribution'
import { BATCH_REVIEW_QUERY } from '@/lib/collections/batch-dialog'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { readApprovalRefusal } from '@/lib/pending-operations/approval-refusal'
import { dailyBatchTypeOf } from '@/lib/pending-operations/daily-batches'
import { proposalReviewHref } from '@/lib/worklist/decision-inbox-address'
import { ownWorkHref } from '@/lib/worklist/decision-inbox'
import { cn, formatCurrency } from '@/lib/utils'
import type { StageContext } from '../stage-context'
import { ObjectSheet, PaneHead, StageLink, StageLinks } from '../stage-parts'

/**
 * A proposal on the desk, made of Att godkänna's review parts
 * (ProposalReview): on the left the underlag it rests on, or, with none, the
 * verifikat it posts; on the right what it is and the amount, what is booked
 * (when the underlag holds the left), what to look at, Godkänn and Avvisa,
 * and the history. A supplier invoice it registers is headed and shown as an
 * invoice to attest is, and its primary books and attests it in one press
 * where the person may do both; one it asks for the attest of opens in the
 * attest view itself. Godkänn asks the commit route as Att godkänna does
 * (one that cannot be undone on the second press of the same button); Avvisa
 * opens the reasons in place. A refusal the person answers in a dialog (a
 * possible duplicate, the voucher guard, a filing's terms) is said here with
 * the way to Att godkänna's own review, where those dialogs are; a daily
 * batch is reviewed there too.
 */
export default function ProposalStage({ operationId, ctx }: { operationId: string; ctx: StageContext }) {
  const t = useTranslations('pending')
  const tInbox = useTranslations('decision_inbox')
  const tAttest = useTranslations('attest_view')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const router = useRouter()
  const { toast } = useToast()
  const { format: attribute } = useAttribution()
  const titleOf = useProposalTitle()
  // The accounts by name, as Att godkänna shows them ("6110 Kontorsmateriel"), not the number alone.
  const accountNames = useAccountNamesSource()
  const op = ctx.read.proposals.get(operationId) ?? null
  const [rejecting, setRejecting] = useState(false)
  const [rejectSent, setRejectSent] = useState(false)
  const busy = rejectSent || ctx.approving.has(operationId)
  const refused = ctx.approvalResults[operationId]?.message ?? null
  // Why the proposal could not be rejected: under the reasons, or under "Jag gör det själv", never in a toast.
  const [rejectFailure, setRejectFailure] = useState<string | null>(null)
  const showReasons = (shown: boolean) => {
    setRejecting(shown)
    setRejectFailure(null)
  }

  const { registers, attests, loading: readingInvoice, label: invoiceLabel } = useProposalInvoice(op)
  const attestRegistered = useAttestRegistered(() => void ctx.read.refreshAttests())
  // An invoice's facts and the button's own name say what approving does.
  const consequence = op && !registers ? singleActionWarning(op.operation_type, op.params, t, op.preview_data) : ''
  const gate = useReviewGate(op, consequence)
  const period = op ? periodStatusOf(op) : null
  const locked = period !== null && period.status !== 'open'
  const batchType = op ? dailyBatchTypeOf(op.operation_type) : null

  async function approve() {
    if (!op) return
    ctx.setApproving(op.id, true)
    ctx.setApprovalFailure(op.id, null)
    setRejectFailure(null)
    try {
      // The approval is given: leaving the page must not drop it.
      const res = await fetch(`/api/pending-operations/${op.id}/commit`, { method: 'POST', keepalive: true })
      const json = (await res.json().catch(() => ({}))) as {
        data?: Record<string, unknown> & { summary?: { sent?: unknown; failed?: unknown }; results?: unknown; stopped?: unknown }
        error?: { code?: string }
      }
      // As Att godkänna answers it (approval-outcome.tsx): the chart read again, a stopped batch to the tab guard.
      afterCommitAnswer(op, json)
      if (res.status === 409 && json.error?.code === 'PENDING_OPERATION_NOT_PENDING') {
        toast({ title: t('already_resolved'), description: getErrorMessage(json, { statusCode: res.status }) })
        await ctx.handled('proposal')
        return
      }
      if (!res.ok) {
        const refusal = readApprovalRefusal(json, res.status)
        if (refusal.closed) {
          // The refusal closed the proposal: said on its way out of the list.
          toast({ title: tInbox('approve_closed'), description: refusal.message, variant: 'destructive' })
          await ctx.handled('proposal')
          return
        }
        ctx.setApprovalFailure(op.id, { kind: 'refused', message: refusal.message })
        return
      }
      // The row leaving the list is the confirmation. A batch send that left drafts unsent says
      // which; a step that could not be finished is said; a filing that still needs a BankID
      // signature opens the signing dialog.
      const leftToSay = approvedToast(op, json.data, t, locale)
      if (leftToSay) toast(leftToSay)
      if (registers?.attest) await attestRegistered(registers, json.data)
      const signingUrl = signingUrlOf(json.data)
      if (signingUrl) ctx.promptSigning({ title: titleOf(op), url: signingUrl })
      await ctx.handled('proposal')
    } catch {
      ctx.setApprovalFailure(op.id, { kind: 'network', message: tInbox('approve_no_answer') })
    } finally {
      ctx.setApproving(op.id, false)
    }
  }

  async function reject(feedback: RejectFeedback): Promise<boolean> {
    if (!op) return false
    setRejectFailure(null)
    setRejectSent(true)
    try {
      const res = await fetch(`/api/pending-operations/${op.id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(feedback),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        setRejectFailure(`${tInbox('reject_failed')}: ${getErrorMessage(json, { statusCode: res.status })}`)
        return false
      }
      toast({ title: tInbox('rejected') })
      setRejecting(false)
      await ctx.handled('proposal')
      return true
    } catch {
      setRejectFailure(tInbox('reject_failed'))
      return false
    } finally {
      setRejectSent(false)
    }
  }

  const amountOf = op ? headlineAmount(op) : null
  const amountLabel = amountOf ? formatCurrency(amountOf.value, amountOf.currency ?? 'SEK') : null
  // "Jag gör det själv": the proposal set aside, and its affär opened in the editor it is decided in.
  const ownWork = op ? ownWorkHref(op, { back: ctx.backHref, inkorgV2Enabled: ctx.documentsOnDesk }) : null
  const doItMyself = async () => {
    if (!ownWork) return
    if (await reject({ rejection_category: 'other', rejection_reason: tInbox('do_it_myself_reason') })) router.push(ownWork)
  }

  const primary: ReviewPrimary | null = op
    ? batchType
      ? { label: tInbox('review_batch'), onClick: () => router.push(`/pending?${BATCH_REVIEW_QUERY}=${batchType}`) }
      : {
          // Named for what it does: the amount it approves, where it has one.
          label: invoiceLabel ?? (amountLabel ? tInbox('approve_amount', { amount: amountLabel }) : t('approve')),
          onClick: () => void approve(),
          disabled: busy || locked || readingInvoice,
          title: locked ? t('period_locked_short') : undefined,
        }
    : null
  const gated = useIrreversiblePrimary(op, primary)

  if (!op) {
    return (
      <p className="text-[13px] text-muted-foreground">
        {tInbox('row_gone')}{' '}
        <Link href={proposalReviewHref(operationId)} className={QUIET_LINK_CLASS}>
          {tInbox('open_in_review')}
        </Link>
      </p>
    )
  }

  if (attests) {
    return (
      <AttestInPlace
        key={attests.supplier_invoice_id}
        invoice={attests}
        // Answered, the proposal is closed when the list is read again (resolve-handled.ts).
        onDecided={() => ctx.handled('proposal')}
        onChanged={() => void ctx.read.refreshAttests()}
        links={
          ctx.canWrite && (
            <>
              <StageLink onClick={() => void reject({ rejection_category: 'other' })} disabled={busy}>
                {t('review_drop')}
              </StageLink>
              <RowFailure className="basis-full">{rejectFailure}</RowFailure>
            </>
          )
        }
      />
    )
  }

  const origin = op.actor_type && op.actor_type !== 'user' ? (originLabel(op, t, attribute) ?? op.actor_label ?? null) : null
  const number = proposalNumberLabel(op, t)
  const withUnderlag = drawerSetsUnderlagBeside(op)
  const sheet = withUnderlag ? (
    <ReviewUnderlag op={op} viewerClassName={FOCUS_SHEET_CLASS} slot />
  ) : (
    <ObjectSheet label={tInbox('record_verifikat')}>
      <ReviewProposal op={op} />
    </ObjectSheet>
  )

  return (
    <AccountNamesContext.Provider value={accountNames}>
      <FocusDesk sheet={sheet}>
        {registers ? (
          <PaneHead
            name={registers.supplier_name ?? tAttest('supplier')}
            meta={[number, tAttest('invoice', { number: registers.supplier_invoice_number }), registers.facts.what].filter(Boolean).join(' · ')}
            amount={amountLabel}
          />
        ) : (
          // The review's head: which proposal, of what kind and who staged it, then its title and the amount.
          <header className="space-y-2 border-b-hairline pb-6">
            <p className="text-xs text-muted-foreground">{[number, operationLabel(op.operation_type, t, op.params), origin].filter(Boolean).join(' · ')}</p>
            <h2 data-ph-mask="" className="text-2xl leading-8 tracking-[-0.02em] [overflow-wrap:anywhere]">
              {titleOf(op)}
            </h2>
            {(amountOf || cannotBeUndone(op.operation_type, op.risk_level)) && (
              <div className="flex items-center gap-3">
                <ReviewAmount op={op} className="min-w-0 flex-1" />
                <ReviewFinalChip op={op} />
              </div>
            )}
          </header>
        )}
        {withUnderlag && (
          <div className={registers ? '-mt-6' : undefined}>
            <ReviewProposal op={op} />
          </div>
        )}
        <div className="space-y-3">
          <ReviewAttention op={op} />
          {refused ? (
            <p className="break-words text-[13px] text-attn" data-ph-mask="">
              {refused}{' '}
              <Link href={proposalReviewHref(op.id)} className="underline underline-offset-[3px]">
                {tInbox('open_in_review')}
              </Link>
            </p>
          ) : (
            (locked || gate.note || gated.armed) && (
              <p className={cn('text-[13px]', locked || gate.blocked || gated.armed ? 'text-attn' : 'text-muted-foreground')}>
                {locked ? t('period_locked_short') : [gate.note, gated.armed ? t('approve_irreversible_again') : null].filter(Boolean).join(' ')}
              </p>
            )
          )}
          {rejecting ? (
            <ReviewRejectChips key={op.id} preset={null} busy={busy} onReject={(feedback) => void reject(feedback)} onCancel={() => showReasons(false)} />
          ) : (
            gated.primary && (
              // Godkänn first, Avvisa quiet after it, as the answers stand in Inkommande.
              <div className="flex flex-row-reverse justify-end gap-2">
                <ReviewActionButtons
                  primary={gated.primary}
                  blocked={gate.blocked}
                  onReject={() => showReasons(true)}
                  rejectDisabled={busy}
                  armed={gated.armed}
                />
              </div>
            )
          )}
          {!rejecting && ownWork && ctx.canWrite && (
            <StageLinks>
              <StageLink onClick={() => void doItMyself()} disabled={busy}>
                {tInbox('do_it_myself')}
              </StageLink>
            </StageLinks>
          )}
          <RowFailure className="mt-1">{rejectFailure}</RowFailure>
        </div>
        <ReviewHistory op={op} origin={origin} retrieved={null} />
      </FocusDesk>
    </AccountNamesContext.Provider>
  )
}
