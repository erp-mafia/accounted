import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import OnboardingBackdrop from '@/components/onboarding/OnboardingBackdrop'
import OnboardingJourney from '@/components/onboarding/journey/OnboardingJourney'
import { isScbConfigured } from '@/lib/parties/scb/config'
import { ANNUAL_CLIENT_PARAM, readAnnualClientParam } from '@/lib/clients/annual-client'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { managesByra } from '@/lib/byra/access-model'

export const dynamic = 'force-dynamic'

/**
 * Client company creation from the byrå cockpit (WL-15): exactly today's
 * creation journey (company form, fiscal year, voucher series defaults), but
 * bound EXPLICITLY to the byrå team so the new company lands under the byrå
 * (companies.team_id = byrå team), the team sync grants the whole byrå
 * access, and the trial-suppression trigger keys on the byrå binding.
 *
 * Server-gated to byrå team owner/admin (creation is a commercial act: +1 on
 * the byrå's invoice). The create_company_with_owner RPC enforces the same
 * gate in the database, so a member cannot bypass this page via PostgREST.
 */
export default async function NewClientCompanyPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    redirect('/login')
  }

  const membership = await getByraMembership(supabase, user.id)
  if (!membership) {
    redirect('/')
  }
  if (!managesByra(membership.teamRole)) {
    redirect('/clients')
  }

  // The client type chosen in the dialog before the journey (NewClientCompanyDialog).
  const annualClient = readAnnualClientParam((await searchParams)[ANNUAL_CLIENT_PARAM])

  return (
    <div className="min-h-screen bg-background">
      <OnboardingBackdrop />
      <OnboardingJourney userId={user.id} teamId={membership.teamId} mode="add" companySearchEnabled={isScbConfigured()} annualClient={annualClient} />
    </div>
  )
}
