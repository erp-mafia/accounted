'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { formatDate } from '@/lib/utils'
import type { StageContext } from '../stage-context'
import { DocumentSheet, PaneHead, STAGE_ACTION_WIDTH, StageActions, StageEvidence, StageQuestion } from '../stage-parts'

/**
 * A letter the inflow sorter made a task: the letter on the left; on the
 * right who sent it and Klar (with Ångra), through the sorter's own doors,
 * once it is handled outside the books. Not a letter to handle after all:
 * "Lägg i Inkommande" puts it back as the person's own decision. Never
 * booked from here.
 */
export default function TaskStage({ inboxItemId, documentId, ctx }: { inboxItemId: string; documentId: string | null; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const row = ctx.row
  // One press at a time: Klar and "Lägg i Inkommande" each move the letter, never both.
  const [busy, setBusy] = useState<'klar' | 'to_inbox' | null>(null)
  const run = async (which: 'klar' | 'to_inbox', action: () => Promise<void>) => {
    if (busy) return
    setBusy(which)
    try {
      // Each action reads the list again itself (useRowActions), and the letter leaves it.
      await action()
    } finally {
      setBusy(null)
    }
  }

  return (
    <FocusDesk sheet={documentId ? <DocumentSheet documentId={documentId} /> : null}>
      <PaneHead name={row.name || t('task_meta')} meta={[t('task_meta'), row.date ? formatDate(row.date) : null].filter(Boolean).join(' · ')} />
      <StageQuestion id={row.key} question={t('q_task')} evidence={<StageEvidence>{t('ev_task')}</StageEvidence>}>
        {ctx.canWrite && (
          <StageActions>
            <Button
              className={STAGE_ACTION_WIDTH}
              loading={busy === 'klar'}
              disabled={busy !== null}
              onClick={() => void run('klar', () => ctx.rowActions.markHandled(inboxItemId, row.name))}
            >
              {tGroups('klar')}
            </Button>
            <Button
              variant="ghost"
              className={STAGE_ACTION_WIDTH}
              loading={busy === 'to_inbox'}
              disabled={busy !== null}
              onClick={() => void run('to_inbox', () => ctx.rowActions.returnToInbox(inboxItemId, row.name))}
            >
              {tGroups('to_inbox')}
            </Button>
          </StageActions>
        )}
      </StageQuestion>
    </FocusDesk>
  )
}
