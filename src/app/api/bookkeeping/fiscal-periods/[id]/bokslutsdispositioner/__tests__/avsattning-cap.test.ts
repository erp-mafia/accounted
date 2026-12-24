/**
 * An avsättning to periodiseringsfond above 25 % of the överskott before the
 * avdrag (IL 30 kap. 5 §) is told: in the year-end step, where the tax waits
 * until it is corrected, and in the declaration. The step (GET, POST) and the
 * INK2 engine run on the same books in the in-memory ledger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const COMPANY_ID = 'company-1'
const PERIOD_ID = 'period-1'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({ createJournalEntry: vi.fn() }))

import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { bookedDispositionCorrections } from '@/lib/bokslut/dispositions-proposal-builder'
import type { DispositionsProposal } from '@/lib/bokslut/types'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { GET, POST } from '../route'

type Amounts = [account: string, debit: number, credit: number]

/** What the step booked: its own text finds the verifikat again. */
const AVSATTNING = 'Bokslutsdisposition: Avsättning till periodiseringsfond 2025'

function books() {
  const tables: Record<string, LedgerRow[]> = {
    companies: [{ id: COMPANY_ID, entity_type: 'aktiebolag', accounting_framework: 'k2' }],
    company_settings: [{ company_id: COMPANY_ID, entity_type: 'aktiebolag' }],
    fiscal_periods: [
      {
        id: PERIOD_ID,
        company_id: COMPANY_ID,
        name: '2025',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
        opening_balance_entry_id: null,
        previous_period_id: null,
        closing_entry_id: null,
        is_closed: false,
        locked_at: null,
      },
    ],
    journal_entries: [],
    journal_entry_lines: [],
  }
  const { supabase } = createLedgerFakeDb({ companyId: COMPANY_ID, tables })
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

  const book = (id: string, lines: Amounts[], entry: Partial<LedgerRow> = {}) => {
    tables.journal_entries.push({
      id,
      company_id: COMPANY_ID,
      fiscal_period_id: PERIOD_ID,
      entry_date: '2025-12-31',
      description: id,
      voucher_series: 'A',
      voucher_number: tables.journal_entries.length + 1,
      status: 'posted',
      source_type: 'manual',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      // The embedded read of a verifikat with its lines.
      lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
      ...entry,
    })
    lines.forEach(([account_number, debit_amount, credit_amount], index) => {
      tables.journal_entry_lines.push({
        id: `${id}-${index}`, journal_entry_id: id, company_id: COMPANY_ID, dimensions: {}, account_number, debit_amount, credit_amount,
      })
    })
  }
  const storno = (id: string) => {
    const entry = tables.journal_entries.find((row) => row.id === id)!
    entry.status = 'reversed'
    const lines = tables.journal_entry_lines.filter((row) => row.journal_entry_id === id)
    book(`storno-${id}`, lines.map((row): Amounts => [String(row.account_number), Number(row.credit_amount), Number(row.debit_amount)]), {
      source_type: 'storno', reverses_id: id,
    })
  }
  vi.mocked(createJournalEntry).mockImplementation(async (_supabase, _companyId, _userId, input) => {
    const id = `booked-${tables.journal_entries.length}`
    book(id, input.lines.map((row): Amounts => [row.account_number, row.debit_amount ?? 0, row.credit_amount ?? 0]), {
      description: input.description, source_type: input.source_type, source_id: input.source_id ?? null,
    })
    return { id } as Awaited<ReturnType<typeof createJournalEntry>>
  })
  book('income', [['1930', 550_000, 0], ['3001', 0, 550_000]])
  return { supabase: supabase as never, tables, book, storno }
}

const url = '/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner'
const idParams = { params: Promise.resolve({ id: PERIOD_ID }) }

async function step(query = '') {
  const { body } = await parseJsonResponse<{ data: DispositionsProposal }>(await GET(createMockRequest(`${url}${query}`), idParams))
  const proposed = Object.fromEntries(body.data.proposals.map((row) => [row.kind, row.amount]))
  return { proposed, avsattning: body.data.completedDispositions?.find((row) => row.kind === 'periodiseringsfond_avsattning') }
}

const post = (...items: Array<Record<string, unknown>>) =>
  POST(createMockRequest(url, { method: 'POST', body: { items } }), idParams)

const inInk2 = async (supabase: never) =>
  (await generateINK2Declaration(supabase, COMPANY_ID, PERIOD_ID)).warnings.filter((warning) => warning.includes('periodiseringsfond (punkt 3.22)'))

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

