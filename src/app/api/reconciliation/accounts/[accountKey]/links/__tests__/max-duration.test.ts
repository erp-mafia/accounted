import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { LINK_EVENT_CONCURRENCY, MAX_LINK_REQUEST_ENTRIES } from '@/lib/reconciliation/limits'

/**
 * Every route that links bank rows to existing verifikat must outlast a full
 * request. Each linked verifikat sends two events after the write
 * (transaction.reconciled and reconciliation.matched), LINK_EVENT_CONCURRENCY
 * at a time, at about the 70 ms an event takes on the batch-match routes
 * (transactions/[id]/match-batch/__tests__/max-duration.test.ts). Without the
 * export a route runs on the platform default of 60 s.
 */
const EVENT_MS = 70
const EVENTS_PER_VERIFIKAT = 2
const PLATFORM_DEFAULT_S = 60

const LINK_ROUTES = [
  'src/app/api/reconciliation/accounts/[accountKey]/links/route.ts',
  'src/app/api/reconciliation/bank/link/route.ts',
  'src/app/api/v1/companies/[companyId]/reconciliation/accounts/[accountKey]/links/route.ts',
  // A staged reconciliation_match links here when it is approved.
  'src/app/api/pending-operations/[id]/commit/route.ts',
  'src/app/api/pending-operations/bulk-commit/route.ts',
  'src/app/api/v1/companies/[companyId]/pending-operations/[id]/approve/route.ts',
]

/** Next.js reads segment config as a literal, so the source carries the value. */
function maxDurationOf(path: string): number {
  const match = readFileSync(join(process.cwd(), path), 'utf8').match(/^export const maxDuration = (\d+)$/m)
  return match ? Number(match[1]) : PLATFORM_DEFAULT_S
}

describe('function budget for linking existing verifikat', () => {
  it.each(LINK_ROUTES)('%s outlasts the events of a request with MAX_LINK_REQUEST_ENTRIES verifikat', (path) => {
    const eventsMs = (MAX_LINK_REQUEST_ENTRIES * EVENTS_PER_VERIFIKAT * EVENT_MS) / LINK_EVENT_CONCURRENCY
    expect(maxDurationOf(path) * 1000).toBeGreaterThanOrEqual(1.5 * eventsMs)
  })
})
