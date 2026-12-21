import { redirect } from 'next/navigation'
import { getLocale, getTranslations } from 'next-intl/server'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState } from '@/components/ui/empty-state'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import { hasFullAccess } from '@/lib/byra-billing/access-state'
import { clientsAccessView, loadByraStripeView } from '@/lib/byra-billing/billing-page'
import { byraPriceIdFor, loadByraAccess, teamSubscriptionOpen } from '@/lib/byra-billing/load-access'
import { byraChoosesAccess, readByraBillingPageOpen } from '@/lib/byra-billing/page-open'
import { BYRA_SETTINGS_HREF } from '@/lib/navigation/settings-sections'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { byraPriceIsFlat, byraTotalOre, byraUnitOreAt, loadByraPrice } from '@/lib/byra-billing/price'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { getStripe } from '@/lib/stripe/client'
import { createServiceClient } from '@/lib/supabase/server'
import { chunk, cn, formatDate, formatDateLong, formatKronor } from '@/lib/utils'
import { getDashboardAuthContext } from '../../request-context'
import { ChangeCardButton } from './ByraBillingActions'
import { BillingClients, type BillingClientRow } from './BillingClients'

export const dynamic = 'force-dynamic'

/**
 * The byrå's settings, Betalning: what the byrå pays for its client companies
 * (lib/byra-billing): the monthly total, the card it is charged on, each
 * client with who pays for its full access and the choice (the companies the
 * byrå pays for can be switched off), and the byrå's receipts. Owners and
 * admins only (every other byrå person is sent to the byrå's first settings
 * page); with nothing to pay for yet the page says so in one sentence
 * (readByraBillingPageOpen). The settings top bar names the page. Stripe
 * Checkout returns here with ?access=paid (lib/byra-billing/page-open.ts).
 */
