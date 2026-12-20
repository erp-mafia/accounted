import { useLocale, useTranslations } from 'next-intl'
import { renderTitleMessage, type TitleTranslator } from '@/lib/pending-operations/staged-title'
import { categorizeTitleShown } from '@/lib/pending-operations/categorize-title'

/** What a proposal's title is read from: the stored Swedish text and its message. */
export interface ProposalTitleSource {
  title: string
  title_i18n?: unknown
  /** The proposal's kind: a categorisation's title is shown without its raw amount (categorizeTitleShown). */
  operation_type?: string | null
}

/**
 * A proposal's title in the viewer's language: its message rendered from
 * pending.titles (lib/pending-operations/staged-title.ts), or the stored
 * title when the row has no message or the catalogue cannot say it. A
 * categorisation's ends without the raw amount it was staged with.
 */
export function useProposalTitle(): (op: ProposalTitleSource) => string {
  const t = useTranslations('pending.titles') as unknown as TitleTranslator
  const locale = useLocale()
  return (op) => {
    const title = renderTitleMessage(op.title_i18n, t, locale) ?? op.title
    return op.operation_type === 'categorize_transaction' ? categorizeTitleShown(title) : title
  }
}
