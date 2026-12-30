import { describe, it, expect, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import { skatteverketExtension } from '../index'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * GET /skattekonto/transaktioner, what it reads: the reads that do not need
 * each other go out together, and a list that cannot be read is an error,
 * never an empty one.
 */

const ROW = {
  id: 'row-1',
  transaktionsdatum: '2026-11-03',
  forfallodatum: null,
  transaktionstext: 'Intäktsränta',
  belopp_skatteverket: 12,
  status: 'booked',
  is_ignored: false,
  journal_entry_id: null,
}
const SETTINGS = { entity_type: 'aktiebolag', skattekonto_in_books: true, employer_registered: false }

const FIRST: Record<string, TableMockResult> = {
  skattekonto_transactions: { data: [ROW] },
  company_settings: { data: SETTINGS },
  'rpc:company_skattekonto_account': { data: '1630' },
}
const SECOND: Record<string, TableMockResult> = {
  'rpc:get_entries_with_account_lines': { data: [] },
  skattekonto_rules: { data: [] },
  'rpc:account_ib_floor': { data: { floor_date: '2026-09-01', amount: 0, entry_ids: ['ib-1'] } },
}

/** Answers that come only when every one of them has been asked for: read in a row, the first never answers. */
function onlyTogether(answers: Record<string, TableMockResult>): Record<string, TableMockResolver> {
  const waitedFor = new Set(Object.keys(answers))
  let release = () => {}
  const allAsked = new Promise<void>((resolve) => (release = resolve))
  return Object.fromEntries(
    Object.entries(answers).map(([key, answer]) => [
      key,
      async () => {
        waitedFor.delete(key)
        if (waitedFor.size === 0) release()
        await allAsked
        return answer
      },
    ]),
  )
}

async function list(tables: Record<string, TableMockResult | TableMockResolver>) {
  const { supabase, findCall, findCalls } = createTableMockSupabase(tables)
  const route = skatteverketExtension.apiRoutes?.find(
    (r) => r.method === 'GET' && r.path === '/skattekonto/transaktioner',
  )
  if (!route) throw new Error('list route not registered')
  const context = {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req_test',
    supabase,
    emit: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
  } as unknown as ExtensionContext
  const res = await route.handler(
    new Request('http://localhost/api/extensions/ext/skatteverket/skattekonto/transaktioner'),
    context,
  )
  return { status: res.status, body: await res.json(), findCall, findCalls }
}

describe('GET /skattekonto/transaktioner: its reads', () => {
  it('asks at once for what does not wait for anything else', async () => {
    const { status, body } = await list({ ...onlyTogether(FIRST), ...onlyTogether(SECOND) })

    expect(status).toBe(200)
    expect(body.data.booked.map((r: { id: string }) => r.id)).toEqual(['row-1'])
    expect(body.data.opening_balance_date).toBe('2026-09-01')
  })

  it('puts on each open row the verifikat it may match and the booking it would get, on the company\'s own account', async () => {
    const onEquity = {
      id: 'je-1', voucher_series: 'A', voucher_number: 7, entry_date: '2026-11-02', description: 'Ränta', status: 'posted', reverses_id: null,
      lines: [
        { id: 'l-1', account_number: '2012', debit_amount: 12, credit_amount: 0 },
        { id: 'l-2', account_number: '8314', debit_amount: 0, credit_amount: 12 },
      ],
    }
    const rule = { id: 'r-1', company_id: null, priority: 1, pattern: 'intäktsränta', company_type: 'all', counter_account: '8314', label: 'Ränta', active: true }
    const { body, findCall, findCalls } = await list({
      ...FIRST,
      ...SECOND,
      skattekonto_transactions: (calls) =>
        // The rows already linked to a verifikat: none.
        calls.some((c) => c.method === 'in' && c.args[0] === 'journal_entry_id')
          ? { data: [] }
          : { data: [ROW, { ...ROW, id: 'row-2', belopp_skatteverket: 99 }] },
      'rpc:company_skattekonto_account': { data: '2012' },
      'rpc:get_entries_with_account_lines': { data: [onEquity] },
      skattekonto_rules: { data: [rule] },
    })

    const rows = body.data.booked.map((r: { id: string; match_suggestion: { journal_entry_id: string } | null; booking_suggestion: { account: string } | null }) => [
      r.id, r.match_suggestion?.journal_entry_id ?? null, r.booking_suggestion?.account ?? null,
    ])
    expect(rows).toEqual([['row-1', 'je-1', '8314'], ['row-2', null, '8314']])
    expect(body.data.skattekonto_account).toBe('2012')
    // Resolved once, and every read uses it.
    expect(findCalls('rpc:company_skattekonto_account', 'rpc')).toHaveLength(1)
    expect(findCall('rpc:get_entries_with_account_lines', 'rpc')?.[0]).toMatchObject({ p_accounts: ['2012'] })
    expect(findCall('rpc:account_ib_floor', 'rpc')?.[0]).toMatchObject({ p_account_number: '2012' })
  })

  it('reads Skatteverket\'s rows only: a Kronofogden-only row is in no list', async () => {
    const { body, findCalls } = await list({ ...FIRST, ...SECOND })

    expect(findCalls('skattekonto_transactions', 'in')).toContainEqual(['status', ['booked', 'upcoming']])
    expect(body.data.booked.map((r: { id: string }) => r.id)).toEqual(['row-1'])
  })

  it.each(['skattekonto_transactions', 'rpc:company_skattekonto_account'])('answers 500 when %s cannot be read', async (read) => {
    const { status, body } = await list({ ...FIRST, ...SECOND, [read]: { error: { message: 'statement timeout' } } })

    expect(status).toBe(500)
    // The page shows it as it is: the database's words are for the log.
    expect(body.error).toMatch(/Kunde inte läsa skattekontots konto|Ett oväntat fel uppstod/)
    expect(body.error).not.toContain('statement timeout')
    expect(body.data).toBeUndefined()
  })
})
