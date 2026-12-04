import { useLocale, useTranslations } from 'next-intl'
import { renderTitleMessage, type TitleTranslator } from '@/lib/pending-operations/staged-title'

/** What a proposal's title is read from: the stored Swedish text and its message. */
export interface ProposalTitleSource {
  title: string
  title_i18n?: unknown
}

/**
 * A proposal's title in the viewer's language: its message rendered from
 * pending.titles (lib/pending-operations/staged-title.ts), or the stored
 * title when the row has no message or the catalogue cannot say it.
 */
export function useProposalTitle(): (op: ProposalTitleSource) => string {
  const t = useTranslations('pending.titles') as unknown as TitleTranslator
  const locale = useLocale()
  return (op) => renderTitleMessage(op.title_i18n, t, locale) ?? op.title
}
