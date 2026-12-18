'use client'

import { useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { MissingFocusStage } from '@/components/inkorg/MissingFocusStage'
import { useAttachUnderlag } from '@/components/inkorg/use-attach-underlag'
import { useMissingContext } from '@/components/inkorg/use-missing-context'
import { missingDecision } from '@/lib/inkorg/missing'
import type { PaneContext } from '../pane-context'
import BankPane from './BankPane'

/**
 * A bank purchase without underlag, opened as Saknar underlag opens it
 * (MissingFocusStage): who was paid, where its document will come from and
 * the place to drop it, through the Inkorg's own attach (useAttachUnderlag).
 * Ignore is the quiet way off the list. Where Saknar underlag could not be
 * read, the row opens as the bank row it is.
 */
export default function MissingPane({ transactionId, ctx }: { transactionId: string; ctx: PaneContext }) {
  const tGroups = useTranslations('att_gora_list')
  const purchase = ctx.read.purchases.get(transactionId)
  const missingContext = useMissingContext(true)
  const { handled } = ctx
  const done = useCallback(async () => handled('missing'), [handled])
  const { attach, busyId } = useAttachUnderlag({ onAttached: done, onReleased: done, onFiled: done })
  const bankRow = ctx.row.subject.kind === 'to_book' ? ctx.row.subject.row : null

  if (!purchase) return bankRow ? <BankPane row={bankRow} door="screen" ctx={ctx} /> : null

  return (
    <div className="space-y-6">
      <MissingFocusStage
        purchase={purchase}
        decision={missingDecision(purchase, missingContext.routes, missingContext.handoff)}
        handoff={missingContext.handoff}
        busy={busyId === purchase.id}
        finishing={false}
        onFiles={(files) => {
          if (ctx.canWrite) void attach(purchase.id, files)
        }}
        canWrite={ctx.canWrite}
        stacked
      />
      {ctx.canWrite && bankRow && (
        <div>
          <Button variant="ghost" onClick={() => void ctx.rowActions.ignore(bankRow)}>
            {tGroups('ignore')}
          </Button>
        </div>
      )}
    </div>
  )
}
