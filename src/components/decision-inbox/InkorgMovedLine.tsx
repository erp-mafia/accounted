'use client'

import { useTranslations } from 'next-intl'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'

/**
 * Once, over the list, for someone who used the pages the Inkorg took in
 * (lib/worklist/inkorg-moved.ts): where Att bokföra, Att godkänna and Frågor
 * went. A quiet line they close, never a dialog in front of the list.
 */
export function InkorgMovedLine({ questions, onClose }: { questions: boolean; onClose: () => void }) {
  const t = useTranslations('decision_inbox')
  return (
    <p className="text-[13px] text-muted-foreground">
      {t(questions ? 'moved_here' : 'moved_here_no_questions')}{' '}
      <button type="button" className={QUIET_LINK_CLASS} onClick={onClose}>
        {t('moved_here_close')}
      </button>
    </p>
  )
}
