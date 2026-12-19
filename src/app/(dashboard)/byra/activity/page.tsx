import { redirect } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/server'
import { loadByraActivity } from '@/lib/byra/activity'
import ByraActivityView from '@/components/byra/ByraActivityView'
import { getDashboardAuthContext } from '../../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Aktivitet. What happened at every client the person
 * reaches, one line per event: booked, waiting for approval, or stopped,
 * with who did it and the person it acted for. Byrå team members only, like
 * the rest of the cockpit.
 */
export default async function ByraActivityPage() {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) {
    redirect('/login')
  }

  const data = await loadByraActivity(supabase, createServiceClient(), user.id)
  if (!data) {
    redirect('/')
  }

  return <ByraActivityView data={data} />
}
