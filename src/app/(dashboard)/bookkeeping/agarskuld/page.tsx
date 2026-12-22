import { OwnerDebt } from '@/components/owner-debt/OwnerDebt'
import { isSaneDateString } from '@/lib/invariants/iso-date'

/**
 * /bookkeeping/agarskuld: the company's debt to its owner and the kontoförd
 * ränta on it (lib/owner-debt). ?through=YYYY-MM-DD opens on that credit date
 * (the payroll cycle's link for the month's interest).
 */
export default async function OwnerDebtPage({ searchParams }: { searchParams: Promise<{ through?: string | string[] }> }) {
  const { through } = await searchParams
  const day = typeof through === 'string' && isSaneDateString(through) ? through : null
  return <OwnerDebt initialThrough={day} />
}
