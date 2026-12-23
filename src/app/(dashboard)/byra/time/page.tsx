import { redirect } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/server'
import { loadByraTimePage } from '@/lib/byra/time/load'
import ByraTimeView from '@/components/byra/ByraTimeView'
import { getDashboardAuthContext } from '../../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Tid. The hours the firm's team works, one week at a time
 * (`?week=` any day of it, this week by default): the person's own, and for
 * an owner or admin the team's sums. Byrå team members only, like the rest
 * of the cockpit.
 */
export default async function ByraTimePage({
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
  const data = await loadByraTimePage(supabase, createServiceClient(), user.id, { week })
  if (!data) {
    redirect('/')
  }

  // A week is a page of its own: rows added and text half typed stay with the week they were for.
  return <ByraTimeView key={data.weekStart} data={data} />
}
