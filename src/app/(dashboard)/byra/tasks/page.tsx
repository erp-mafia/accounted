import { redirect } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/server'
import { loadByraTasksPage } from '@/lib/byra/tasks/load'
import { loadLastHours } from '@/lib/byra/time/last-hours'
import ByraTasksView from '@/components/byra/ByraTasksView'
import { getDashboardAuthContext } from '../../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Uppgifter (#4152). The firm's recurring tasks per client,
 * computed for the week in the URL (`?week=` any day of it, this week by
 * default). Byrå team members only, like the rest of the cockpit; what each
 * member sees follows the clients they reach.
 */
export default async function ByraTasksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) {
    redirect('/login')
  }

  const params = await searchParams
  const week = typeof params.week === 'string' ? params.week : null
  const data = await loadByraTasksPage(supabase, createServiceClient(), user.id, { week })
  if (!data) {
    redirect('/')
  }

  const lastHours = await loadLastHours(supabase, data.team.id, user.id)
  return <ByraTasksView data={data} lastHours={lastHours} />
}
