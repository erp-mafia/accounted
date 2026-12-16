import { redirect } from 'next/navigation'
import { ToBookList } from '@/components/bookkeeping/ToBookList'
import { NextStepList } from '@/components/bookkeeping/NextStepList'
import { isAttGoraListEnabled } from '@/lib/env/att-gora-list-switch'
import { isBookingScreenEnabled } from '@/lib/env/booking-screen-switch'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { isInkorgV2Enabled } from '@/lib/inkorg/flag'
import { getDashboardAuthContext, getDashboardCompanyId, redirectInvoicerOffPage } from '../request-context'

/**
 * /att-bokfora: one list of what waits to be booked (bank rows and the
 * documents Inkommande asks about), per company behind
 * BOOKING_SCREEN_COMPANY_IDS like the booking screen it opens. Outside the
 * rollout the address goes to Hem, where the queues it gathers are. A company
 * on ATT_GORA_LIST_COMPANY_IDS as well sees everything that needs the person
 * here instead, grouped by the next step (NextStepList).
 */
export default async function ToBookRoute() {
  const [{ user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId(), redirectInvoicerOffPage()])
  if (!user) redirect('/login')
  if (!companyId || !isBookingScreenEnabled(companyId)) redirect('/')
  if (isAttGoraListEnabled(companyId)) {
    return <NextStepList inkorgV2Enabled={isInkorgV2Enabled(companyId)} questionsEnabled={isCompanyQuestionsEnabled(companyId)} />
  }
  return <ToBookList inkorgV2Enabled={isInkorgV2Enabled(companyId)} />
}
