import { Skeleton } from '@/components/ui/skeleton'
import { PageHeader } from '@/components/ui/page-header'
import { cn } from '@/lib/utils'

/**
 * `register`: the list on the left and the facts in the 380px column, facts
 * first on a phone (customer, supplier). `document`: who and how much over the
 * same columns, from xl (invoice, supplier invoice). `voucher`: facts and note
 * side by side over the rows. `plain`: sections edge to edge.
 */
type DetailLayout = 'register' | 'document' | 'voucher' | 'plain'

interface DetailPageSkeletonProps {
  layout?: DetailLayout
  /** Three figures over the columns (supplier). */
  figures?: boolean
  className?: string
}

/** A DetailSection with DefRows or list rows, in their own boxes (components/ui/detail-section.tsx). */
function SectionSkeleton({ rows = 3, list = false }: { rows?: number; list?: boolean }) {
  return (
    <div>
      <div className="border-b-hairline pb-2">
        <div className="flex h-4 items-center">
          <Skeleton className="h-3 w-24" />
        </div>
      </div>
      <div className="mt-3">
        {Array.from({ length: rows }, (_, i) =>
          list ? (
            <div key={i} className="flex h-11 items-center justify-between gap-6 border-b-hairline">
              <Skeleton className="h-3.5 w-40" />
              <Skeleton className="h-3.5 w-24" />
            </div>
          ) : (
            <div key={i} className="grid min-h-9 grid-cols-[8rem_1fr] items-center gap-x-6 sm:grid-cols-[10rem_1fr]">
              <Skeleton className="h-3.5 w-20" />
              <Skeleton className="h-3.5 w-32" />
            </div>
          ),
        )}
      </div>
    </div>
  )
}

/**
 * Silhouette of a register/document detail page: the title and its pills sit
 * in the top bar, then the page's own columns of sections. No back link, no
 * cards: the page that follows has neither. Used both as the route-level
 * loading.tsx of the [id] segments and as the client page's own loading
 * state, so the handoff from the RSC fallback to the client fetch is a no-op
 * visually instead of skeleton -> centred spinner -> content (three unrelated
 * layouts on the most-travelled drill-down path).
 */
export function DetailPageSkeleton({ layout = 'plain', figures = false, className }: DetailPageSkeletonProps) {
  return (
    // Stil v3: fades in only after 300ms (animate-late), so a fast load never flashes it.
    <div className={cn('animate-late space-y-8', className)} aria-busy="true" aria-live="polite">
      <PageHeader
        title={<Skeleton className="h-4 w-56" />}
        action={
          <div className="flex gap-2">
            <Skeleton className="h-8 w-28 rounded-md" />
            <Skeleton className="h-8 w-24 rounded-md" />
          </div>
        }
      />
      {figures && (
        <div className="grid gap-6 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i}>
              <div className="flex h-4 items-center">
                <Skeleton className="h-3 w-20" />
              </div>
              <div className="mt-1 flex h-7 items-center">
                <Skeleton className="h-5 w-28" />
              </div>
            </div>
          ))}
        </div>
      )}
      {layout === 'document' && (
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <div>
            <div className="flex h-7 items-center">
              <Skeleton className="h-5 w-48" />
            </div>
            <div className="mt-0.5 flex h-5 items-center">
              <Skeleton className="h-3.5 w-32" />
            </div>
          </div>
          <div className="flex h-9 items-center">
            <Skeleton className="h-7 w-36" />
          </div>
        </div>
      )}
      {layout === 'register' && (
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start lg:gap-x-12">
          <div className="min-w-0 space-y-8 lg:order-2">
            <SectionSkeleton />
            <SectionSkeleton />
          </div>
          <div className="min-w-0 lg:order-1">
            <SectionSkeleton list />
          </div>
        </div>
      )}
      {layout === 'document' && (
        <div className="grid gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1fr)_380px]">
          <SectionSkeleton list />
          <div className="min-w-0 space-y-8">
            <SectionSkeleton rows={5} />
            <SectionSkeleton />
          </div>
        </div>
      )}
      {layout === 'voucher' && (
        <>
          <div className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
            <SectionSkeleton rows={4} />
            <SectionSkeleton rows={1} />
          </div>
          <SectionSkeleton list rows={4} />
        </>
      )}
      {layout === 'plain' && (
        <>
          <SectionSkeleton />
          <SectionSkeleton />
        </>
      )}
    </div>
  )
}
