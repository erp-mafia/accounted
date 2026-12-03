import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

export interface SkeletonColumn {
  /** The bar's width: the length the column's values usually have ("w-20"). */
  bar: string
  /** The cell's own classes, as the real column's: "w-full", "hidden sm:table-cell". */
  cell?: string
  /** A column whose values are set to the right (an amount). */
  right?: boolean
}

const REGISTER_COLUMNS: readonly SkeletonColumn[] = [
  { bar: 'w-48', cell: 'w-full' },
  { bar: 'w-20', cell: 'hidden sm:table-cell', right: true },
  { bar: 'w-16', right: true },
]

/**
 * A list table that is still loading: the table itself, head and rows, with
 * bars for text. It is built from the cells the lists are built from
 * (TH_CLASS, TD_CLASS) and not from boxes of the same height, so the rows
 * that replace it land where it stood: a hairline is half a pixel, rounded
 * differently per screen, and boxes drifted a little more with every row.
 * Invisible for the first 300ms (LateReveal), like every skeleton.
 */
export function TableSkeleton({
  rows = 6,
  columns = REGISTER_COLUMNS,
  lineClassName = 'h-5',
  band = false,
  className,
  label,
}: {
  rows?: number
  columns?: readonly SkeletonColumn[]
  /** The height of what a cell holds: a list whose rows carry a 24px control says "h-6". */
  lineClassName?: string
  /** The list opens on a group's band row (a chart of accounts' "Klass 1"). */
  band?: boolean
  className?: string
  /** Names the wait for a screen reader ("Hämtar begäranden"). */
  label?: string
}) {
  return (
    <LateReveal
      className={cn(LIST_BLEED_CLASS, 'overflow-x-auto', className)}
      {...(label ? { role: 'status', 'aria-label': label } : {})}
    >
      <table className="w-full border-collapse text-[13px]" aria-hidden="true">
        <thead>
          <tr>
            {columns.map((column, i) => (
              <th key={i} className={cn(TH_CLASS, column.cell)}>
                <Skeleton className={cn('h-3 w-12', column.right && 'ml-auto')} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {band && (
            <tr>
              <td colSpan={columns.length} className="border-b-hairline p-0">
                <span className="flex items-center bg-muted/40 px-3 py-[7px]">
                  <Skeleton className="h-4 w-32" />
                </span>
              </td>
            </tr>
          )}
          {Array.from({ length: rows }, (_, row) => (
            <tr key={row}>
              {columns.map((column, i) => (
                <td key={i} className={cn(TD_CLASS, column.cell)}>
                  <span className={cn('flex items-center', lineClassName)}>
                    <Skeleton className={cn('h-3.5 max-w-full', column.bar, column.right && 'ml-auto')} />
                  </span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </LateReveal>
  )
}
