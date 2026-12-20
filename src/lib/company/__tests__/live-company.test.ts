import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { liveCompanyIds, ofLiveCompanies } from '../live-company'

// What the database answers is tested in tests/tool-pg/archived-company-sweeps.tool.test.ts.
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

describe('liveCompanyIds', () => {
  it('asks once per company id, only for the unarchived, and answers the ones it got back', async () => {
    const mock = createTableMockSupabase({ companies: { data: [{ id: A }] } })
    expect(await liveCompanyIds(mock.supabase as unknown as SupabaseClient, [A, B, A, 'typo'])).toEqual(new Set([A]))
    expect(mock.findCalls('companies', 'in')).toEqual([['id', [A, B]]])
    expect(mock.findCalls('companies', 'is')).toEqual([['archived_at', null]])
  })

  it('keeps the order it was asked in, whatever order the rows come in', async () => {
    const mock = createTableMockSupabase({ companies: { data: [{ id: A }, { id: B }] } })
    expect([...(await liveCompanyIds(mock.supabase as unknown as SupabaseClient, [B, A]))]).toEqual([B, A])
  })

  it('throws when the companies cannot be read: a company that could not be checked is not live', async () => {
    const mock = createTableMockSupabase({ companies: { data: null, error: { message: 'timeout' } } })
    await expect(liveCompanyIds(mock.supabase as unknown as SupabaseClient, [A])).rejects.toThrow('live companies read failed: timeout')
  })
})

describe('ofLiveCompanies', () => {
  it('filters on the joined company and hands the query back', () => {
    const calls: unknown[][] = []
    const query = {
      is(...args: unknown[]) {
        calls.push(args)
        return this
      },
    }
    expect(ofLiveCompanies(query)).toBe(query)
    expect(calls).toEqual([['companies.archived_at', null]])
  })
})
