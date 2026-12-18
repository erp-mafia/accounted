'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import {
  ProposalReviewDrawerBody,
  ReviewActionButtons,
  ReviewRejectChips,
  useIrreversiblePrimary,
  useReviewGate,
  type RejectFeedback,
  type ReviewPrimary,
} from '@/components/pending-operations/ProposalReview'
import { originLabel } from '@/components/pending-operations/origin-label'
import { periodStatusOf } from '@/components/pending-operations/review-model'
import { signingUrlOf } from '@/components/pending-operations/SigningStep'
import { operationLabel, singleActionWarning } from '@/components/pending-operations/vocabulary'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { useAttribution } from '@/lib/attribution/use-attribution'
import { BATCH_REVIEW_QUERY } from '@/lib/collections/batch-dialog'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { readApprovalRefusal } from '@/lib/pending-operations/approval-refusal'
import { dailyBatchTypeOf } from '@/lib/pending-operations/daily-batches'
import { proposalReviewHref } from '@/lib/worklist/decision-inbox-address'
import { cn } from '@/lib/utils'
import type { PaneContext } from '../pane-context'

/**
 * A proposal, on Att godkänna's review template (ProposalReviewDrawerBody)
 * under the drawer's head (what kind, who staged it, the title): the amount, the one attention line, the proposal as typed fields with the
 * verifikat it posts, the underlag and the history, then the consequence
 * sentence, Avvisa and Godkänn. Godkänn asks the commit route as Att
 * godkänna does (one that cannot be undone on the second press of the same
 * button); Avvisa opens the reasons in place. A refusal the person answers in
 * a dialog (a possible duplicate, the voucher guard, a filing's terms) is
 * said here with the way to Att godkänna's own review, where those dialogs
 * are; a daily batch is reviewed there too.
 */
export default function ProposalPane({ operationId, ctx }: { operationId: string; ctx: PaneContext }) {
  const t = useTranslations('pending')
  const tInbox = useTranslations('decision_inbox')
  const router = useRouter()
  const { toast } = useToast()
  const { format: attribute } = useAttribution()
  const titleOf = useProposalTitle()
  const op = ctx.read.proposals.get(operationId) ?? null
  const [rejecting, setRejecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)

  const consequence = op ? singleActionWarning(op.operation_type, op.params, t, op.preview_data) : ''
  const gate = useReviewGate(op, consequence)
  const period = op ? periodStatusOf(op) : null
  const locked = period !== null && period.status !== 'open'
  const batchType = op ? dailyBatchTypeOf(op.operation_type) : null

  async function approve() {
    if (!op) return
    setBusy(true)
    setRefused(null)
    try {
      // The approval is given: leaving the page must not drop it.
      const res = await fetch(`/api/pending-operations/${op.id}/commit`, { method: 'POST', keepalive: true })
      const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: { code?: string } }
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
        setRefused(refusal.message)
        return
      }
      // The row leaving the list is the confirmation; a filing that still needs a BankID signature says where it is signed.
      const signingUrl = signingUrlOf(json.data)
      if (signingUrl) {
        toast({
          title: tInbox('approved_sign'),
          action: (
            <ToastAction altText={tInbox('sign')} onClick={() => window.open(signingUrl, '_blank', 'noopener')}>
              {tInbox('sign')}
            </ToastAction>
          ),
        })
      }
      await ctx.handled('proposal')
    } catch {
      setRefused(tInbox('approve_no_answer'))
    } finally {
      setBusy(false)
    }
  }

  async function reject(feedback: RejectFeedback) {
    if (!op) return
    setBusy(true)
    try {
      const res = await fetch(`/api/pending-operations/${op.id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(feedback),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        toast({ title: tInbox('reject_failed'), description: getErrorMessage(json, { statusCode: res.status }), variant: 'destructive' })
        return
      }
      toast({ title: tInbox('rejected') })
      setRejecting(false)
      await ctx.handled('proposal')
    } finally {
      setBusy(false)
    }
  }

  const primary: ReviewPrimary | null = op
    ? batchType
      ? { label: tInbox('review_batch'), onClick: () => router.push(`/pending?${BATCH_REVIEW_QUERY}=${batchType}`) }
      : { label: t('approve'), onClick: () => void approve(), disabled: busy || locked, title: locked ? t('period_locked_short') : undefined }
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

  const origin = op.actor_type && op.actor_type !== 'user' ? (originLabel(op, t, attribute) ?? op.actor_label ?? null) : null

  return (
    <div className="space-y-6">
      {/* The drawer's head, in the pane: what kind of proposal and who staged it, then its title. */}
      <header className="space-y-1">
        <p className="text-xs text-muted-foreground">{[operationLabel(op.operation_type, t, op.params), origin].filter(Boolean).join(' · ')}</p>
        <h2 data-ph-mask="" className="text-[15px] font-medium leading-[22px] text-strong [overflow-wrap:anywhere]">
          {titleOf(op)}
        </h2>
      </header>
      <ProposalReviewDrawerBody key={op.id} op={op} origin={origin} retrieved={null} />
      {/* The review's footer, in the pane's flow: the outcome on the left, Avvisa and the one primary. */}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t-hairline pt-4">
        {rejecting ? (
          <ReviewRejectChips key={op.id} preset={null} busy={busy} onReject={(feedback) => void reject(feedback)} onCancel={() => setRejecting(false)} />
        ) : (
          <>
            {refused ? (
              <p className="mr-auto min-w-0 flex-1 basis-full break-words text-xs text-attn sm:basis-48" data-ph-mask="">
                {refused}{' '}
                <Link href={proposalReviewHref(op.id)} className="underline underline-offset-2">
                  {tInbox('open_in_review')}
                </Link>
              </p>
            ) : (
              (locked || gate.note || gated.armed) && (
                <p
                  className={cn(
                    'mr-auto min-w-0 flex-1 basis-full text-xs sm:basis-48',
                    locked || gate.blocked || gated.armed ? 'text-attn' : 'text-muted-foreground',
                  )}
                >
                  {locked ? t('period_locked_short') : [gate.note, gated.armed ? t('approve_irreversible_again') : null].filter(Boolean).join(' ')}
                </p>
              )
            )}
            {gated.primary && (
              <ReviewActionButtons
                primary={gated.primary}
                blocked={gate.blocked}
                onReject={() => setRejecting(true)}
                rejectDisabled={busy}
                armed={gated.armed}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}
