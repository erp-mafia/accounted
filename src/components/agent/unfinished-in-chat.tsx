'use client'

import { useLocale } from 'next-intl'
import { warningTexts } from '@/components/common/outcome-toast'
import { unfinishedWarningsOf } from '@/lib/pending-operations/unfinished-warnings'

/**
 * What an approval in the assistant's card left to look at (a duplicate check
 * that could not be made), under "Godkänt". Att godkänna says the same in a
 * toast (approvedToast); here the approved card says it, aloud too: the button
 * that was pressed is gone.
 */
export function UnfinishedInChat({ data }: { data: unknown }) {
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  return warningTexts(unfinishedWarningsOf(data), locale).map((text) => (
    <p key={text} role="alert" className="mt-1 text-xs text-destructive">
      {text}
    </p>
  ))
}
