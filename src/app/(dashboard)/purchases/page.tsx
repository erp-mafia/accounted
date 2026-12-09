import { redirect } from 'next/navigation'
import { PurchaseList } from '@/components/bookkeeping/PurchaseList'
import { getDashboardAuthContext, redirectInvoicerOffPage } from '../request-context'

/**
 * /purchases: Alla inköp, every purchase the books hold for the year, the
 * Inköp area's first row (lib/bookkeeping/purchase-list.ts).
 */
export default async function PurchasesRoute() {
  const [{ user }] = await Promise.all([getDashboardAuthContext(), redirectInvoicerOffPage()])
  if (!user) redirect('/login')
  return <PurchaseList />
}
