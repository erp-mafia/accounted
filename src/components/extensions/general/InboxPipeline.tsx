'use client'

import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'

/**
 * Underlag as a flow (UI v2 PR 7): Saknas → Inkommet → Tolkat → Matchat →
 * Bokfört, one flat bar with the number of documents at each step. It is
 * the page's only status picker: each cell is one of the workspace's
 * filters (missing / all / todo / linked / booked). Saknas is the step
 * before arrival, a purchase with no document yet. Inkommet and Tolkat
 * happen without the user. Archiving is what booking does (BFL 7 kap.),
 * not a step of its own, so there is no Arkiverat cell.
 */
export const INBOX_PIPE_STAGES = ['missing', 'incoming', 'parsed', 'matched', 'booked'] as const
export type InboxPipeStage = (typeof INBOX_PIPE_STAGES)[number]

const AUTO: ReadonlySet<InboxPipeStage> = new Set(['incoming', 'parsed'])

export function InboxPipeline({
  counts,
  active,
  onSelect,
}: {
  counts: Record<InboxPipeStage, number>
  active: InboxPipeStage | null
  onSelect: (stage: InboxPipeStage) => void
}) {
  const t = useTranslations('inbox_workspace')
  return (
    // Below xl (where the page stacks its panes, beside the sidebar) the five steps fit only with
    // each name above its count, so the bar takes its own line; from xl the two sit side by side.
    <div className="flex min-w-0 basis-full overflow-hidden xl:flex-1 xl:basis-auto" role="tablist" aria-label={t('pipe_aria')}>
      {INBOX_PIPE_STAGES.map((s) => {
        const on = active === s
        return (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={on}
            title={t(`pipe_${s}_help`)}
            onClick={() => onSelect(s)}
            className={cn(
              'flex min-h-10 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 border-r-hairline px-1 py-1 text-xs transition-colors duration-150 last:border-r-0 xl:h-10 xl:flex-row xl:gap-2 xl:px-2 xl:py-0',
              on ? 'bg-secondary text-foreground shadow-[inset_0_-2px_0_hsl(var(--foreground))]' : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
            )}
          >
            <span className="max-w-full truncate">{t(`pipe_${s}`)}</span>
            {AUTO.has(s) && <span className="sr-only text-xs text-muted-foreground xl:not-sr-only xl:inline">{t('pipe_auto')}</span>}
            <span
              className={cn('font-medium tabular-nums', s === 'missing' && counts[s] > 0 ? 'text-warning' : 'text-foreground')}
              data-ph-mask
            >
              {counts[s] || '–'}
            </span>
          </button>
        )
      })}
    </div>
  )
}
