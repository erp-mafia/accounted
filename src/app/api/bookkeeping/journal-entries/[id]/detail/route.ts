import { markedOpeningBalanceLeavesOut } from '@/lib/import/opening-balance/existing'
import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getJournalEntryDetail } from '@/lib/bookkeeping/journal-entry-detail'
import { filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'

/** Read the voucher's initial view through one authenticated request. */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.detail',
  async (_request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    const data = await getJournalEntryDetail({ supabase, companyId, userId: user.id, log }, id, { filedVatPeriodsOfDates, openingBalanceLeavesOut: markedOpeningBalanceLeavesOut })
    if (!data) return errorResponseFromCode('JOURNAL_ENTRY_NOT_FOUND', log, { requestId })
    return NextResponse.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
  },
  // Any uuid-shaped id (the same check as every [id] route), not only RFC versions: ids from
  // md5(...)::uuid are valid rows too.
  { uuidParams: { id: 'JOURNAL_ENTRY_NOT_FOUND' } },
)
