/**
 * An agent that wants to remove a räkenskapsår holding verifikat (re-planning
 * a split first year, say) is refused with FISCAL_PERIOD_DELETE_BLOCKED and
 * finds no tool that resets a year. The refusal says where it is done: the
 * company owner or an admin resets the year with Nollställ in the app.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
import { toToolError } from '../tool-result'

const deleteYear = tools.find((t) => t.name === 'gnubok_delete_fiscal_period')!
const PERIOD_ID = '00000000-0000-4000-8000-000000000401'

describe('gnubok_delete_fiscal_period: a year with verifikat', () => {
  it('refuses with the blockers and says the year is reset with Nollställ in the app', async () => {
    const { supabase, findCall } = createTableMockSupabase({
      'rpc:delete_empty_fiscal_period_preview': {
        data: {
          ok: false,
          code: 'FISCAL_PERIOD_DELETE_BLOCKED',
          blockers: [
            { code: 'has_entries', message_sv: 'Räkenskapsåret har 12 verifikationer eller utkast. Bara ett tomt räkenskapsår kan tas bort.' },
          ],
        },
      },
      pending_operations: { data: { id: 'op-1' } },
    })

    const thrown = await deleteYear
      .execute({ fiscal_period_id: PERIOD_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)
      .then(() => null, (err: unknown) => err)

    const { error } = toToolError(thrown, { toolName: 'gnubok_delete_fiscal_period' })
    expect(error.code).toBe('FISCAL_PERIOD_DELETE_BLOCKED')
    expect(error.retryable).toBe(false)
    expect(error.message_sv).toContain('12 verifikationer')
    expect(error.remediation?.description).toContain('Nollställ')
    expect(error.remediation?.description).toContain('Inställningar > Bokföring och skatt > Räkenskapsår')
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })
})
