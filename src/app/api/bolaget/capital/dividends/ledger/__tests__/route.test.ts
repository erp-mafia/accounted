/**
 * POST /api/bolaget/capital/dividends/ledger with the real service behind it,
 * over the rows of two companies: both verifikat a recorded dividend names,
 * its payout and its decision, are the company's own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createRowsMockSupabase } from '@/tests/helpers'

const COMPANY = 'company-1'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn(async () => COMPANY) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/bolaget/gate', () => ({ bolagetGate: vi.fn(async () => null) }))
vi.mock('@/lib/bolaget/capital/deadlines', () => ({
  syncKu31Deadline: vi.fn(),
  upsertCapitalDeadline: vi.fn(),
  completeCapitalDeadlines: vi.fn(),
  dropEmptyKu31Deadline: vi.fn(),
  reopenKu31Deadline: vi.fn(),
  ku31DeadlineKey: (year: number) => `bolaget:ku31:${year}`,
}))

import { requireAuth } from '@/lib/auth/require-auth'
import { completeCapitalDeadlines, dropEmptyKu31Deadline, reopenKu31Deadline, syncKu31Deadline } from '@/lib/bolaget/capital/deadlines'
import { POST } from '../route'

const PAYOUT = '11111111-1111-4111-8111-111111111111'
const DECISION = '22222222-2222-4222-8222-222222222222'
const ANOTHER_COMPANYS = '33333333-3333-4333-8333-333333333333'
const ANNA = '44444444-4444-4444-8444-444444444444'

const body = {
  decided_on: '2026-04-20',
  decided_by: 'arsstamma',
  paid_on: '2026-04-30',
  payout_entry_id: PAYOUT,
  recipients: [{ party_id: ANNA, amount: 100 }],
}

let writes: { table: string; method: string; row: unknown }[]

function post(over: Record<string, unknown> = {}, query = '') {
  return POST(
    createMockRequest(`/api/bolaget/capital/dividends/ledger${query}`, { method: 'POST', body: { ...body, ...over } }),
    { params: Promise.resolve({}) } as never,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  writes = []
  const verifikat = (id: string, company_id: string, entry_date: string) => ({ id, company_id, entry_date, status: 'posted', source_type: 'manual' })
  const { supabase } = createRowsMockSupabase(
    {
      journal_entries: [
        verifikat(PAYOUT, COMPANY, '2026-04-30'),
        verifikat(DECISION, COMPANY, '2026-04-20'),
        verifikat(ANOTHER_COMPANYS, 'company-2', '2026-04-20'),
      ],
      journal_entry_lines: [
        { id: 'line-1', journal_entry_id: PAYOUT, account_number: '2898', debit_amount: 100 },
        { id: 'line-2', journal_entry_id: ANOTHER_COMPANYS, account_number: '2898', debit_amount: 100 },
      ],
      parties: [{ id: ANNA, company_id: COMPANY }],
      dividends: [],
      dividend_distributions: [],
    },
    writes,
  )
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
})

describe('POST /api/bolaget/capital/dividends/ledger', () => {
  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ user: null, supabase: null, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as never)
    expect((await post({ decision_entry_id: DECISION })).status).toBe(401)
  })

  it('returns 400 for a decision that is no id', async () => {
    expect((await post({ decision_entry_id: 'A12' })).status).toBe(400)
    expect(writes).toEqual([])
  })

  describe.each([
    ['recorded', ''],
    ['previewed', '?dry_run=true'],
  ])("another company's verifikat, %s: nothing is written", (_what, query) => {
    it('returns 404 for it as the decision', async () => {
      const res = await post({ decision_entry_id: ANOTHER_COMPANYS }, query)
      expect(res.status).toBe(404)
      expect((await res.json()).error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
      expect(writes).toEqual([])
    })

    it('returns 409 for it as the payout', async () => {
      const res = await post({ payout_entry_id: ANOTHER_COMPANYS }, query)
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe('DIVIDEND_PAYOUT_ENTRY_INVALID')
      expect(writes).toEqual([])
    })
  })

  it("records the company's own verifikat as the decision", async () => {
    const res = await post({ decision_entry_id: DECISION })
    expect(res.status).toBe(201)
    expect(writes.find((w) => w.table === 'dividends' && w.method === 'insert')?.row).toMatchObject({
      company_id: COMPANY,
      payout_entry_id: PAYOUT,
      decision_entry_id: DECISION,
    })
  })

  describe('a dividend decided in 2024 and paid out in 2026', () => {
    const in2024 = { decided_on: '2024-05-20', paid_on: '2024-05-20' }

    it('is recorded for 2024, with a reminder of its KU31', async () => {
      expect((await post(in2024)).status).toBe(201)
      expect(writes.find((w) => w.table === 'dividends' && w.method === 'insert')?.row).toMatchObject({ payment_date: '2024-05-20', payout_entry_id: PAYOUT })
      expect(vi.mocked(syncKu31Deadline).mock.calls.map((c) => c[1])).toEqual([2024])
      expect(vi.mocked(dropEmptyKu31Deadline).mock.calls.map((c) => c[1])).toEqual([2026])
      expect(completeCapitalDeadlines).not.toHaveBeenCalled()
    })

    it('has that reminder marked done when its KU31 was filed already', async () => {
      expect((await post({ ...in2024, ku31_already_filed: true })).status).toBe(201)
      expect(vi.mocked(completeCapitalDeadlines).mock.calls.map((c) => c[1])).toEqual(['bolaget:ku31:2024'])
      expect(reopenKu31Deadline).not.toHaveBeenCalled()
    })

    it('has it put back when its KU31 was not filed and an earlier answer closed it', async () => {
      expect((await post({ ...in2024, ku31_already_filed: false })).status).toBe(201)
      expect(vi.mocked(reopenKu31Deadline).mock.calls.map((c) => c[1])).toEqual([2024])
      expect(completeCapitalDeadlines).not.toHaveBeenCalled()
    })

    it('has it left as it is when nobody was asked', async () => {
      expect((await post({ ...in2024, ku31_already_filed: null })).status).toBe(201)
      expect(reopenKu31Deadline).not.toHaveBeenCalled()
      expect(completeCapitalDeadlines).not.toHaveBeenCalled()
    })

    it('returns 400 for a decision day after the payout when the payment day follows the payout, and saves nothing', async () => {
      const res = await post({ decided_on: '2026-06-10', paid_on: '2026-03-10' })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toMatchObject({ code: 'BOLAGET_DATES_INVALID' })
      expect(writes).toEqual([])
    })

    it('returns 400 for anything but yes or no to that', async () => {
      expect((await post({ ...in2024, ku31_already_filed: 'ja' })).status).toBe(400)
      expect(writes).toEqual([])
    })
  })

  it('records a dividend without a decision in the ledger', async () => {
    expect((await post()).status).toBe(201)
    expect(writes.find((w) => w.table === 'dividends' && w.method === 'insert')?.row).toMatchObject({ decision_entry_id: null })
  })
})
