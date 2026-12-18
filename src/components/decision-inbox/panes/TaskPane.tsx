'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { FocusDocumentPreview, useDocumentMeta } from '@/components/inkorg/FocusDocumentPreview'
import type { PaneContext } from '../pane-context'
import { PaneActions, PaneHead } from '../pane-parts'
import { useRowName } from '../DecisionList'

/**
 * A letter the inflow sorter made a task: read it here, handle it outside
 * the books, then Klar (with Ångra), through the sorter's own doors. Not a
 * letter to handle after all: "Lägg i Inkommande" puts it back as the
 * person's own decision. Never booked from here.
 */
export default function TaskPane({ inboxItemId, documentId, ctx }: { inboxItemId: string; documentId: string | null; ctx: PaneContext }) {
  const t = useTranslations('decision_inbox')
  const tGroups = useTranslations('att_gora_list')
  const nameOf = useRowName()
  const [generation, setGeneration] = useState(0)
  const { meta, state } = useDocumentMeta(documentId, generation)
  const row = ctx.row
  const name = nameOf(row)

  return (
    <div className="space-y-6">
      <PaneHead name={row.name || name} meta={t('task_meta')} />
      <PaneActions>
        {ctx.canWrite && (
          <Button
            onClick={async () => {
              await ctx.rowActions.markHandled(inboxItemId, row.name)
              await ctx.handled('task')
            }}
          >
            {tGroups('klar')}
          </Button>
        )}
        {documentId && (
          <Button asChild variant="ghost">
            <a href={`/api/documents/${documentId}/inline`} target="_blank" rel="noreferrer">
              {tGroups('open')}
            </a>
          </Button>
        )}
        {ctx.canWrite && (
          <Button
            variant="ghost"
            onClick={async () => {
              await ctx.rowActions.returnToInbox(inboxItemId, row.name)
              await ctx.handled('task')
            }}
          >
            {tGroups('to_inbox')}
          </Button>
        )}
      </PaneActions>
      {documentId && (
        <FocusDocumentPreview meta={meta} state={state} onRetry={() => setGeneration((g) => g + 1)} className="aspect-[210/297] w-full max-w-[28rem]" paper />
      )}
    </div>
  )
}
