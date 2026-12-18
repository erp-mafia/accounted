import { redirect } from 'next/navigation'
import { ToBookList } from '@/components/bookkeeping/ToBookList'
import { isBookingScreenEnabled } from '@/lib/env/booking-screen-switch'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { isInkorgV2Enabled } from '@/lib/inkorg/flag'
import { DECISION_INBOX_PATH } from '@/lib/worklist/decision-inbox-address'
import { getDashboardAuthContext, getDashboardCompanyId, redirectInvoicerOffPage } from '../request-context'

/**
 * /att-bokfora: one list of what waits to be booked (bank rows and the
 * documents Inkommande asks about), per company behind
 * BOOKING_SCREEN_COMPANY_IDS like the booking screen it opens. Outside the
 * rollout the address goes to Hem, where the queues it gathers are. A company
 * where the decision inbox is switched on (isDecisionInboxEnabled) has what
 * waits to be booked in Inkorg, with everything else that needs the person:
 * the address leads there.
 */
export default async function ToBookRoute() {
  const [{ user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId(), redirectInvoicerOffPage()])
  if (!user) redirect('/login')
  if (!companyId || !isBookingScreenEnabled(companyId)) redirect('/')
  if (isDecisionInboxEnabled(companyId)) redirect(DECISION_INBOX_PATH)
  return <ToBookList inkorgV2Enabled={isInkorgV2Enabled(companyId)} />
}
