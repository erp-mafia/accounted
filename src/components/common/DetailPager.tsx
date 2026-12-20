'use client'

import { ChevronLeftIcon, ChevronRightIcon } from '@/components/icons'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useDetailPager } from '@/lib/hooks/use-detail-pager'

interface DetailPagerProps {
  /** Storage key from listContextKey(), matching what the list page wrote. */
  contextKey: string
  /** Detail route prefix without trailing slash, e.g. '/invoices'. */
  basePath: string
  currentId: string
  /**
   * Set false to suspend arrow-key paging, e.g. while an inline editor with
   * unsaved state is open. The chevron buttons stay active.
   */
  keyboard?: boolean
  className?: string
}

/**
 * Quiet prev/next wayfinding for detail pages: two muted chevrons around an
 * "n av m" position. Belongs on the back-link row (right-aligned), never
 * inside the title cluster, so the heading keeps a stable position while
 * stepping. Renders nothing when no list context exists (deep link or new
 * tab) or when the list holds a single record, so pages degrade gracefully.
 */
export function DetailPager({
  contextKey,
  basePath,
  currentId,
  keyboard = true,
  className,
}: DetailPagerProps) {
  const pager = useDetailPager(contextKey, basePath, currentId, { keyboard })
  if (pager.index === null || pager.total === null || pager.total < 2) return null
  return (
    // Marked for the record pages' click rule: a step keeps the list's
    // remembered rows (lib/lists/last-read.ts clickKeepsLastRead).
    <div data-detail-pager="" className={cn('flex items-center', className)}>
      <PagerButtons index={pager.index} total={pager.total} onPrevious={pager.prevId ? pager.goPrev : null} onNext={pager.nextId ? pager.goNext : null} />
    </div>
  )
}

/** The two chevrons around "n av m": a record page's pager, and a drawer's that steps through its list. Null switches a direction off. */
export function PagerButtons({
  index,
  total,
  onPrevious,
  onNext,
}: {
  /** 1-based. */
  index: number
  total: number
  onPrevious: (() => void) | null
  onNext: (() => void) | null
}) {
  const t = useTranslations('common')
  return (
    <>
      <Button
        variant="ghost"
        size="icon-toolbar"
        className="text-muted-foreground hover:text-foreground"
        onClick={onPrevious ?? undefined}
        disabled={!onPrevious}
        aria-label={t('pager_previous')}
      >
        <ChevronLeftIcon className="h-4 w-4" />
      </Button>
      <span className="min-w-12 whitespace-nowrap px-1 text-center text-xs tabular-nums text-muted-foreground">
        {t('pager_position', { index, total })}
      </span>
      <Button
        variant="ghost"
        size="icon-toolbar"
        className="text-muted-foreground hover:text-foreground"
        onClick={onNext ?? undefined}
        disabled={!onNext}
        aria-label={t('pager_next')}
      >
        <ChevronRightIcon className="h-4 w-4" />
      </Button>
    </>
  )
}
