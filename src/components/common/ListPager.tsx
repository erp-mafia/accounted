'use client'

import { Button } from '@/components/ui/button'

/**
 * The footer of a list paged on the server: "from-to of total" and the
 * previous and next buttons. Nothing when the whole list fits on one page.
 * The caller words the range (its own pagination message) and the buttons.
 */
export function ListPager({
  page,
  pageSize,
  total,
  onPageChange,
  rangeLabel,
  previousLabel,
  nextLabel,
}: {
  /** The page shown, from 0. */
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  rangeLabel: (range: { from: number; to: number; total: number }) => string
  previousLabel: string
  nextLabel: string
}) {
  if (total <= pageSize) return null
  const range = { from: page * pageSize + 1, to: Math.min((page + 1) * pageSize, total), total }
  return (
    <div className="mt-4 flex items-center justify-between text-xs text-muted-foreground">
      <span>{rangeLabel(range)}</span>
      <div className="flex gap-2">
        <Button variant="outline" disabled={page === 0} onClick={() => onPageChange(page - 1)}>
          {previousLabel}
        </Button>
        <Button variant="outline" disabled={(page + 1) * pageSize >= total} onClick={() => onPageChange(page + 1)}>
          {nextLabel}
        </Button>
      </div>
    </div>
  )
}
