import { DeadlineListSkeleton } from '@/components/deadlines/DeadlineListSkeleton'
import { PageHeader } from '@/components/ui/page-header'
import { Skeleton } from '@/components/ui/skeleton'

export default function DeadlinesLoading() {
  return (
    <div className="space-y-8">
      <PageHeader title={<Skeleton className="h-4 w-44" />} />
      <DeadlineListSkeleton />
    </div>
  )
}
