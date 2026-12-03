'use client'

import { usePathname } from 'next/navigation'
import { PageHeader } from '@/components/ui/page-header'
import { Skeleton } from '@/components/ui/skeleton'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { cn } from '@/lib/utils'

/**
 * The top bar alone: the fallback for a page whose body has no shape to
 * promise. The bar is the same on every page, so it is never the wrong size.
 */
export function PageBarSkeleton() {
  return (
    <div className="animate-late" aria-busy="true" aria-live="polite">
      <PageHeader title={<Skeleton className="h-4 w-40" />} />
    </div>
  )
}

/**
 * Silhouette of a register page: the title bar with one action, the
 * toolbar, then the borderless table made of the lists' own cells
 * (TableSkeleton). The route fallback for every list that had none. Stil v3:
 * it fades in only after 300ms (animate-late), so a fast navigation never
 * flashes it.
 *
 * A loading.tsx is the fallback for every page below its folder too. `route`
 * names the list itself: on any other path only the bar is drawn, so a record
 * or a form never starts as a list and then jumps.
 */
export function ListPageSkeleton({
  rows = 6,
  toolbar = true,
  route,
}: {
  rows?: number
  /** `near` for the lists that stand 16px under their toolbar instead of 32. */
  toolbar?: boolean | 'near'
  route?: string | string[]
}) {
  const pathname = usePathname()
  if (route && !(Array.isArray(route) ? route : [route]).includes(pathname)) return <PageBarSkeleton />
  return (
    <div className="animate-late space-y-8" aria-busy="true" aria-live="polite">
      <PageHeader title={<Skeleton className="h-4 w-40" />} action={<Skeleton className="h-8 w-32 rounded-md" />} />
      <div className={cn(toolbar === 'near' ? 'space-y-4' : 'space-y-8')}>
        {toolbar && (
          <div className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-8 w-44 rounded-md" />
            <Skeleton className="h-8 w-64 rounded-md" />
            <Skeleton className="ml-auto h-8 w-28 rounded-md" />
          </div>
        )}
        <TableSkeleton rows={rows} />
      </div>
    </div>
  )
}
