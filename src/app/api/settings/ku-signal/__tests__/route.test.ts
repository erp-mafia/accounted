/**
 * Tests for /api/settings/ku-signal: ledger-derived kontrolluppgifter signal.
 * The rule itself (interest on an ägarlån, utdelning) is unit-tested in
 * src/lib/tax/__tests__/ku-signal.test.ts; these pin the route around it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const fetchEntryLinesMock = vi.fn()
vi.mock('@/lib/bookkeeping/entry-lines', () => ({
  fetchEntryLines: (...args: unknown[]) => fetchEntryLinesMock(...args),
}))

import { GET } from '../route'

/** company_settings answers the entity type; fiscal_periods the closing entries. */
function supabaseWithEntityType(entityType: string | null, closingEntryIds: string[] = []) {
  return {
    from: vi.fn((table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: Record<string, any> = {}
      for (const m of ['select', 'eq', 'not']) chain[m] = vi.fn(() => chain)
      chain.maybeSingle = vi.fn(async () => ({ data: entityType ? { entity_type: entityType } : null }))
      chain.then = (resolve: (v: unknown) => void) =>
        resolve(table === 'fiscal_periods'
          ? { data: closingEntryIds.map((id) => ({ closing_entry_id: id })), error: null }
          : { data: [], error: null })
      return chain
    }),
  }
}

function line(journal_entry_id: string, account_number: string, debit: number, credit: number, entry_date = '2026-06-30') {
  return { journal_entry_id, account_number, debit_amount: debit, credit_amount: credit, journal_entries: { entry_date } }
}

type SignalBody = { data: { has_ku_signal: boolean; triggers: Array<Record<string, unknown>> } }

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('BOLAGET_COMPANY_IDS', '*')
})

