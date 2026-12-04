/**
 * An unfinished SIE import holds every read of the books a machine door makes
 * (withSIEExternalReport): a v1 door by its operation id (any reports.* one,
 * or one on the list), an MCP tool by its name. An operation in the registry
 * is one read served through both, so the two are held alike. The
 * two-dimension result, its lines and budget against actual were held on v1
 * and read freely over MCP.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { withSIEExternalReport } from '@/lib/import/sie-period-read'
import { ALL_OPERATIONS } from '../registry'

/** Whether the door named `operation` waits for an unfinished import: the database refuses its lease. */
async function held(operation: string): Promise<boolean> {
  const supabase = {
    rpc: async () => ({ data: null, error: { code: '55000', message: 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad' } }),
  }
  return withSIEExternalReport(supabase as unknown as SupabaseClient, 'company-1', operation, async () => 'read').then(
    () => false,
    () => true,
  )
}

describe('the SIE import hold of an operation served over v1 and MCP', () => {
  it('holds its MCP tool exactly when it holds its v1 door', async () => {
    const disagree: string[] = []
    for (const op of ALL_OPERATIONS) {
      if (!op.http || !op.mcp) continue
      const [v1, mcp] = await Promise.all([held(op.id), held(op.mcp.name)])
      if (v1 !== mcp) disagree.push(`${op.id} (v1 ${v1 ? 'held' : 'not held'}) / ${op.mcp.name} (MCP ${mcp ? 'held' : 'not held'})`)
    }
    expect(disagree).toEqual([])
  })
})
