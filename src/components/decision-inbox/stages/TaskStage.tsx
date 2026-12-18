'use client'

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

  return (
    <FocusDesk sheet={documentId ? <DocumentSheet documentId={documentId} /> : null}>
      <PaneHead name={row.name || t('task_meta')} meta={[t('task_meta'), row.date ? formatDate(row.date) : null].filter(Boolean).join(' · ')} />
      <StageQuestion id={row.key} question={t('q_task')} evidence={<StageEvidence>{t('ev_task')}</StageEvidence>}>
        {ctx.canWrite && (
          <StageActions>
            <Button
              className={STAGE_ACTION_WIDTH}
              onClick={async () => {
                await ctx.rowActions.markHandled(inboxItemId, row.name)
                await ctx.handled('task')
              }}
            >
              {tGroups('klar')}
            </Button>
            <Button
              variant="ghost"
              className={STAGE_ACTION_WIDTH}
              onClick={async () => {
                await ctx.rowActions.returnToInbox(inboxItemId, row.name)
                await ctx.handled('task')
              }}
            >
              {tGroups('to_inbox')}
            </Button>
          </StageActions>
        )}
      </StageQuestion>
    </FocusDesk>
  )
}
