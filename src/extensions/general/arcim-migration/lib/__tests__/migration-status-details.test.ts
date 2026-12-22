import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { MigrationResourceCounts, ProviderMigrationJob } from '@/lib/providers/migration-contract'
import { readMigrationExtraDetails, SKIPPED_LIMIT } from '../migration-status-details'

/**
 * The migration status is read again while the page polls it. The skipped
 * records it lists are bounded like the changes: one read never decrypts
 * every skipped snapshot of a large job.
 */

type Call = [string, unknown[]]

function recordingSupabase() {
  const queries: Call[][] = []
  const supabase = {
    from(table: string) {
      const calls: Call[] = [['from', [table]]]
      queries.push(calls)
      const builder: Record<string, unknown> = {
        then: (resolve: (value: { data: unknown[]; error: null }) => unknown) => resolve({ data: [], error: null }),
      }
      for (const method of ['select', 'eq', 'neq', 'not', 'or', 'order', 'limit', 'range']) {
        builder[method] = (...args: unknown[]) => { calls.push([method, args]); return builder }
      }
      return builder
    },
  }
  return { supabase: supabase as unknown as SupabaseClient, queries }
}

const job = { id: 'job-1', provider: 'bokio', account_key: 'acct' } as unknown as ProviderMigrationJob
const counts = [{ resource: 'salesInvoices', skipped: 2000 }] as unknown as MigrationResourceCounts[]

describe('readMigrationExtraDetails', () => {
  it('reads at most SKIPPED_LIMIT skipped records in one bounded query', async () => {
    const { supabase, queries } = recordingSupabase()
    await readMigrationExtraDetails(supabase, 'company-1', job, counts)

    const skippedReads = queries.filter((calls) => calls.some(([m, args]) => m === 'eq' && args[0] === 'state' && args[1] === 'skipped'))
    expect(skippedReads).toHaveLength(1)
    expect(skippedReads[0]).toContainEqual(['limit', [SKIPPED_LIMIT]])
    expect(skippedReads[0].some(([m]) => m === 'range')).toBe(false)
  })

  it('does not read skipped records when no resource skipped any', async () => {
    const { supabase, queries } = recordingSupabase()
    await readMigrationExtraDetails(supabase, 'company-1', job, [{ resource: 'salesInvoices', skipped: 0 }] as unknown as MigrationResourceCounts[])
    expect(queries.filter((calls) => calls.some(([m, args]) => m === 'eq' && args[1] === 'skipped'))).toHaveLength(0)
  })
})
