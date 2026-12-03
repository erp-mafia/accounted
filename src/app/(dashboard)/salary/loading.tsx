import { ListPageSkeleton } from '@/components/common/ListPageSkeleton'

export default function SalaryLoading() {
  return <ListPageSkeleton route="/salary" rows={5} toolbar={false} />
}
