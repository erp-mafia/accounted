/**
 * A team template is the company's only through the person's team: the
 * btl_select rule, re-applied by bulkBookTransactions for the service-role
 * door. A membership read that fails is no answer: it is a retry, never a
 * template that is not there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { bulkBookTransactions, type BulkBookInput } from '../bulk-book'

vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()
  return { ...actual, detectBookingDuplicate: vi.fn() }
})

const TX = '11111111-1111-4111-8111-111111111111'
const TEMPLATE = '22222222-2222-4222-8222-222222222222'

const row = {
  id: TX,
  amount: -500,
  currency: 'SEK',
  description: 'Bankavgift',
  merchant_name: null,
  date: '2026-10-20',
  journal_entry_id: null,
  is_ignored: false,
  cash_account_id: 'cash-1930',
  transaction_voucher_links: [],
}

const teamTemplate = {
  id: TEMPLATE,
  name: 'Byråns bankavgift',
  lines: [],
  amount_mode: null,
  is_active: true,
  is_system: false,
  company_id: null,
  team_id: 'team-1',
}

function run(supabase: unknown, dryRun = true) {
  return bulkBookTransactions(
    { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') },
    { tx_ids: [TX], template_id: TEMPLATE, mode: 'create_new', entry_description: 'Bankavgifter' } as unknown as BulkBookInput,
    { dryRun },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
})

describe('bulkBookTransactions: the team template', () => {
  it('is not called missing when the team membership cannot be read', async () => {
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    const { supabase } = createTableMockSupabase({
      transactions: { data: [row] },
      booking_template_library: { data: teamTemplate },
      team_members: { data: null, error: timeout },
    })

    const result = await run(supabase)

    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
  })

  it('is refused as missing when the person is in no team that holds it', async () => {
    const { supabase } = createTableMockSupabase({
      transactions: { data: [row] },
      booking_template_library: { data: teamTemplate },
      team_members: { data: [] },
    })

    expect(await run(supabase)).toMatchObject({ ok: false, code: 'BULK_BOOK_TEMPLATE_NOT_FOUND' })
  })
})

describe('bulkBookTransactions: a failed read is not "not found"', () => {
  const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }

  it('answers a failed read of the rows as a retry, not as rows that are missing', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      transactions: { data: null, error: timeout },
      booking_template_library: { data: teamTemplate },
    })

    expect(await run(supabase)).toMatchObject({ ok: false, code: 'BANK_ROW_READ_FAILED' })
    expect(findCalls('booking_template_library', 'select')).toEqual([])
  })

  it('answers a failed read of the template with its error, not as a template that is missing', async () => {
    const { supabase } = createTableMockSupabase({
      transactions: { data: [row] },
      booking_template_library: { data: null, error: timeout },
    })

    expect(await run(supabase)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
  })

  it('at approval, a failed read of the template keeps the proposal pending and books nothing', async () => {
    const { supabase, calls } = createTableMockSupabase({
      transactions: { data: [row] },
      booking_template_library: { data: null, error: timeout },
    })

    expect(await run(supabase, false)).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})
