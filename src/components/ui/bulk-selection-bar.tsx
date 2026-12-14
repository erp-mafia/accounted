'use client'

import { useCallback, type ReactNode, type Ref } from 'react'
import { publishPageBottomBarHeight } from '@/components/ui/fab-clearance'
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
 * The bar is as wide as its content and wraps only when that is wider than
 * where it may go, so nothing sits off screen behind a sideways scroll. Below
 * md (a phone) the actions are one group after the count: a bar that does not
 * fit the screen moves the group under the count and wraps it within the bar.
 * From md up the group is `display: contents` and the bar may be as wide as
 * the page beside the nav (the bar is centred on the page): a bar that fits
 * there is the one row it always was, a wider one wraps its items within it.
 * A bar that wraps is taller than the corner buttons' lift allows for, so the
 * bar publishes its height while it is shown (fab-clearance.ts).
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
  const ref = useCallback(
    (bar: HTMLDivElement | null) => {
      assignRef(barRef, bar)
      if (!bar) return
      const unpublish = publishPageBottomBarHeight(bar)
      return () => {
        unpublish()
        assignRef(barRef, null)
      }
    },
    [barRef],
  )
  const count = selection.selectedIds.size
  if (count === 0) return null
  return (
    <FloatingBulkBar ref={ref} className="w-max flex-wrap md:max-w-[calc(100vw-var(--nav-w))]">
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

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') ref(value)
  else if (ref) ref.current = value
}
