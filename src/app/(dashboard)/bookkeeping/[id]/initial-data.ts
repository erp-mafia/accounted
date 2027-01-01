import { markedOpeningBalanceLeavesOut } from '@/lib/import/opening-balance/existing'
import 'server-only'

import { isUuid } from '@/lib/invariants/uuid'
import { getDashboardAuthContext, getDashboardCompanyId } from '../../request-context'
import { getJournalEntryDetail } from '@/lib/bookkeeping/journal-entry-detail'
import { filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'
import { createLogger } from '@/lib/logger'

const log = createLogger('bookkeeping.journal_entry.initial')

/** Start alongside the dashboard layout, before client JavaScript is loaded. */
export async function getInitialJournalEntryDetail(id: string) {
  if (!isUuid(id)) return undefined
  try {
    const [{ supabase, user }, companyId] = await Promise.all([
      getDashboardAuthContext(), getDashboardCompanyId(),
    ])
    if (!user || !companyId) return undefined
    const data = await getJournalEntryDetail({ supabase, companyId, userId: user.id, log }, id, { filedVatPeriodsOfDates, openingBalanceLeavesOut: markedOpeningBalanceLeavesOut })
    return data ? { companyId, data } : undefined
  } catch (error) {
    // Preserve the client error/retry path if the initial read is unavailable.
    log.warn('Initial voucher read unavailable', error)
    return undefined
  }
}
