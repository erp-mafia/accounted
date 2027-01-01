import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { PageHeader } from '@/components/ui/page-header'
import { EmptyByraClients } from '@/components/ui/empty-state'
import { ByraDeadlines } from '@/components/byra/ByraDeadlines'
import { fetchClientOverview } from '@/lib/clients/fetch-client-overview'
import { managesByra } from '@/lib/byra/access-model'
import { getDashboardAuthContext } from '../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit home (Hem): the general overview the lean sidebar opens on.
 * Aggregates the same client-overview data as /clients into a glance:
 * how many clients need someone (which leads to the client list), and the
 * nearest deadline per client, each opening its client. Byrå team members
 * only, like the rest of the cockpit.
 */
export default async function ByraHomePage() {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) {
    redirect('/login')
  }

  const overview = await fetchClientOverview(supabase, user.id)
  if (!overview) {
    redirect('/')
  }

  const t = await getTranslations('byra')
  const tClients = await getTranslations('clients')

  const clients = overview.clients
  if (clients.length === 0) {
    // No clients yet: the way to the first one, not a line of zeros.
    return (
      <div className="space-y-8">
        <PageHeader title={overview.team.name || t('home_title')} />
        <EmptyByraClients
          canCreate={managesByra(overview.teamRole)}
          description={t('home_empty_description')}
        />
      </div>
    )
  }
  const needsAction = clients.filter((c) => c.unbookedCount > 0 || c.inboxCount > 0).length
  const urgentDeadlines = clients.filter(
    (c) => c.nextDeadline && c.nextDeadline.urgency !== 'upcoming',
  ).length

  // One row per client with an open deadline, most urgent first.
  const urgencyRank = { overdue: 0, action_needed: 1, upcoming: 2 } as const
  const deadlineRows = clients
    .filter((c) => c.nextDeadline)
    .sort((a, b) => {
      const rank = urgencyRank[a.nextDeadline!.urgency] - urgencyRank[b.nextDeadline!.urgency]
      if (rank !== 0) return rank
      return a.nextDeadline!.dueDate.localeCompare(b.nextDeadline!.dueDate)
    })
    .map((c) => ({ companyId: c.companyId, name: c.name, deadline: c.nextDeadline! }))

  return (
    <div className="space-y-8">
      <PageHeader title={overview.team.name || t('home_title')} />

      {/* One line from the counts, where a strip of number cards stood: what waits first, in the strong ink. */}
      <p className="text-base text-muted-foreground">
        <Link
          href="/clients"
          className="font-medium text-strong underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:decoration-foreground/60"
        >
          {needsAction === clients.length && clients.length > 1
            ? t('home_summary_attention_all', { total: clients.length })
            : t('home_summary_attention', { count: needsAction, total: clients.length })}
        </Link>
        {' · '}
        {t('home_summary_deadlines', { count: urgentDeadlines })}
      </p>

      <section className="space-y-4">
        <h2 className="text-xs font-medium text-muted-foreground">
          {t('deadlines_title')}
        </h2>
        {deadlineRows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('deadlines_empty')}</p>
        ) : (
          <ByraDeadlines rows={deadlineRows} />
        )}
      </section>
    </div>
  )
}
