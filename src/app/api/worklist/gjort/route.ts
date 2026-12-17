import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { isAttGoraListEnabled } from '@/lib/env/att-gora-list-switch'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { readGjortPage } from '@/lib/worklist/gjort'

/**
 * GET /api/worklist/gjort: one page of Gjort, everything that was handled
 * for the active company, newest first (lib/worklist/gjort.ts).
 *
 * Query: cursor, the next_cursor of the page before; a cursor that does not
 * decode starts the list over.
 *
 * Response: { data: { rows, next_cursor } }. Outside the switch
 * (lib/env/att-gora-list-switch.ts, the one list's switch) the page is empty: Gjort then lists the
 * decided proposals from GET /api/pending-operations, as before. Where the
 * inflow sorter is on (lib/env/inflow-sorter-switch.ts) its links and the
 * letters marked Klar are rows too.
 */
const GjortQuerySchema = z.object({
  cursor: z.string().max(400).optional(),
})

export const GET = withRouteContext('worklist.gjort', async (request, { supabase, companyId, user }) => {
  const query = validateQuery(request, GjortQuerySchema)
  if (!query.success) return query.response
  if (!isAttGoraListEnabled(companyId)) return NextResponse.json({ data: { rows: [], next_cursor: null } })
  const data = await readGjortPage(supabase, companyId, user.id, { cursor: query.data.cursor ?? null, sorter: isInflowSorterEnabled(companyId) })
  return NextResponse.json({ data })
})
