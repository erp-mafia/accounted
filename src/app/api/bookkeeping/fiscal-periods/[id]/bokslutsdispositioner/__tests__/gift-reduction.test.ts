/**
 * The skattereduktion för gåva in the year-end step: what the step shows, what
 * it books and its word on a booked tax, on the same books in the in-memory
 * ledger. The case reported: the reduction booked by hand, the step calling
 * the lower tax wrong, and its advice leading back to the tax without it.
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
import type { DispositionsProposal } from '@/lib/bokslut/types'
import { GET, POST } from '../route'

type Line = { account_number: string; debit_amount: number; credit_amount: number }
const line = (account_number: string, debit_amount: number, credit_amount: number): Line => ({ account_number, debit_amount, credit_amount })

const url = '/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner'
const idParams = { params: Promise.resolve({ id: PERIOD_ID }) }

/** A year with a taxable result of 500 000 kr: 103 000 kr in tax, and 100 940 kr after a gift of 10 000 kr. */
function company(year: { start?: string; end?: string; underlag?: number } = {}) {
  const { start = '2026-01-01', end = '2026-12-31' } = year
  const inputs: LedgerRow = { company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, field_values: {}, confirmed_against: {}, share_sales: {} }
  const tables: Record<string, LedgerRow[]> = {
    companies: [{ id: COMPANY_ID, entity_type: 'aktiebolag', accounting_framework: 'k2' }],
    company_settings: [{ company_id: COMPANY_ID, entity_type: 'aktiebolag' }],
    fiscal_periods: [{
      id: PERIOD_ID, company_id: COMPANY_ID, name: 'Året', period_start: start, period_end: end,
      opening_balance_entry_id: null, previous_period_id: null, closing_entry_id: null, is_closed: false, locked_at: null,
    }],
    journal_entries: [],
    journal_entry_lines: [],
    ink2_declaration_inputs: [inputs],
  }
  const book = (id: string, lines: Line[], source_type = 'manual', source_id: string | null = null, description = id) => {
    tables.journal_entries.push({
      id, company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, entry_date: end, description, voucher_series: 'A',
      voucher_number: tables.journal_entries.length + 1, status: 'posted', source_type, source_id, reverses_id: null, correction_of_id: null,
    })
    lines.forEach((row, index) => {
      tables.journal_entry_lines.push({ id: `${id}-${index}`, journal_entry_id: id, company_id: COMPANY_ID, dimensions: {}, ...row })
    })
  }
  const enter = (underlag: number) => { inputs.field_values = { '1581': underlag } }
  if (year.underlag) enter(year.underlag)
  book('income', [line('1930', 500_000, 0), line('3001', 0, 500_000)])
  const { supabase } = createLedgerFakeDb({ companyId: COMPANY_ID, tables })
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  vi.mocked(createJournalEntry).mockImplementation(async (_supabase, _companyId, _userId, input) => {
    const lines = input.lines.map((row) => line(row.account_number, row.debit_amount ?? 0, row.credit_amount ?? 0))
    book('tax', lines, input.source_type, input.source_id ?? null, input.description)
    return { id: 'tax' } as Awaited<ReturnType<typeof createJournalEntry>>
  })
  return { book, enter }
}

/** The step with the avsättning left out, so the tax is on the whole result; '' for it as it opens. */
async function step(choices = '?skip=periodiseringsfond_avsattning') {
  const response = await GET(createMockRequest(`${url}${choices}`, {}), idParams)
  const { status, body } = await parseJsonResponse<{ data: DispositionsProposal }>(response)
  expect(status).toBe(200)
  const of = <T extends { kind: string }>(rows: T[] | undefined) => rows?.find((row) => row.kind === 'bolagsskatt')
  return { proposed: of(body.data.proposals), booked: of(body.data.completedDispositions), gift: body.data.giftReduction }
}

const postTax = () => POST(createMockRequest(url, { method: 'POST', body: { items: [{ kind: 'bolagsskatt' }] } }), idParams)

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-02T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

