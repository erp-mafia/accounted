import { notFound } from 'next/navigation'
import { getDashboardCompanyId } from '../../request-context'
import { commitmentsEnabledFor } from '@/lib/env/commitments-switch'
import { GroupMap } from '@/components/commitments/GroupMap'

/** /bolaget/koncern: the group map, the Koncern row of Företaget. 404 for a company outside the Bolaget rollout. */
export default async function GroupMapPage() {
  const companyId = await getDashboardCompanyId()
  if (!companyId || !commitmentsEnabledFor(companyId)) notFound()
  return <GroupMap />
}
