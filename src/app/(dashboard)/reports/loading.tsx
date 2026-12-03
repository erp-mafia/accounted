import { PageBarSkeleton } from '@/components/common/ListPageSkeleton'

/** Every report has its own body, and this is the fallback for all of them: only the bar is the same. */
export default function ReportsLoading() {
  return <PageBarSkeleton />
}
