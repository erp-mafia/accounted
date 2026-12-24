import { redirect } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/server'
import { loadTimeInvoicingPage } from '@/lib/byra/time/invoicing/page'
import { TimeInvoicingView } from '@/components/byra/time/invoicing/TimeInvoicingView'
import { getDashboardAuthContext } from '../../../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Fakturera tid. What each client is to be invoiced for the
 * hours worked through a month (`?month=2026-11`; by default the last one with
 * something left to invoice), and what each client pays (`?tab=agreements`). For the byrå team's
 * owners and admins; prices are not for the rest of the team.
 */
export default async function ByraTimeInvoicingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) redirect('/login')
  const { month, tab } = await searchParams
  const data = await loadTimeInvoicingPage(supabase, createServiceClient(), user.id, { month: typeof month === 'string' ? month : null })
  if (!data) redirect('/byra/time')
  return <TimeInvoicingView data={data} startOnAgreements={tab === 'agreements'} />
}