describe('bokslutsdispositioner: skattereduktion för gåva', () => {
  it('asks for the underlag, and proposes and books the tax after the reduction', async () => {
    const { enter } = company()
    const before = await step()
    expect(before.gift).toMatchObject({ year: 2026, reduction: 0, figure: { code: '1581', ruta: '1.16', confirmed: null } })
    expect(before.proposed?.amount).toBe(103_000)

    enter(10_000)
    const after = await step()
    expect(after.gift).toMatchObject({ reduction: 2_060, figure: { confirmed: 10_000 } })
    expect(after.proposed).toMatchObject({
      amount: 100_940,
      computation: { taxBeforeGiftReduction: 103_000, giftReduction: 2_060, taxAmount: 100_940 },
    })

    expect((await postTax()).status).toBe(200)
    const { lines } = vi.mocked(createJournalEntry).mock.calls[0][3]
    expect(lines.map((row) => [row.account_number, row.debit_amount, row.credit_amount])).toEqual([
      ['8910', 100_940, 0],
      ['2512', 0, 100_940],
    ])
    expect((await step()).booked).toMatchObject({ amount: 100_940, status: 'booked', warnings: [] })
  })

  it('takes a reduction booked by hand as right once the underlag is entered, and says so until then', async () => {
    const { book, enter } = company()
    await postTax()
    book('reduction', [line('2512', 2_060, 0), line('8910', 0, 2_060)])

    const stuck = await step()
    expect(stuck.booked).toMatchObject({ amount: 100_940, status: 'needs_correction' })
    expect(stuck.booked?.warnings[0]).toContain('Fyll då i underlaget under Skattereduktion för gåva')
    // Also before the proposed avsättning is skipped, which alone would lower the tax further.
    expect((await step('')).booked?.warnings[0]).toContain('Fyll då i underlaget under Skattereduktion för gåva')

    enter(10_000)
    expect((await step()).booked).toMatchObject({ amount: 100_940, status: 'booked', warnings: [] })
    // And the booking agrees: nothing more is posted.
    vi.mocked(createJournalEntry).mockClear()
    expect((await postTax()).status).toBe(200)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('asks for a correction of a tax booked before the underlag was entered, and says what the reduction is', async () => {
    const { enter } = company()
    await postTax()
    enter(10_000)
    const { booked } = await step()
    expect(booked).toMatchObject({ amount: 103_000, status: 'needs_correction' })
    expect(booked?.warnings[0]).toMatch(/Skattereduktionen för gåva \(2\s060\skr\) är avdragen/)
    expect(booked?.warnings[0]).not.toContain('Fyll då i underlaget')
  })

  it('does not ask about gifts when the booked tax is higher than the step computes', async () => {
    const { book } = company()
    book('tax', [line('8910', 110_000, 0), line('2512', 0, 110_000)])
    expect((await step()).booked?.warnings[0]).not.toContain('gåva')
  })

  it('books no tax when the reduction takes all of it', async () => {
    company({ underlag: 800_000 })
    const { gift, proposed } = await step()
    expect(proposed).toBeUndefined()
    // 20.6 % of it is 164 800 kr, but the tax is 103 000 kr and the rest is lost.
    expect(gift?.reduction).toBe(103_000)
    expect((await postTax()).status).toBe(200)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('asks a year ending May to August 2026 too, whose return has no ruta for it', async () => {
    company({ start: '2025-07-01', end: '2026-06-30', underlag: 10_000 })
    const { gift, proposed } = await step()
    expect(gift).toMatchObject({ year: 2026, figure: { ruta: '', guidance: expect.stringContaining('övrig upplysning') } })
    expect(proposed?.amount).toBe(100_940)
  })

  it('asks nothing in a year that claims no gifts, and leaves its tax alone', async () => {
    company({ start: '2025-01-01', end: '2025-12-31', underlag: 10_000 })
    const { gift, proposed } = await step()
    expect(gift).toBeUndefined()
    expect(proposed?.amount).toBe(103_000)
  })
})
