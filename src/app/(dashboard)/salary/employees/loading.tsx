import { ListPageSkeleton } from '@/components/common/ListPageSkeleton'

export default function Loading() {
  return <ListPageSkeleton route="/salary/employees" toolbar={false} />
}
