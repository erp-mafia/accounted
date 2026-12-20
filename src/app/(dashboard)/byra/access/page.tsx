import { redirect } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/server'
import { loadByraAccess } from '@/lib/byra/access'
import ByraAccessView from '@/components/byra/ByraAccessView'
import { getDashboardAuthContext } from '../../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Åtkomst. Everyone and everything that reaches the byrå's
 * clients, and what each may do. For the byrå team's owners and admins; a
 * member is told so on the page.
 */
export default async function ByraAccessPage() {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) {
    redirect('/login')
  }

  const data = await loadByraAccess(supabase, createServiceClient(), user.id)
  if (!data) {
    redirect('/')
  }

  return <ByraAccessView data={data} />
}
