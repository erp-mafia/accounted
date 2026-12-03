import { ListPageSkeleton } from '@/components/common/ListPageSkeleton'

export default function InvoicesLoading() {
  return <ListPageSkeleton route={['/invoices', '/quotes']} />
}