describe('GET /api/settings/ku-signal', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) })
    expect(res.status).toBe(401)
  })

  it('reports a KU signal for an ekonomisk förening with vinstutdelning postings, like an aktiebolag', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: supabaseWithEntityType('ekonomisk_forening'),
      error: null,
    })
    fetchEntryLinesMock.mockResolvedValue([line('je-1', '2898', 0, 50000)])
    const { body } = await parseJsonResponse<SignalBody>(
      await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) }),
    )
    expect(body.data.has_ku_signal).toBe(true)
    expect(body.data.triggers).toEqual([{ kind: 'dividend', account_number: '2898', amount: 50000, has_register: false }])
  })

  it('names the interest and the loan account when an ägarlån carries interest', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: supabaseWithEntityType('aktiebolag'),
      error: null,
    })
    fetchEntryLinesMock.mockResolvedValue([
      line('je-1', '8410', 1250.5, 0),
      line('je-1', '2393', 0, 1250.5),
    ])

    const { status, body } = await parseJsonResponse<SignalBody>(
      await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) })
    )
    expect(status).toBe(200)
    expect(body.data.has_ku_signal).toBe(true)
    expect(body.data.triggers).toEqual([{
      kind: 'owner_loan_interest', year: 2026, amount: 1250.5, interest_accounts: ['8410'], loan_accounts: ['2393'],
    }])
    // Posted, non-storno verifikat of this company from the previous calendar year on.
    const { filterEntries } = fetchEntryLinesMock.mock.calls[0][0]
    const calls: Array<[string, unknown[]]> = []
    const q = new Proxy({}, {
      get: (_t, m: string) => (...args: unknown[]) => { calls.push([m, args]); return q },
    })
    filterEntries(q)
    expect(calls).toContainEqual(['eq', ['company_id', 'company-1']])
    expect(calls).toContainEqual(['eq', ['status', 'posted']])
    expect(calls).toContainEqual(['neq', ['source_type', 'storno']])
  })

  it('reports no signal for an interest-free ägarlån (crm#1171)', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: supabaseWithEntityType('aktiebolag'),
      error: null,
    })
    fetchEntryLinesMock.mockResolvedValue([line('je-1', '2393', 0, 4000)])

    const { status, body } = await parseJsonResponse<SignalBody>(
      await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) })
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ has_ku_signal: false, triggers: [] })
  })

  it('leaves the bokslutsverifikat out', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: supabaseWithEntityType('aktiebolag', ['je-closing']),
      error: null,
    })
    fetchEntryLinesMock.mockResolvedValue([
      line('je-closing', '8410', 0, 900),
      line('je-closing', '2393', 900, 0),
    ])

    const { body } = await parseJsonResponse<SignalBody>(
      await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) })
    )
    expect(body.data.has_ku_signal).toBe(false)
  })

  describe('the year of a dividend on 2898, over the rows of one company', () => {
    const thisYear = Number(todayIsoStockholm().slice(0, 4))
    const twoYearsAgo = thisYear - 2
    type Row = Record<string, unknown>
    let tables: Record<string, Row[]>
    let mock: ReturnType<typeof createRowsMockSupabase>

    /** A posted verifikat with one line on 2898. */
    function on2898(id: string, entry_date: string, debit_amount: number, credit_amount: number, source_type = 'manual') {
      tables.journal_entries!.push({ id, company_id: 'company-1', entry_date, status: 'posted', source_type })
      tables.journal_entry_lines!.push({ id: `${id}-1`, journal_entry_id: id, account_number: '2898', debit_amount, credit_amount })
    }
    const opening = (year: number, amount = 100000) => on2898(`ib-${year}`, `${year}-01-01`, 0, amount, 'opening_balance')
    /** Who received the payout `late`, recorded on a dividend decided two years ago. */
    const recorded = (over: Row = {}) =>
      tables.dividends!.push({ id: 'd-1', company_id: 'company-1', origin: 'ledger', status: 'paid', decided_on: `${twoYearsAgo}-05-20`, payment_date: `${twoYearsAgo}-05-20`, total_amount: '100000.00', decision_entry_id: null, payout_entry_id: 'late', ...over })
    const get = async () =>
      (await parseJsonResponse<SignalBody>(await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) }))).body.data
    const none = { has_ku_signal: false, triggers: [] }
    const dividend = (amount: number, has_register = true) => ({ has_ku_signal: true, triggers: [{ kind: 'dividend', account_number: '2898', amount, has_register }] })

    beforeEach(async () => {
      const real = await vi.importActual<typeof import('@/lib/bookkeeping/entry-lines')>('@/lib/bookkeeping/entry-lines')
      fetchEntryLinesMock.mockImplementation(real.fetchEntryLines as never)
      tables = {
        company_settings: [{ company_id: 'company-1', entity_type: 'aktiebolag' }],
        fiscal_periods: [],
        journal_entries: [],
        journal_entry_lines: [],
        dividends: [],
      }
      mock = createRowsMockSupabase(tables)
      requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: mock.supabase, error: null })
    })

    describe('decided two years ago, in these books, and paid out this year (crm#3042)', () => {
      beforeEach(() => {
        on2898('decision', `${twoYearsAgo}-05-20`, 0, 100000)
        opening(thisYear - 1)
        opening(thisYear)
        on2898('late', `${thisYear}-03-10`, 100000, 0)
      })

      it('signals until the register has it in its own year, and says the company can enter the decision day', async () => {
        expect(await get()).toEqual(dividend(100000))
        recorded()
        expect(await get()).toEqual(none)
      })

      it("leaves what the same transfer paid of this year's dividend", async () => {
        tables.journal_entry_lines!.find((l) => l.journal_entry_id === 'late')!.debit_amount = 150000
        recorded()
        expect(await get()).toEqual(dividend(50000))
      })

      it('still signals when the record was withdrawn, names no payout, or is of last year', async () => {
        recorded({ status: 'cancelled' })
        expect(await get()).toEqual(dividend(100000))
        tables.dividends!.length = 0
        recorded({ payout_entry_id: null, decision_entry_id: 'decision', status: 'booked' })
        expect(await get()).toEqual(dividend(100000))
        tables.dividends!.length = 0
        recorded({ payment_date: `${thisYear - 1}-01-01` })
        expect(await get()).toEqual(dividend(100000))
      })

      it('still signals when the register cannot be read', async () => {
        recorded()
        mock.setTable('dividends', { data: null, error: { message: 'timeout' } })
        expect(await get()).toEqual(dividend(100000))
      })

      it('signals without the pointer, and leaves the register unread, outside the Bolaget rollout', async () => {
        vi.stubEnv('BOLAGET_COMPANY_IDS', '')
        recorded()
        expect(await get()).toEqual(dividend(100000, false))
        expect(mock.tables()).not.toContain('dividends')
      })
    })

    describe('the debt carried forward by an opening balance', () => {
      it('is no dividend of the year when the books go further back: the decision is in them', async () => {
        on2898('decision', `${twoYearsAgo}-05-20`, 0, 100000)
        opening(thisYear - 1)
        opening(thisYear)
        expect(await get()).toEqual(none)
      })

      it('signals when the books start with it this year: the dividend may be of last year, whose KU31 is still to be filed', async () => {
        opening(thisYear)
        expect(await get()).toEqual(dividend(100000))
      })

      it('is accounted for once it is paid out and recorded in an earlier year', async () => {
        opening(thisYear)
        on2898('late', `${thisYear}-03-10`, 100000, 0)
        expect(await get()).toEqual(dividend(100000))
        recorded()
        expect(await get()).toEqual(none)
      })

      it('is of a year before these two when the books start with it on the first of them', async () => {
        opening(thisYear - 1)
        opening(thisYear)
        expect(await get()).toEqual(none)
      })

      it('counts once when the books start with it last year and carry it on to this one', async () => {
        on2898('ib-first', `${thisYear - 1}-07-01`, 0, 100000, 'opening_balance')
        opening(thisYear)
        expect(await get()).toEqual(dividend(100000))
      })

      it('signals when a stray verifikat comes before the opening balance the books start with', async () => {
        tables.journal_entries!.push({ id: 'stray', company_id: 'company-1', entry_date: `${thisYear - 1}-12-30`, status: 'posted', source_type: 'manual' })
        opening(thisYear)
        expect(await get()).toEqual(dividend(100000))
      })

      it("is the books' own start beside another company's older books, and a draft of its own", async () => {
        tables.journal_entries!.push(
          { id: 'other', company_id: 'company-2', entry_date: `${twoYearsAgo}-05-20`, status: 'posted', source_type: 'manual' },
          { id: 'draft', company_id: 'company-1', entry_date: `${twoYearsAgo}-05-20`, status: 'draft', source_type: 'manual' },
        )
        opening(thisYear)
        expect(await get()).toEqual(dividend(100000))
      })

      it("is taken for the books' own start when the older verifikat cannot be read", async () => {
        on2898('decision', `${twoYearsAgo}-05-20`, 0, 100000)
        opening(thisYear)
        expect(await get()).toEqual(none)
        const rows = createRowsMockSupabase(tables).supabase as unknown as { from: (table: string) => unknown }
        let entryReads = 0
        requireAuthMock.mockResolvedValue({
          user: { id: 'user-1' },
          supabase: {
            from: (table: string) => {
              if (table !== 'journal_entries' || ++entryReads === 1) return rows.from(table)
              const failed: Record<string, unknown> = { maybeSingle: async () => ({ data: null, error: { code: '57014', message: 'statement timeout' } }) }
              for (const m of ['select', 'eq', 'lt', 'limit']) failed[m] = () => failed
              return failed
            },
          },
          error: null,
        })
        expect(await get()).toEqual(dividend(100000))
        expect(entryReads).toBe(2)
      })
    })
  })

  it('never signals for enskild firma, even with matching postings', async () => {
    requireAuthMock.mockResolvedValue({
      user: { id: 'user-1' },
      supabase: supabaseWithEntityType('enskild_firma'),
      error: null,
    })
    fetchEntryLinesMock.mockResolvedValue([line('je-1', '8410', 500, 0), line('je-1', '2893', 0, 500)])

    const { status, body } = await parseJsonResponse<SignalBody>(
      await GET(createMockRequest('/api/settings/ku-signal'), { params: Promise.resolve({}) })
    )
    expect(status).toBe(200)
    expect(body.data.has_ku_signal).toBe(false)
    // The ledger query is skipped entirely for non-AB companies.
    expect(fetchEntryLinesMock).not.toHaveBeenCalled()
  })
})
