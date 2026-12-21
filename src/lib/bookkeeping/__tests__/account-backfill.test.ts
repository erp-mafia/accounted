import { describe, it, expect, vi } from 'vitest'
import { backfillStandardBASAccounts, seedStandardBASAccounts } from '../account-backfill'

/**
 * Flexible supabase mock: every chain method returns the chain; awaiting it
 * resolves the queued result for that table+operation. Inserts are captured.
 */
function createMockSupabase(opts: {
  existingRows?: { account_number: string; is_active?: boolean }[]
  insertError?: { code?: string; message: string } | null
  /** Accounts a concurrent request inserts between the read and the write: skipped, and not answered. */
  concurrent?: string[]
}) {
  const inserts: unknown[] = []
  const makeChain = (result: { data?: unknown; error?: unknown }) => {
    const chain: Record<string, unknown> = {}
    const handler: ProxyHandler<object> = {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve({ data: result.data ?? null, error: result.error ?? null })
        }
        return (..._args: unknown[]) => new Proxy(chain, handler)
      },
    }
    return new Proxy(chain, handler)
  }

  const supabase = {
    from: vi.fn().mockImplementation(() => {
      const base: Record<string, unknown> = {
        select: () => makeChain({ data: opts.existingRows ?? [] }),
        upsert: (rows: Array<{ account_number: string }>, options: unknown) => {
          inserts.push(rows)
          expect(options).toEqual({ onConflict: 'company_id,account_number', ignoreDuplicates: true })
          return makeChain({
            data: opts.insertError ? null : rows.filter((r) => !opts.concurrent?.includes(r.account_number)),
            error: opts.insertError ?? null,
          })
        },
      }
      return base
    }),
  }
  return { supabase, inserts }
}

describe('backfillStandardBASAccounts', () => {
  it('seeds a standard BAS account with full reference metadata', async () => {
    const { supabase, inserts } = createMockSupabase({ existingRows: [] })

    const result = await backfillStandardBASAccounts(
      supabase as never, 'company-1', 'user-1', ['3740'],
    )

    expect(result).toEqual(['3740'])
    expect(inserts).toHaveLength(1)
    const rows = inserts[0] as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      company_id: 'company-1',
      user_id: 'user-1',
      account_number: '3740',
      account_name: 'Öres- och kronutjämning',
      account_class: 3,
      account_group: '37',
      is_active: true,
      is_system_account: false,
      plan_type: 'full_bas',
    })
  })

  it('skips numbers that are not standard BAS accounts', async () => {
    const { supabase, inserts } = createMockSupabase({ existingRows: [] })

    const result = await backfillStandardBASAccounts(
      supabase as never, 'company-1', 'user-1', ['9999'],
    )

    expect(result).toEqual([])
    expect(inserts).toHaveLength(0)
  })

  it('never resurrects an existing (deactivated) account', async () => {
    // The caller saw 3740 as missing because it is INACTIVE: deactivation is
    // a deliberate user choice, so the backfill must not touch the row.
    const { supabase, inserts } = createMockSupabase({
      existingRows: [{ account_number: '3740', is_active: false }],
    })

    const result = await backfillStandardBASAccounts(
      supabase as never, 'company-1', 'user-1', ['3740'],
    )

    expect(result).toEqual([])
    expect(inserts).toHaveLength(0)
  })

  it('answers an account a concurrent request added after the caller read the chart as present', async () => {
    // The caller read 2099 and 8999 as missing; another booking added both
    // before the read here. They are active, so nobody deactivated them.
    const { supabase, inserts } = createMockSupabase({
      existingRows: [
        { account_number: '2099', is_active: true },
        { account_number: '8999', is_active: true },
      ],
    })

    expect(await seedStandardBASAccounts(supabase as never, 'company-1', 'user-1', ['2099', '8999'])).toEqual({
      present: ['2099', '8999'],
      added: [],
      failed: [],
    })
    expect(inserts).toHaveLength(0)
  })

  it('answers all of them when a concurrent request added one and this call adds the other', async () => {
    const { supabase, inserts } = createMockSupabase({
      existingRows: [{ account_number: '2099', is_active: true }],
    })

    expect(await seedStandardBASAccounts(supabase as never, 'company-1', 'user-1', ['2099', '8999'])).toEqual({
      present: ['2099', '8999'],
      added: ['8999'],
      failed: [],
    })
    expect((inserts[0] as Record<string, unknown>[]).map((r) => r.account_number)).toEqual(['8999'])
  })

  it('adds the others when a concurrent request adds one of the accounts first', async () => {
    const { supabase } = createMockSupabase({ existingRows: [], concurrent: ['3740'] })

    expect(await seedStandardBASAccounts(supabase as never, 'company-1', 'user-1', ['3740', '6580'])).toEqual({
      present: ['3740', '6580'],
      added: ['6580'],
      failed: [],
    })
  })

  it('adds them in one order, whatever order the lines name them in', async () => {
    // Two bookings adding the same accounts the other way round would each
    // wait for the other, and Postgres refuses one of them (40P01).
    const { supabase, inserts } = createMockSupabase({ existingRows: [] })

    await backfillStandardBASAccounts(supabase as never, 'company-1', 'user-1', ['6580', '2893', '3740'])

    expect((inserts[0] as Record<string, unknown>[]).map((r) => r.account_number)).toEqual(['2893', '3740', '6580'])
  })

  it('returns [] when the insert is refused', async () => {
    const { supabase } = createMockSupabase({
      existingRows: [],
      insertError: { code: '42501', message: 'permission denied' },
    })

    const result = await backfillStandardBASAccounts(
      supabase as never, 'company-1', 'user-1', ['3740'],
    )

    expect(result).toEqual([])
  })

  it('seeds only the missing standard accounts from a mixed list', async () => {
    const { supabase, inserts } = createMockSupabase({
      existingRows: [{ account_number: '6580', is_active: false }],
    })

    const result = await backfillStandardBASAccounts(
      supabase as never, 'company-1', 'user-1', ['3740', '6580', 'XYZ1'],
    )

    expect(result).toEqual(['3740'])
    const rows = inserts[0] as Record<string, unknown>[]
    expect(rows.map((r) => r.account_number)).toEqual(['3740'])
  })
})
