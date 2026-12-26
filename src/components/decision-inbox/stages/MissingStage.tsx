'use client'

import { useCallback } from 'react'
import { MissingFocusStage } from '@/components/inkorg/MissingFocusStage'
import { useAttachUnderlag } from '@/components/inkorg/use-attach-underlag'
import { useMissingContext } from '@/components/inkorg/use-missing-context'
import { missingDecision } from '@/lib/inkorg/missing'
import type { StageContext } from '../stage-context'
import BankStage from './BankStage'

/**
 * A bank purchase without underlag, opened exactly as Saknar underlag opens
 * it (MissingFocusStage): the place to drop the file on the left, who was
 * paid, where its document will come from and the answers on the right,
 * attached through the Inkorg's own door (useAttachUnderlag). Where Saknar
 * underlag could not be read, the row opens as the bank row it is.
 */
export default function MissingStage({ transactionId, ctx }: { transactionId: string; ctx: StageContext }) {
  const purchase = ctx.read.purchases.get(transactionId)
  const missingContext = useMissingContext(true)
  const { handled } = ctx
  const done = useCallback(async () => handled('missing'), [handled])
  const { attach, busyId, failureFor } = useAttachUnderlag({ onAttached: done, onReleased: done, onFiled: done })
  const bankRow = ctx.row.subject.kind === 'to_book' ? ctx.row.subject.row : null

  if (!purchase) return bankRow ? <BankStage row={bankRow} door="screen" ctx={ctx} /> : null

  return (
    <MissingFocusStage
      purchase={purchase}
      decision={missingDecision(purchase, missingContext.routes, missingContext.handoff)}
      handoff={missingContext.handoff}
      busy={busyId === purchase.id}
      failure={failureFor(purchase.id)}
      finishing={false}
      onFiles={(files) => {
        if (ctx.canWrite) void attach(purchase.id, files)
      }}
      canWrite={ctx.canWrite}
    />
  )
}
