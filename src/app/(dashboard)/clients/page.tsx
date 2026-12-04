import { redirect } from 'next/navigation'
import Link from 'next/link'
import { getLocale, getTranslations } from 'next-intl/server'
import { ATTN_ACTION_CLASS, AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { switchCampaign, switchDaysLeft } from '@/lib/bank-feed/switch-campaign'
import { hasFullAccess } from '@/lib/byra-billing/access-state'
import { byraBillingConfigured, byraCompanyPriceId, byraPaymentsPossible } from '@/lib/byra-billing/config'
import { byraPriceIdFor, loadByraAccess, teamSubscriptionOpen } from '@/lib/byra-billing/load-access'
import { readTeamSubscription } from '@/lib/stripe/team-subscription'
import { loadByraPrice } from '@/lib/byra-billing/price'
import { byraPriceView, companyOwnPriceView, type ClientsAccessView } from '@/lib/byra-billing/view'
import { fetchClientOverview } from '@/lib/clients/fetch-client-overview'
import { getStripe } from '@/lib/stripe/client'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { formatDateLong, formatKronor } from '@/lib/utils'
import { getDashboardAuthContext } from '../request-context'
import ClientsTable from './ClientsTable'
import NewClientCompanyButton from './NewClientCompanyButton'
import TakeInCompanyButton from './TakeInCompanyButton'

export const dynamic = 'force-dynamic'

const log = createLogger('clients/page')

/**
 * Byrå cockpit: the client list (WL-14). Five urgency-sorted columns per
 * client company; byrå team members only: everyone else is redirected to the
 * dashboard (the API mirrors this with 403). Read-first (WL-09): this page
 * only aggregates; acting on a client happens by jumping in, which switches
 * the active company.
 */
export default async function ClientsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) {
    redirect('/login')
  }

  const overview = await fetchClientOverview(supabase, user.id, { includeAttest: true })
  if (!overview) {
    // Not a byrå team member: the cockpit is byrå-exclusive in v1.
    redirect('/')
  }

  const t = await getTranslations('clients')
  const canCreate = overview.role === 'owner' || overview.role === 'admin'
  // The bank connection switch campaign: the column and the nudges show
  // while it is on. The route behind the nudge checks the caller's write role
  // in each client company.
  const campaign = switchCampaign()
  const bankSwitchCampaign = campaign.on ? { deadline: campaign.deadline, passed: switchDaysLeft(campaign.deadline) < 0 } : null

  // Who pays for each client's full access (lib/byra-billing), where byrå
  // billing is on. The overview above checked the byrå membership; the
  // service client reads the team's grants and subscription for it.
  // Best-effort, like the bank switch column: a failed read leaves the
  // column out rather than failing the client list.
  const locale = await getLocale()
  // Read wherever a byrå may already pay (Stripe set up), so a subscription
  // stays reachable if the byrå price is taken away; the column, which
  // sells, only where byrå billing is on.
  let access: ClientsAccessView | null = null
  let subscriptionOpen = false
  if (byraPaymentsPossible()) {
    try {
      const service = createServiceClient()
      // While byrå billing is off, one read of the mirror decides: no
      // subscription to reach, nothing more is read.
      const reachable = byraBillingConfigured() || teamSubscriptionOpen(await readTeamSubscription(service, overview.team.id))
      const overviewAccess = reachable
        ? await loadByraAccess(service, overview.team.id, overview.clients.map((c) => c.companyId))
        : null
      if (overviewAccess) {
        // An open-ended agreement has nothing to choose: no column, no price to ask Stripe for.
        const priceId = byraPriceIdFor(overviewAccess.subscriptionRow)
        const agreement = overviewAccess.licence.kind === 'agreement'
        const price = agreement || !priceId ? null : await loadByraPrice(getStripe(), priceId)
        // A company that pays itself is sold today's byrå price, which a byrå
        // on an older price of its own does not pay (client-price.ts).
        const ownPriceId = byraCompanyPriceId()
        const ownPrice = agreement || !ownPriceId ? null : ownPriceId === priceId ? price : await loadByraPrice(getStripe(), ownPriceId)
        subscriptionOpen = teamSubscriptionOpen(overviewAccess.subscriptionRow)
        access = {
          licence: overviewAccess.licence,
          companies: Object.fromEntries(overviewAccess.companies),
          paidCount: overviewAccess.paidCount,
          subscriptionLive:
            overviewAccess.subscription?.row.status === 'active' || overviewAccess.subscription?.row.status === 'trialing',
          price: byraPriceView(price, overviewAccess.paidCount),
          companyPrice: companyOwnPriceView(ownPrice),
          canManage: canCreate,
        }
      }
    } catch (error) {
      log.warn('client access read failed: the access column is left out', { error: error instanceof Error ? error.message : String(error) })
    }
  }
  const showAccess = access !== null && byraBillingConfigured() && access.licence.kind !== 'agreement'
  // Under an agreement too, while the byrå still has a subscription of its
  // own to see and stop, behind on a payment included.
  const showBillingLink = canCreate && access !== null && (showAccess || subscriptionOpen)
  const fullCount = access ? Object.values(access.companies).filter((c) => hasFullAccess(c.state, access.licence)).length : 0
  const paidAmount =
    access?.price && access.paidCount > 0
      ? t(access.price.interval === 'year' ? 'per_year' : 'per_month', { amount: formatKronor(access.price.totalNowOre / 100) })
      : null
  const paidReturn = (await searchParams).access === 'paid'

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        action={
          <div className="flex items-center gap-2">
            <Button size="toolbar" variant="ghost" className="text-muted-foreground" asChild>
              <Link href="/clients/access">{t('access_link')}</Link>
            </Button>
            {showBillingLink && (
              <Button size="toolbar" variant="ghost" className="text-muted-foreground" asChild>
                <Link href="/clients/billing">{t('billing_link')}</Link>
              </Button>
            )}
            {canCreate && <TakeInCompanyButton />}
            {canCreate && <NewClientCompanyButton />}
          </div>
        }
      />
      {showAccess && access && (
        <div className="space-y-2">
          {/* One attention line at a time: back from Stripe, the card line; then the test's end. */}
          {paidReturn ? (
            <AttnLine tone="info">{t('access_paid_return')}</AttnLine>
          ) : access.licence.kind === 'test' ? (
            <AttnLine>{t('access_test_notice', { date: formatDateLong(access.licence.endsAt, locale) })}</AttnLine>
          ) : (
            overview.clients.length > 0 && (
              <p className="text-[13px] text-muted-foreground">
                {t('access_summary', { full: fullCount, total: overview.clients.length })}
                {paidAmount && <>, {t('access_summary_paid', { count: access.paidCount, amount: paidAmount })}</>}
                {canCreate && (
                  <>
                    {' '}
                    <Link href="/clients/billing" className={ATTN_ACTION_CLASS}>
                      {t('billing_link')}
                    </Link>
                  </>
                )}
              </p>
            )
          )}
        </div>
      )}
      <ClientsTable
        clients={overview.clients}
        bankSwitchCampaign={bankSwitchCampaign}
        canEditClientNumber={canCreate}
        canCreate={canCreate}
        access={showAccess ? access : null}
      />
    </div>
  )
}
