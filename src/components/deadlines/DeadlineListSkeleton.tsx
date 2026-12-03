import { Skeleton, LateReveal } from '@/components/ui/skeleton'

/** The type filter, one section head and its rows, in DeadlineList's own boxes. */
export function DeadlineListSkeleton() {
  return (
    <LateReveal className="space-y-6">
      <Skeleton className="h-8 w-64 rounded-lg" />
      <div>
        <div className="mb-1 flex h-4 items-center gap-3 px-1">
          <Skeleton className="h-3 w-16" />
          <div className="h-px flex-1 bg-border/60" />
        </div>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex items-start gap-3 py-3">
            <Skeleton className="mt-0.5 h-7 w-7 shrink-0 rounded-full" />
            <div className="flex h-6 items-center">
              <Skeleton className="h-3.5 w-56" />
            </div>
          </div>
        ))}
      </div>
    </LateReveal>
  )
}
