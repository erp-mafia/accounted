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

  it('offers the verifikat that stands, not the one taken back, last year\'s or a copy booked by hand', async () => {
    const { tables, book, storno } = books()
    book('last-year', [], { description: AVSATTNING, source_type: 'year_end', fiscal_period_id: 'period-0' })
    book('copy', [], { description: AVSATTNING })
    await post({ kind: 'periodiseringsfond_avsattning', desiredAmount: 100_000 })
    storno(String(tables.journal_entries.at(-1)!.id))
    await post({ kind: 'periodiseringsfond_avsattning' })
    const standing = tables.journal_entries.at(-1)!
    book('late-cost', [['5010', 100_000, 0], ['1930', 0, 100_000]])
    expect((await step()).avsattning).toMatchObject({ status: 'needs_correction', reversibleVoucher: { id: standing.id } })
  })

  it('is told of an avsättning booked by hand, whose verifikat the step does not take back', async () => {
    const { supabase, book } = books()
    book('by-hand', [['8811', 150_000, 0], ['2125', 0, 150_000]])
    const { avsattning } = await step()
    expect(avsattning).toMatchObject({ amount: 150_000, status: 'needs_correction' })
    expect(avsattning).not.toHaveProperty('reversibleVoucher')
    expect(await inInk2(supabase)).toEqual([expect.stringContaining('är 150000 kr, men högst 137500 kr')])
  })

  it('allows none in a year that ends in an underskott, and promises no new one', async () => {
    const { supabase, book, storno } = books()
    book('by-hand', [['8811', 10_000, 0], ['2125', 0, 10_000]])
    book('late-cost', [['5010', 600_000, 0], ['1930', 0, 600_000]])
    const text = (await step()).avsattning?.warnings.join().replace(/\s/g, ' ')
    expect(text).toContain('men högst 0 kr får dras av')
    expect(text).toMatch(/Återför den med ett storno\.$/)
    expect(await inInk2(supabase)).toEqual([expect.stringContaining('är 10000 kr, men högst 0 kr')])
    storno('by-hand')
    expect((await step()).proposed).toEqual({})
  })

  it.each([
    [137_503, 'booked', 0],
    [137_504, 'needs_correction', 1],
  ])('takes a few kronor over the cap for rounding, and no more: %i kr', async (amount, status, told) => {
    const { supabase, book } = books()
    book('by-hand', [['8811', amount, 0], ['2125', 0, amount]])
    expect((await step()).avsattning).toMatchObject({ status })
    expect(await inInk2(supabase)).toHaveLength(told)
  })

  it.each<[string, Amounts[], number, string]>([
    ['on a fond account without a year', [['8811', 137_500, 0], ['2110', 0, 137_500]], 137_500, 'booked'],
    ['on the group account 8810', [['8810', 137_500, 0], ['2125', 0, 137_500]], 137_500, 'booked'],
    ['on the accounts of two years', [['8811', 150_000, 0], ['2125', 0, 100_000], ['2135', 0, 50_000]], 150_000, 'needs_correction'],
  ])('is what was deducted, also booked %s, and no second one is proposed', async (_where, lines, amount, status) => {
    const { supabase, book } = books()
    book('by-hand', lines)
    const { avsattning, proposed } = await step()
    expect(avsattning).toMatchObject({ amount, status })
    expect(proposed).not.toHaveProperty('periodiseringsfond_avsattning')
    expect(await inInk2(supabase)).toHaveLength(status === 'booked' ? 0 : 1)
  })

  it('is not a fond that was taken over (IL 30 kap. 11 §): the year may still set aside its own', async () => {
    const { supabase, book } = books()
    book('taken-over', [['1930', 200_000, 0], ['2125', 0, 200_000]])
    expect((await step()).proposed).toEqual({ periodiseringsfond_avsattning: 137_500, bolagsskatt: 84_975 })
    expect((await post({ kind: 'bolagsskatt' })).status).toBe(200)
    expect(await inInk2(supabase)).toEqual([])
  })

  it('may be 25 % of the fond returned this year too, with its schablonintäkt and uppräkning', async () => {
    const { supabase, tables, book } = books()
    book('ib', [['1930', 100_000, 0], ['2129', 0, 100_000]], { source_type: 'opening_balance', entry_date: '2025-01-01' })
    tables.fiscal_periods[0].opening_balance_entry_id = 'ib'
    // 25 % of 550 000 + 100 000 + 1,96 % and 4 % of the 100 000: the 2019 fond is due in 2025.
    book('by-hand', [['8811', 163_990, 0], ['2125', 0, 163_990]])
    expect((await step()).avsattning).toMatchObject({ status: 'booked', warnings: [] })
    expect((await post({ kind: 'periodiseringsfond_ateforing' }, { kind: 'bolagsskatt' })).status).toBe(200)
    expect((await step()).avsattning).toMatchObject({ status: 'booked', warnings: [] })
    expect(await inInk2(supabase)).toEqual([])
  })

  it('asks whether costs added back by hand are the part of it that is not deducted', async () => {
    const { supabase, tables, book } = books()
    book('by-hand', [['8811', 150_000, 0], ['2125', 0, 150_000]])
    expect((await step()).avsattning?.warnings.join()).not.toContain('ytterligare ej avdragsgilla kostnader')
    tables.fiscal_period_tax_adjustments = [
      {
        company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, source_key: 'manual:non_deductible_expenses', adjustment_type: 'non_deductible_expense',
        source: 'manual', description: '', account_number: null, amount: 12_500, included: true,
      },
    ]
    // 25 % of 562 500: with 12 500 kr as the part not deducted, 137 500 kr is, and that is 25 % of 550 000.
    const text = (await step()).avsattning?.warnings.join().replace(/\s/g, ' ')
    expect(text).toContain('men högst 140 625 kr får dras av')
    expect(text).toContain('ingår 12 500 kr som ytterligare ej avdragsgilla kostnader: är det den för höga delen av avsättningen, ta bort beloppet')
    expect(await inInk2(supabase)).toEqual([expect.stringMatching(/ingår 12500 kr .* \(punkt 4\.3c\): är det den del av avsättningen som inte får dras av stämmer avdraget\./)])
  })

  it('is added back in the declaration when the closed books can no longer be changed', async () => {
    const { supabase, tables, book } = books()
    book('by-hand', [['8811', 150_000, 0], ['2125', 0, 150_000]])
    book('close', [['8999', 400_000, 0], ['2099', 0, 400_000]], { source_type: 'year_end' })
    Object.assign(tables.fiscal_periods[0], { is_closed: true, closing_entry_id: 'close' })
    const [told, ...rest] = await inInk2(supabase)
    expect(rest).toEqual([])
    expect(told).toContain('är 150000 kr, men högst 137500 kr')
    expect(told).toContain('läggs i stället 12500 kr till vid punkt 4.3c')
  })

  it('is judged with the choices on the cards before the tax: an SLP left out lowers no överskott', async () => {
    const { book } = books()
    await post({ kind: 'periodiseringsfond_avsattning' })
    book('pension', [['7410', 100_000, 0], ['1930', 0, 100_000]])
    book('income-2', [['1930', 100_000, 0], ['3001', 0, 100_000]])
    // The SLP of 24 260 kr on the pension is a cost too, once it is booked.
    const { avsattning } = await step()
    expect(avsattning).toMatchObject({ status: 'needs_correction' })
    const text = avsattning?.warnings.join().replace(/\s/g, ' ')
    expect(text).toContain('men högst 131 435 kr får dras av om de föreslagna dispositionerna bokförs (')
    expect(text).toContain('(-24 260 kr))')
    expect(text).toContain('sänker resultatet ryms den: hoppa över dem')
    expect((await step('?skip=sarskild_loneskatt')).avsattning).toMatchObject({ status: 'booked', warnings: [] })
  })
})
