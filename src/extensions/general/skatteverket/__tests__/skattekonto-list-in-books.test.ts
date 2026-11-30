import { describe, it, expect, vi } from 'vitest'
import { createPagedMockSupabase } from '@/tests/helpers'
import { skatteverketExtension } from '../index'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * GET /skattekonto/transaktioner says whether the company runs its
 * skattekonto in the books (in_books). An enskild firma that keeps it outside
 * still sees its rows, as they stand at Skatteverket, with nothing proposed
 * for them and no opening balance read: no row is work.
 */

function findRoute() {
  const route = skatteverketExtension.apiRoutes?.find(
    (r) => r.method === 'GET' && r.path === '/skattekonto/transaktioner',
  )
  if (!route) throw new Error('list route not registered')
  return route
}

function context(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req_test',
    supabase,
    emit: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
  } as unknown as ExtensionContext
}

const row = (id: string, transaktionsdatum: string, transaktionstext: string, belopp: number) => ({
  id,
  transaktionsdatum,
  forfallodatum: null,
  ranteberakningsdatum: null,
  transaktionstext,
  belopp_skatteverket: belopp,
  status: 'booked',
  is_ignored: false,
  journal_entry_id: null,
})

const ROWS = [row('salary-tax', '2026-08-01', 'Avdragen skatt', 41250), row('moms', '2026-06-15', 'Moms jan 2025 - dec 2025', 8720)]

async function list(settings: Record<string, unknown>) {
  const { supabase, findCalls } = createPagedMockSupabase({
    company_settings: [{ employer_registered: false, pays_salaries: false, ...settings }],
    skattekonto_transactions: ROWS,
    'rpc:account_ib_floor': [{ floor_date: '2026-01-01', amount: 0, entry_ids: [] }],
  })
  const res = await findRoute().handler(
    new Request('http://localhost/api/extensions/ext/skatteverket/skattekonto/transaktioner'),
    context(supabase),
  )
  const body = (await res.json()) as {
    data: {
      booked: Array<{ id: string; booking_suggestion?: unknown; match_suggestion?: unknown }>
      opening_balance_date: string | null
      in_books: boolean
    }
  }
  return { res, body, findCalls }
}

describe('GET /skattekonto/transaktioner: in_books', () => {
  it('says in_books false for an enskild firma that keeps its skattekonto outside the books, and proposes nothing', async () => {
    const { res, body, findCalls } = await list({ entity_type: 'enskild_firma', skattekonto_in_books: false })
    expect(res.status).toBe(200)
    expect(body.data.in_books).toBe(false)
    expect(body.data.booked.map((r) => r.id).sort()).toEqual(['moms', 'salary-tax'])
    expect(body.data.booked.every((r) => r.booking_suggestion === undefined && r.match_suggestion === undefined)).toBe(true)
    expect(body.data.opening_balance_date).toBeNull()
    expect(findCalls('rpc:account_ib_floor', 'rpc')).toEqual([])
  })

  it('says in_books true for an aktiebolag, whatever is stored', async () => {
    const { body } = await list({ entity_type: 'aktiebolag', skattekonto_in_books: false })
    expect(body.data.in_books).toBe(true)
  })

  it('says in_books true for an enskild firma that never chose', async () => {
    const { body } = await list({ entity_type: 'enskild_firma' })
    expect(body.data.in_books).toBe(true)
    expect(body.data.opening_balance_date).toBe('2026-01-01')
  })
})
