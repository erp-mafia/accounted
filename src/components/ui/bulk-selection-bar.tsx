'use client'

import type { ReactNode, Ref } from 'react'
import { FloatingBulkBar } from '@/components/ui/floating-bulk-bar'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import type { BulkSelection } from '@/lib/hooks/use-bulk-selection'

interface BulkSelectionBarProps {
  selection: BulkSelection
  /** How many rows a select-all would pick (the visible selectable rows). */
  selectableCount: number
  /** The noun after the count, e.g. "fakturor valda". */
  countLabel: string
  /**
   * What the selection comes to, e.g. "21 223 kr", shown after the count.
   * Masked in session replays like the list's own amounts.
   */
  amountLabel?: string
  /**
   * "Markera alla (N)": shown while something visible is still unpicked.
   * Leave it out for a list whose select-all lives elsewhere.
   */
  selectAllLabel?: string
  clearLabel: string
  /** A bulk action is running: the select links wait for it. */
  busy?: boolean
  /** The list's own actions, between the count and the select links. */
  children: ReactNode
  /** The bar itself, for a panel that opens above it (AnchoredPanel). */
  barRef?: Ref<HTMLDivElement>
}

/**
 * The bulk bar of a list on useBulkSelection: the pruned count, the list's
 * actions, "Markera alla" while there is more to pick, and "Rensa". Renders
 * nothing while nothing is selected.
 *
 * Below md (a phone) the actions are one group after the count. A bar that
 * fits stays one row; one that does not moves the group under the count and
 * wraps it within the bar (as wide as its content, at most the screen), so
 * nothing sits off screen behind a sideways scroll. From md up the group is
 * `display: contents` and the bar is the one row it always was.
 */
export function BulkSelectionBar({
  selection,
  selectableCount,
  countLabel,
  amountLabel,
  selectAllLabel,
  clearLabel,
  busy = false,
  children,
  barRef,
}: BulkSelectionBarProps) {
  const count = selection.selectedIds.size
  if (count === 0) return null
  return (
    <FloatingBulkBar ref={barRef} className="max-md:w-max max-md:flex-wrap">
      <span className="whitespace-nowrap">
        <strong className="font-semibold tabular-nums">{count}</strong> {countLabel}
        {amountLabel && (
          <>
            <span aria-hidden="true" className="text-muted-foreground"> · </span>
            <strong className="rr-mask font-semibold tabular-nums">{amountLabel}</strong>
          </>
        )}
      </span>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 max-md:whitespace-normal md:contents">
        {children}
        {/* Hidden when everything visible is picked: "Markera alla" would do nothing. */}
        {selectAllLabel && selectableCount > 0 && !selection.allSelected && (
          <button type="button" className={QUIET_LINK_CLASS} onClick={selection.selectAll} disabled={busy}>
            {selectAllLabel}
          </button>
        )}
        <button type="button" className={QUIET_LINK_CLASS} onClick={selection.clear} disabled={busy}>
          {clearLabel}
        </button>
      </div>
    </FloatingBulkBar>
  )
}
