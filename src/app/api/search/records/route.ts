import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { RecordSearchQuerySchema } from '@/lib/api/schemas'
import { searchRecords } from '@/lib/navigation/record-search'

/**
 * GET /api/search/records?q=&kinds=&period=: the records the command palette
 * lists under its pages as the person types: verifikat, customer and supplier
 * invoices, customers and suppliers of the active company that the needle
 * names (lib/navigation/record-search.ts). Read-only; at most a handful of
 * hits. The needle is never logged, only which kinds failed.
 */
export const GET = withRouteContext('search.records', async (request, { supabase, companyId, log }) => {
  const query = validateQuery(request, RecordSearchQuerySchema, { log, operation: 'search.records' })
  if (!query.success) return query.response
  const { q, kinds, period } = query.data

  const { hits, failed } = await searchRecords(supabase, companyId, { q, kinds, periodId: period ?? null })
  for (const { kind, error } of failed) log.warn('record search read failed', error, { kind })

  return NextResponse.json({ data: hits })
})
