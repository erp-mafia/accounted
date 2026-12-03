import { DataListLoading } from '@/components/ui/data-list'
import { PageHeader } from '@/components/ui/page-header'
import { Skeleton } from '@/components/ui/skeleton'

export default function PendingLoading() {
  return (
    <div className="space-y-8">
      {/* Title (24px) + conditional "Godkänn alla" action (pill) */}
      <PageHeader title={<Skeleton className="h-4 w-40" />} action={<Skeleton className="h-8 w-36 rounded-md" />} />

      {/* The headline: how many proposals wait (text-xl, one 28px line). */}
      <div className="flex h-7 items-center">
        <Skeleton className="h-5 w-64 max-w-full" />
      </div>

      {/* Toolbar: segmented tabs + source picker */}
      <div className="flex flex-wrap items-center gap-2">
        <Skeleton className="h-8 w-44 rounded-md" />
        <Skeleton className="h-8 w-28 rounded-md" />
      </div>

      {/* The rows the list itself draws while it loads. */}
      <DataListLoading />
    </div>
  )
}
