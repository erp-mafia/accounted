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
import { readClientSort } from '@/lib/clients/aggregate'
import { fetchClientOverview } from '@/lib/clients/fetch-client-overview'
import { hasFormerKycClients, loadLatestAnswerByCompany, loadLatestKycByCompany } from '@/lib/clients/kyc'
import { CLIENTS_KYC_PARAM } from '@/lib/clients/kyc-fields'
import { loadClientConnectCells } from '@/lib/clients/connect-link/overview'
import { listTakeInCandidates, takeInNotice } from '@/lib/clients/take-in'
import { getStripe } from '@/lib/stripe/client'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { formatDateLong, formatKronor } from '@/lib/utils'
import type { UserUiState } from '@/types'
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

  // The person's chosen order for the list (ui_state.client_sort), read
  // beside the overview so the first paint is already in that order. A failed
  // read leaves the urgency order.
  const [overview, { data: preferences }] = await Promise.all([
    fetchClientOverview(supabase, user.id, { includeAttest: true }),
    supabase.from('user_preferences').select('ui_state').eq('user_id', user.id).maybeSingle(),
  ])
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

  // The companies the byrå person works in that sit outside the client list,
  // for the notice above it: the take-in route's read behind the same gate
  // (owner or admin, service client). Started now, so it runs beside the
  // access reads below. Best-effort: a failed read leaves the notice out.
  const takeInRead = canCreate
    ? listTakeInCandidates(createServiceClient(), { userId: user.id, teamId: overview.team.id })
        .then(takeInNotice)
        .catch((error: unknown) => {
          log.warn('take-in candidates read failed: the notice is left out', { error: error instanceof Error ? error.message : String(error) })
          return null
        })
    : Promise.resolve(null)

  // The kundkännedom record in force per client, on the person's session (RLS
  // leaves out the clients they do not reach). Best-effort like the columns
  // below: a failed read, or the table not there yet, leaves the column out.
  const kycRead = loadLatestKycByCompany(
    supabase,
    overview.team.id,
    overview.clients.map((c) => c.companyId),
  ).catch((error: unknown) => {
    log.warn('customer due diligence read failed: the column is left out', { error: error instanceof Error ? error.message : String(error) })
    return null
  })

  // Which clients have answered on their connect link, for the assessments
  // that wait. Best-effort: a failed read leaves the column as it would be
  // without links.
  const answeredRead = loadLatestAnswerByCompany(
    supabase,
    overview.team.id,
    overview.clients.map((c) => c.companyId),
  ).catch((error: unknown) => {
    log.warn('client link answers read failed: the waiting assessments are left out', { error: error instanceof Error ? error.message : String(error) })
    return {}
  })

  // The Kopplat column: per client, the bank, Skatteverket and Kivra, and
  // the latest client connect link. Best-effort like the columns above: a
  // failed read, or the table not there yet, leaves the column out.
  const connectRead = loadClientConnectCells(
    supabase,
    createServiceClient(),
    overview.clients.map((c) => c.companyId),
  ).catch((error: unknown) => {
    log.warn('client connections read failed: the column is left out', { error: error instanceof Error ? error.message : String(error) })
    return null
  })

  // Whether the team has a record of a former client (left the team or
  // deleted), for the link to Tidigare klienter: one row at most, on the
  // person's session, which reaches such records for owners and admins only.
  // Best-effort: a failed read leaves the link out.
  const formerRead = canCreate
    ? hasFormerKycClients(supabase, overview.team.id).catch((error: unknown) => {
        log.warn('former clients read failed: the link is left out', { error: error instanceof Error ? error.message : String(error) })
        return false
      })
    : Promise.resolve(false)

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
  const params = await searchParams
  const paidReturn = params.access === 'paid'
  const takeIn = await takeInRead
  const kyc = await kycRead
  const kycAnswered = await answeredRead
  const connect = await connectRead
  const hasFormer = await formerRead
  const accessShown = showAccess ? access : null

  // One attention line at a time: back from Stripe, the card line; then the
  // companies outside the client list; then the test's end. With none of them
  // the list says how many assessments wait (ClientsTable).
  const attention =
    accessShown && paidReturn ? (
      <AttnLine tone="info">{t('access_paid_return')}</AttnLine>
    ) : takeIn ? (
      <TakeInCompanyButton
        notice={{
          text: takeIn.soonestTrialEndsAt
            ? t('take_in_notice_trial', { count: takeIn.count, date: formatDateLong(takeIn.soonestTrialEndsAt, locale) })
            : t('take_in_notice', { count: takeIn.count }),
          action: t('take_in_notice_action', { count: takeIn.count }),
        }}
      />
    ) : accessShown?.licence.kind === 'test' ? (
      <AttnLine>{t('access_test_notice', { date: formatDateLong(accessShown.licence.endsAt, locale) })}</AttnLine>
    ) : null
  const summary = accessShown && !paidReturn && accessShown.licence.kind !== 'test' && overview.clients.length > 0 ? accessShown : null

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
            {hasFormer && (
              <Button size="toolbar" variant="ghost" asChild>
                <Link href="/clients/former">{t('former_link')}</Link>
              </Button>
            )}
            {canCreate && <TakeInCompanyButton />}
            {canCreate && <NewClientCompanyButton />}
          </div>
        }
      />
      {(attention || summary) && (
        <div className="space-y-2">
          {attention}
          {summary && (
            <p className="text-[13px] text-muted-foreground">
              {t('access_summary', { full: fullCount, total: overview.clients.length })}
              {paidAmount && <>, {t('access_summary_paid', { count: summary.paidCount, amount: paidAmount })}</>}
              {canCreate && (
                <>
                  {' '}
                  <Link href="/clients/billing" className={ATTN_ACTION_CLASS}>
                    {t('billing_link')}
                  </Link>
                </>
              )}
            </p>
          )}
        </div>
      )}
      <ClientsTable
        clients={overview.clients}
        bankSwitchCampaign={bankSwitchCampaign}
        canEditClientNumber={canCreate}
        canCreate={canCreate}
        access={showAccess ? access : null}
        kyc={kyc}
        kycAnswered={kycAnswered}
        kycOpen={overview.clients.find((c) => c.companyId === params[CLIENTS_KYC_PARAM])?.companyId ?? null}
        attentionTaken={attention !== null}
        connect={connect}
        initialSort={readClientSort((preferences?.ui_state as UserUiState | null | undefined)?.client_sort)}
      />
    </div>
  )
}
