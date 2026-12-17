'use client'

import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { JOURNAL_ENTRY_SOURCE_TYPES } from '@/lib/bookkeeping/journal-entry-source-types'
import type { JournalEntry } from '@/types'

type BadgeVariant = 'default' | 'secondary' | 'warning' | 'destructive'

// null: the normal state is not an exception, so it renders as muted text
// instead of a chip.
const statusVariants: Record<string, BadgeVariant | null> = {
  draft: 'secondary',
  posted: null,
  reversed: 'warning',
  cancelled: 'secondary',
}

const sourceTypeVariants: Record<string, BadgeVariant> = {
  storno: 'destructive',
  correction: 'default',
}

/**
 * Hook returning the translated source-type label map. Use this in client
 * components that need to render the human-readable label for a source_type.
 */
export function useSourceTypeLabels(): Record<string, string> {
  const t = useTranslations('journal_status')
  const out: Record<string, string> = {}
  for (const key of JOURNAL_ENTRY_SOURCE_TYPES) {
    out[key] = t(`source_label_${key}`)
  }
  return out
}

interface Props {
  entry: JournalEntry
  showStatus?: boolean
}

export default function JournalEntryStatusBadge({ entry, showStatus = true }: Props) {
  const t = useTranslations('journal_status')
  const statusVariant = statusVariants[entry.status]
  const sourceVariant = sourceTypeVariants[entry.source_type]

  const statusLabelKey =
    entry.status === 'draft' ? 'status_draft'
      : entry.status === 'posted' ? 'status_posted'
      : entry.status === 'reversed' ? 'status_reversed'
      : entry.status === 'cancelled' ? 'status_cancelled'
      : null

  const sourceLabelKey =
    entry.source_type === 'storno' ? 'source_storno'
      : entry.source_type === 'correction' ? 'source_correction'
      : null

  return (
    <span className="inline-flex items-center gap-1">
      {showStatus && statusVariant !== undefined && statusLabelKey && (
        statusVariant ? (
          <Badge variant={statusVariant} className="text-xs px-1.5 py-0">
            {t(statusLabelKey)}
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">{t(statusLabelKey)}</span>
        )
      )}
      {sourceVariant && sourceLabelKey && (
        <Badge variant={sourceVariant} className="text-xs px-1.5 py-0">
          {t(sourceLabelKey)}
        </Badge>
      )}
    </span>
  )
}