export default async function ByraBillingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) redirect('/login')
  const membership = await getByraMembership(supabase, user.id)
  if (!membership) redirect('/')
  if (membership.role === 'member') redirect(BYRA_SETTINGS_HREF)

  const t = await getTranslations('clients')
  const service = createServiceClient()
  // Nothing to pay for here yet: byrå payments are not possible on this
  // installation, an open-ended agreement covers the byrå (paid outside the
  // app), or the byrå price is taken away, and the byrå has no subscription
  // of its own to see and stop (behind on a payment included). The page says
  // so in place, decided by the small read before anything heavier is read.
  if (!(await readByraBillingPageOpen(service, membership.teamId))) {
    return <EmptyState title={t('billing_nothing_yet')} />
  }
  const locale = await getLocale()

  const companies = await fetchAllRows<{ id: string; name: string }>(({ from, to }) =>
    service
      .from('companies')
      .select('id, name')
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const ids = companies.map((c) => c.id)
  // Read in slices: a byrå with many clients would pass the URL's length and
  // the rows one read answers.
  const settingsRows: Array<{ company_id: string; company_name: string | null }> = []
  for (const slice of chunk(ids, ID_READ_CHUNK)) {
    const { data, error } = await service.from('company_settings').select('company_id, company_name').in('company_id', slice)
    if (error) throw new Error(`company_settings read failed: ${error.message}`)
    settingsRows.push(...((data ?? []) as typeof settingsRows))
  }
  const displayName = new Map(companies.map((c) => [c.id, c.name]))
  for (const row of settingsRows) {
    if (row.company_name?.trim()) displayName.set(row.company_id, row.company_name.trim())
  }
  const byName = (a: string, b: string) => (displayName.get(a) ?? '').localeCompare(displayName.get(b) ?? '', 'sv')

  const access = await loadByraAccess(service, membership.teamId, ids)
  const subscriptionOpen = teamSubscriptionOpen(access.subscriptionRow)
  const priceId = byraPriceIdFor(access.subscriptionRow)
  const [price, stripeView] = await Promise.all([
    priceId ? loadByraPrice(getStripe(), priceId) : Promise.resolve(null),
    loadByraStripeView(getStripe(), access.subscriptionRow),
  ])
  // Where the byrå chooses who pays, every client is listed with the choice;
  // under an agreement only a subscription of its own is left to see.
  const chooses = byraChoosesAccess(access.licence)
  const accessView = chooses ? await clientsAccessView(getStripe(), access, { price, priceId }, true) : null
  const paidReturn = (await searchParams).access === 'paid'

  const idsIn = (kind: string) => ids.filter((id) => access.companies.get(id)?.state.kind === kind).sort(byName)
  // What the subscription charges for: every company the byrå chose to pay
  // for, also one that has started to pay itself (marked in its row, so the
  // byrå can stop paying twice).
  // Listed while the subscription has not ended, a failed payment included:
  // the byrå sees what it is charged for and can stop it.
  const paid = subscriptionOpen ? ids.filter((id) => access.companies.get(id)?.payer === 'byra').sort(byName) : []
  const paidSet = new Set(paid)
  const paying = idsIn('company').filter((id) => !paidSet.has(id))
  const requested = idsIn('requested')
  const free = idsIn('free').filter((id) => !paidSet.has(id))
  const names = (list: string[]) => list.map((id) => displayName.get(id) ?? '').join(', ')
  const clientRow = (id: string): BillingClientRow => ({
    companyId: id,
    name: displayName.get(id) ?? '',
    paid: paidSet.has(id),
    since: access.companies.get(id)?.chosenAt ?? null,
    alsoPaysItself: paidSet.has(id) && access.companies.get(id)?.state.kind === 'company',
  })
  const clientRows = accessView ? [...ids].sort(byName).map(clientRow) : paid.map(clientRow)
  const fullCount = ids.filter((id) => {
    const state = access.companies.get(id)?.state
    return state ? hasFullAccess(state, access.licence) : false
  }).length

  const row = access.subscriptionRow
  const status = row?.status ?? null
  const per = (ore: number) =>
    t(price?.interval === 'year' ? 'per_year' : 'per_month', { amount: formatKronor(ore / 100) })
  const total = price ? per(byraTotalOre(price, paid.length)) : null
  const periodEnd = row?.current_period_end ?? null
  const summary =
    status === 'past_due' || status === 'unpaid'
      ? t('billing_summary_due', { count: paid.length })
      : periodEnd && status === 'trialing'
        ? t('billing_summary_first', { count: paid.length, date: formatDateLong(periodEnd, locale) })
        : periodEnd && status === 'active'
          ? t('billing_summary_next', { count: paid.length, date: formatDateLong(periodEnd, locale) })
          : null

  return (
    <div className="space-y-8">
      {paidReturn && <AttnLine tone="info">{t('access_paid_return')}</AttnLine>}
      {stripeView.failed && <AttnLine>{t('billing_stripe_failed')}</AttnLine>}

      {paid.length === 0 ? (
        !accessView && <EmptyState title={t('billing_empty')} />
      ) : (
        <section className="space-y-1">
          <p className="text-[13px] text-muted-foreground">{t('billing_pays')}</p>
          {total ? (
            <p className="font-display text-2xl text-strong">{total}</p>
          ) : (
            <p className="text-[13px] text-muted-foreground">{t('access_price_unknown')}</p>
          )}
          {summary && <p className="text-[13px] text-muted-foreground">{summary}</p>}
          {price && byraPriceIsFlat(price) && (
            <p className="text-[13px] text-muted-foreground">{t('billing_per_company', { amount: per(byraUnitOreAt(price, paid.length)) })}</p>
          )}
        </section>
      )}

      {row?.stripe_customer_id && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y-hairline py-3 text-[13px]">
          <span className="w-24 text-muted-foreground">{t('billing_card')}</span>
          {stripeView.card ? (
            <span className="tabular-nums text-foreground">
              <span className="capitalize">{stripeView.card.brand}</span> •••• {stripeView.card.last4}
              <span className="ml-3 text-muted-foreground">
                {t('billing_card_expires', {
                  date: `${String(stripeView.card.expMonth).padStart(2, '0')}/${String(stripeView.card.expYear).slice(-2)}`,
                })}
              </span>
            </span>
          ) : (
            <span className="text-muted-foreground">{t('billing_no_card')}</span>
          )}
          <span className="ml-auto">
            <ChangeCardButton />
          </span>
        </div>
      )}

      {clientRows.length > 0 && (
        <section className="space-y-3">
          <div className="space-y-1">
            <h2 className="text-[13px] font-medium text-strong">{accessView ? t('title') : t('billing_companies')}</h2>
            {accessView && <p className="text-[13px] text-muted-foreground">{t('access_summary', { full: fullCount, total: ids.length })}</p>}
          </div>
          <BillingClients rows={clientRows} access={accessView} />
        </section>
      )}

      {!accessView && (paying.length > 0 || requested.length > 0 || free.length > 0) && (
        <div className="space-y-1 text-[13px] text-muted-foreground">
          {paying.length > 0 && <p>{t('billing_others_company', { names: names(paying) })}</p>}
          {requested.length > 0 && <p>{t('billing_others_requested', { names: names(requested) })}</p>}
          {free.length > 0 && <p>{t('billing_others_free', { names: names(free) })}</p>}
        </div>
      )}

      {row?.stripe_customer_id && !stripeView.failed && (
        <section className="space-y-3">
          <h2 className="text-[13px] font-medium text-strong">{t('billing_receipts')}</h2>
          {stripeView.receipts.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t('billing_no_receipts')}</p>
          ) : (
            <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('billing_col_date')}</th>
                    <th className={TH_CLASS}>{t('billing_col_number')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('billing_col_amount')}</th>
                    <th className={TH_CLASS}>{t('billing_col_status')}</th>
                    <th className={TH_CLASS}>
                      <span className="sr-only">{t('billing_pdf')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {stripeView.receipts.map((receipt) => (
                    <tr key={receipt.id}>
                      <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(receipt.createdAt)}</td>
                      <td className={cn(TD_CLASS, 'tabular-nums text-muted-foreground')}>{receipt.number ?? '-'}</td>
                      <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{formatKronor(receipt.totalOre / 100)}</td>
                      <td className={cn(TD_CLASS, receipt.status === 'paid' ? 'text-muted-foreground' : 'text-attn')}>
                        {receipt.status === 'paid'
                          ? t('billing_status_paid')
                          : receipt.status === 'void'
                            ? t('billing_status_void')
                            : receipt.status === 'open'
                              ? t('billing_status_open')
                              : t('billing_status_uncollectible')}
                      </td>
                      <td className={cn(TD_CLASS, 'text-right')}>
                        {receipt.pdfUrl && (
                          <a
                            href={receipt.pdfUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={t('billing_pdf_aria', { number: receipt.number ?? '' })}
                            className="text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
                          >
                            {t('billing_pdf')}
                          </a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
