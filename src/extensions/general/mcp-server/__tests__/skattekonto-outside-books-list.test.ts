import { describe, it, expect, vi } from 'vitest'
import { createPagedMockSupabase } from '@/tests/helpers'
import { skatteverketExtension } from '@/extensions/general/skatteverket'
import type { ExtensionContext } from '@/lib/extensions/types'
import { tools } from '../server'

/**
 * An enskild firma that keeps its skattekonto outside the books: an agent
 * reads the rows the Skattekonto page shows the user, and nothing more. The
 * tool and the page's own route run for real over the same stored rows, so
 * the page is the judge of what the tool lists.
 */

const COMPANY = 'company-1'
const FETCHED_AT = '2026-08-20T04:00:00.000Z'

const row = (id: string, transaktionsdatum: string, transaktionstext: string, belopp: number, overrides = {}) => ({
  id,
  transaktionsdatum,
  forfallodatum: null,
  ranteberakningsdatum: null,
  transaktionstext,
  belopp_skatteverket: belopp,
  status: 'booked',
  is_ignored: false,
  journal_entry_id: null,
  suggested_journal_entry_id: null,
  ...overrides,
})

const ROWS = [
  row('prelim', '2026-08-12', 'Debiterad preliminärskatt', -4100),
  row('moms', '2026-08-12', 'Moms april 2026 - juni 2026', -8720, { suggested_journal_entry_id: 'entry-1' }),
  row('paid', '2026-08-13', 'Inbetalning bokförd 260812', 12820),
  row('next', '2026-09-14', 'Debiterad preliminärskatt', -4100, { status: 'upcoming', forfallodatum: '2099-09-14' }),
]

function seeded() {
  const { supabase } = createPagedMockSupabase({
    company_settings: [{ entity_type: 'enskild_firma', skattekonto_in_books: false }],
    skattekonto_transactions: ROWS,
    extension_data: [{ value: { saldo: { saldoSkatteverket: 0 }, fetchedAt: FETCHED_AT } }],
    journal_entries: [
      { id: 'entry-1', status: 'posted', entry_date: '2026-08-12', voucher_series: 'A', voucher_number: 1, description: 'Moms' },
    ],
  })
  return supabase
}

interface PageRow {
  id: string
  transaktionstext: string
  belopp_skatteverket: number
}

interface PageRows {
  booked: PageRow[]
  overdue: PageRow[]
  upcoming: PageRow[]
}

async function pageRows(): Promise<PageRows> {
  const route = skatteverketExtension.apiRoutes?.find((r) => r.method === 'GET' && r.path === '/skattekonto/transaktioner')
  if (!route) throw new Error('list route not registered')
  const res = await route.handler(
    new Request('http://localhost/api/extensions/ext/skatteverket/skattekonto/transaktioner'),
    {
      userId: 'user-1',
      companyId: COMPANY,
      extensionId: 'skatteverket',
      requestId: 'req_test',
      supabase: seeded(),
      emit: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
      settings: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
    } as unknown as ExtensionContext,
  )
  return ((await res.json()) as { data: PageRows }).data
}

interface Listing {
  items: Array<{ item_id: string; bucket: string; description: string; amount: number; actions: string[]; proposal?: unknown }>
  total_count: number
  outside_books: { fetched_at: string | null; note: string }
}

const list = (args: Record<string, unknown> = {}) => {
  const tool = tools.find((t) => t.name === 'gnubok_list_reconciliation_items')
  if (!tool) throw new Error('tool not registered')
  return tool.execute({ account_key: 'skattekonto', ...args }, COMPANY, 'user-1', seeded() as never) as Promise<Listing>
}

const facts = (rows: PageRow[]) => rows.map((r) => [r.id, r.transaktionstext, r.belopp_skatteverket]).sort()

describe('gnubok_list_reconciliation_items for a skattekonto kept outside the books', () => {
  it('lists exactly the rows the Skattekonto page shows, carried out and to come', async () => {
    const [page, listed] = await Promise.all([pageRows(), list()])
    const inBucket = (bucket: string) =>
      listed.items.filter((i) => i.bucket === bucket).map((i) => [i.item_id, i.description, i.amount]).sort()

    expect(page.booked).toHaveLength(3)
    expect(inBucket('unmatched_external')).toEqual(facts(page.booked))
    expect(inBucket('upcoming')).toEqual(facts([...page.overdue, ...page.upcoming]))
    expect(listed.total_count).toBe(ROWS.length)
  })

  it('offers nothing to do on any row, not even where a match was suggested before the choice', async () => {
    const listed = await list()
    expect(listed.items.every((i) => i.actions.length === 0 && i.proposal === undefined)).toBe(true)
    expect(listed.outside_books).toMatchObject({ fetched_at: FETCHED_AT, note: expect.stringMatching(/for reading only/) })
    expect((await list({ bucket: 'proposed' })).items).toEqual([])
  })

  it('answers the question it is for: did the payment arrive, and which charge was moms', async () => {
    const { items } = await list({ date_from: '2026-08-01', date_to: '2026-08-31' })
    expect(items.filter((i) => i.amount > 0).map((i) => i.item_id)).toEqual(['paid'])
    expect(items.filter((i) => i.description.startsWith('Moms')).map((i) => i.amount)).toEqual([-8720])
    expect(items.some((i) => i.item_id === 'next')).toBe(false)
  })
})