describe('an avsättning to periodiseringsfond above 25 % of the överskott (IL 30 kap. 5 §)', () => {
  it('is corrected in the step when a late cost lowers the överskott, before the tax is booked', async () => {
    const { supabase, tables, book, storno } = books()
    await post({ kind: 'periodiseringsfond_avsattning' })
    expect((await step()).avsattning).toMatchObject({ amount: 137_500, status: 'booked', warnings: [] })
    expect(await inInk2(supabase)).toEqual([])
    expect(await bookedDispositionCorrections(supabase, COMPANY_ID, PERIOD_ID)).toEqual([])

    book('late-cost', [['5010', 100_000, 0], ['1930', 0, 100_000]])
    const { avsattning } = await step()
    const voucher = tables.journal_entries.find((row) => row.description === AVSATTNING)!
    expect(avsattning).toMatchObject({ amount: 137_500, status: 'needs_correction', reversibleVoucher: { id: voucher.id, date: '2025-12-31' } })
    expect(avsattning?.warnings.join().replace(/\s/g, ' ')).toContain('Avsättningen till periodiseringsfond är 137 500 kr, men högst 112 500 kr får dras av')
    expect(await bookedDispositionCorrections(supabase, COMPANY_ID, PERIOD_ID)).toEqual(avsattning?.warnings)
    expect(await inInk2(supabase)).toEqual([expect.stringContaining('är 137500 kr, men högst 112500 kr får dras av: 25 % av överskottet före avdraget')])

    const entries = tables.journal_entries.length
    const refused = await parseJsonResponse<{ error: { code: string; message: string } }>(await post({ kind: 'bolagsskatt' }))
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toBe(avsattning?.warnings[0])
    expect(tables.journal_entries).toHaveLength(entries)

    storno(String(voucher.id))
    expect((await step()).proposed).toEqual({ periodiseringsfond_avsattning: 112_500, bolagsskatt: 69_525 })
    expect((await post({ kind: 'periodiseringsfond_avsattning' }, { kind: 'bolagsskatt' })).status).toBe(200)
    expect((await step()).avsattning).toMatchObject({ amount: 112_500, status: 'booked', warnings: [] })
    expect(await inInk2(supabase)).toEqual([])
  })

  it('is told of an avsättning booked by hand, whose verifikat the step does not take back', async () => {
    const { supabase, book } = books()
    book('by-hand', [['8811', 150_000, 0], ['2125', 0, 150_000]])
    const { avsattning } = await step()
    expect(avsattning).toMatchObject({ amount: 150_000, status: 'needs_correction' })
    expect(avsattning).not.toHaveProperty('reversibleVoucher')
    expect(await inInk2(supabase)).toEqual([expect.stringContaining('är 150000 kr, men högst 137500 kr')])
  })

  it('allows none in a year that ends in an underskott', async () => {
    const { supabase, book } = books()
    book('by-hand', [['8811', 10_000, 0], ['2125', 0, 10_000]])
    book('late-cost', [['5010', 600_000, 0], ['1930', 0, 600_000]])
    expect((await step()).avsattning?.warnings.join().replace(/\s/g, ' ')).toContain('men högst 0 kr får dras av')
    expect(await inInk2(supabase)).toEqual([expect.stringContaining('är 10000 kr, men högst 0 kr')])
  })

  it('takes a few kronor over the cap for rounding', async () => {
    const { supabase, book } = books()
    book('by-hand', [['8811', 137_503, 0], ['2125', 0, 137_503]])
    expect((await step()).avsattning).toMatchObject({ status: 'booked', warnings: [] })
    expect(await inInk2(supabase)).toEqual([])
  })

  it('is judged with the choices on the cards before the tax: an SLP left out lowers no överskott', async () => {
    const { book } = books()
    await post({ kind: 'periodiseringsfond_avsattning' })
    book('pension', [['7410', 100_000, 0], ['1930', 0, 100_000]])
    book('income-2', [['1930', 100_000, 0], ['3001', 0, 100_000]])
    // The SLP of 24 260 kr on the pension is a cost too, once it is booked.
    expect((await step()).avsattning).toMatchObject({ status: 'needs_correction' })
    expect((await step('?skip=sarskild_loneskatt')).avsattning).toMatchObject({ status: 'booked', warnings: [] })
  })
})
