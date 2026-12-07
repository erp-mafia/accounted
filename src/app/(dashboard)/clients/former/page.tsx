import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { loadFormerKycClients } from '@/lib/clients/kyc'
import { createServiceClient } from '@/lib/supabase/server'
import { getDashboardAuthContext } from '../../request-context'
import FormerClientsTable from './FormerClientsTable'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Tidigare klienter, the companies the byrå made kundkännedom of
 * that left its team or were deleted by their owner, each with its records
 * read only. The records are kept for five years after the relationship ended
 * (Lag 2017:630 5 kap. 3 §). Owners and admins only, as the table's RLS reads
 * a former client's records for them alone; everyone else is sent back to
 * Klienter. A failed read throws to the error boundary's Försök igen.
 */
export default async function FormerClientsPage() {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) redirect('/login')
  const membership = await getByraMembership(supabase, user.id)
  if (!membership) redirect('/')
  if (membership.role === 'member') redirect('/clients')

  const [t, former] = await Promise.all([
    getTranslations('clients'),
    loadFormerKycClients(supabase, createServiceClient(), membership.teamId),
  ])

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('former_title')}
        parent={{ label: t('title'), href: '/clients' }}
        help={<HelpPopover>{t('former_help')}</HelpPopover>}
      />
      <FormerClientsTable clients={former} />
    </div>
  )
}
