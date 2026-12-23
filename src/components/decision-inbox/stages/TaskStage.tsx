'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { formatDate } from '@/lib/utils'
import type { StageContext } from '../stage-context'
import { DocumentSheet, PaneHead, STAGE_ACTION_WIDTH, StageActions, StageEvidence, StageLink, StageLinks, StageQuestion } from '../stage-parts'

/**
 * A letter the inflow sorter made a task: the letter on the left; on the
 * right who sent it and the step it steers to, Klar once it is handled
 * outside the books (with Ångra), through the sorter's own door. The quiet
 * ways to change course: keep it in Dokument (Inkommande's own removal, with
 * Ångra where it can be put back), or, not a letter to handle after all,
 * back in Inkommande as the person's own decision. Never booked from here.
 */
export default function TaskStage({ inboxItemId, documentId, ctx }: { inboxItemId: string; documentId: string | null; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const row = ctx.row
  const item = ctx.items.get(inboxItemId) ?? null
  // One press at a time: each answer moves the letter, never two of them.
  const [busy, setBusy] = useState<'klar' | 'file' | 'to_inbox' | null>(null)
  // An answer that failed says so under the answers (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  const run = async (which: 'klar' | 'file' | 'to_inbox', action: () => Promise<string | null>) => {
    if (busy) return
    setBusy(which)
    setFailure(null)
    try {
      // Each action reads the list again itself (useRowActions), and the letter leaves it.
      setFailure(await action())
    } finally {
      setBusy(null)
    }
  }

  return (
    <FocusDesk sheet={documentId ? <DocumentSheet documentId={documentId} /> : null}>
      <PaneHead name={row.name || t('task_meta')} meta={[t('task_meta'), row.date ? formatDate(row.date) : null].filter(Boolean).join(' · ')} />
      <StageQuestion id={row.key} question={t('q_task')} evidence={<StageEvidence>{t('ev_task')}</StageEvidence>}>
        {ctx.canWrite && (
          <>
            <StageActions>
              <Button
                className={STAGE_ACTION_WIDTH}
                loading={busy === 'klar'}
                disabled={busy !== null}
                onClick={() => void run('klar', () => ctx.rowActions.markHandled(inboxItemId, row.name))}
              >
                {t('mark_done')}
              </Button>
            </StageActions>
            <StageLinks>
              {item && (
                <StageLink disabled={busy !== null} onClick={() => void run('file', () => ctx.rowActions.fileToDocuments(item, row.name))}>
                  {t('file')}
                </StageLink>
              )}
              <StageLink disabled={busy !== null} onClick={() => void run('to_inbox', () => ctx.rowActions.returnToInbox(inboxItemId, row.name))}>
                {tGroups('to_inbox')}
              </StageLink>
            </StageLinks>
            <RowFailure>{failure}</RowFailure>
          </>
        )}
      </StageQuestion>
    </FocusDesk>
  )
}
