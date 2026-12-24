/**
 * An avsättning to periodiseringsfond above 25 % of the överskott before the
 * avdrag (IL 30 kap. 5 §) is told: in the year-end step, where the tax waits
 * until it is corrected, and in the declaration. The step (GET, POST) and the
 * INK2 engine run on the same books in the in-memory ledger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { TrialBalanceRow } from '@/types'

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
import { getPeriodiseringsfondCohortAccount } from '@/lib/bokslut/reserves/periodiseringsfond-service'
import type { DispositionsProposal } from '@/lib/bokslut/types'
import { yearsAvsattning } from '@/lib/reports/ink2/avsattning-cap'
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
  (await generateINK2Declaration(supabase, COMPANY_ID, PERIOD_ID)).warnings.filter((warning) => warning.startsWith('Avsättningen till periodiseringsfond'))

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
    // Another verifikat of the bokslut's own.
    await post({ kind: 'bolagsskatt' })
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
    expect(text).toMatch(/Återför annars avsättningen med ett storno\.$/)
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

  it.each<[string, Record<string, number>]>([
    ['2124', { periodiseringsfond_avsattning: 137_500, bolagsskatt: 84_975 }],
    ['2110', { periodiseringsfond_avsattning: 137_500, bolagsskatt: 84_975 }],
    // It names the year itself: whether the year has set aside is not said.
    ['2125', { bolagsskatt: 113_300 }],
  ])('is no avdrag when the fond was taken over (IL 30 kap. 11 §), on %s: the tax is not held', async (account, proposed) => {
    const { supabase, book } = books()
    book('taken-over', [['1930', 200_000, 0], [account, 0, 200_000]])
    expect((await step()).proposed).toEqual(proposed)
    expect((await post({ kind: 'bolagsskatt' })).status).toBe(200)
    expect(await inInk2(supabase)).toEqual([])
  })

  /** The fond of 2019, due in 2025. */
  const bringForward = ({ tables, book }: ReturnType<typeof books>, fond: number, account = '2129') => {
    book('ib', [['1930', fond, 0], [account, 0, fond]], { source_type: 'opening_balance', entry_date: '2025-01-01' })
    tables.fiscal_periods[0].opening_balance_entry_id = 'ib'
  }

  const setAside = (amount: number, fond = '2125', cost = '8811'): Amounts[] => [[cost, amount, 0], [fond, 0, amount]]
  const takenOut = (amount: number, fond: string, income = '8819'): Amounts[] => [[fond, amount, 0], [income, 0, amount]]

  // The överskott before it is 550 000 kr, the fond returned, and 1,96 % and 4 % of that fond.
  it.each<[string, [fond: number, account: string] | null, Amounts[], number, number | null]>([
    ['on a fond account without a year', null, setAside(137_500, '2110'), 137_500, null],
    ['on the accounts of two years', null, [...setAside(100_000), ...setAside(50_000, '2135')], 150_000, 137_500],
    ['on the year\'s fond account and one without a year', null, [...setAside(137_500), ...setAside(50_000, '2110')], 187_500, 137_500],
    ['on the group account', null, setAside(150_000, '2125', '8810'), 150_000, 137_500],
    ['as a debit on 8819', null, setAside(150_000, '2125', '8819'), 150_000, 137_500],
    ['and partly taken back', null, [...setAside(150_000), ...takenOut(12_500, '2125')], 137_500, null],
    ['and partly taken back, on a fond account without a year', null, [...setAside(150_000, '2110'), ...takenOut(12_500, '2110')], 137_500, null],
    ['and partly taken back, beside an older fond that stays', [100_000, '2124'], [...setAside(150_000), ...takenOut(12_500, '2125')], 137_500, null],
    ['and partly taken back, beside one that stays on an account without a year', [100_000, '2110'], [...setAside(150_000), ...takenOut(12_500, '2125')], 137_500, null],
    ['and partly taken back on the group account', null, [...setAside(150_000), ...takenOut(12_500, '2125', '8810')], 137_500, null],
    ['against an account that is no fond, beside the return of one', [100_000, '2129'], [...setAside(200_000, '2150'), ...takenOut(100_000, '2129')], 200_000, 163_990],
    ['beside one taken over on the same account, and the return of another', [100_000, '2129'], [...setAside(137_500), ['1930', 90_000, 0], ['2125', 0, 90_000], ...takenOut(100_000, '2129')], 137_500, null],
    ['beside an older fond that is moved to the account of its year', [100_000, '2110'], [...setAside(137_500), ['2110', 100_000, 0], ['2124', 0, 100_000]], 137_500, null],
    ['beside an older fond that is moved to an account without a year', [60_000, '2124'], [...setAside(137_500), ['2124', 60_000, 0], ['2110', 0, 60_000]], 137_500, null],
    ['and partly taken back, beside the return of a part of an older fond', [100_000, '2110'], [...setAside(150_000), ...takenOut(12_500, '2125'), ...takenOut(50_000, '2110')], 137_500, null],
    ['and partly taken back, beside one taken over', null, [...setAside(150_000), ...takenOut(12_500, '2125'), ['1930', 90_000, 0], ['2124', 0, 90_000]], 137_500, null],
    ['beside an income that no fond gave', null, [...setAside(137_500), ['1930', 12_500, 0], ['8819', 0, 12_500]], 137_500, null],
    ['beside överavskrivningar', null, [...setAside(125_000), ['8850', 50_000, 0], ['2150', 0, 50_000]], 125_000, null],
    ['beside the return of an older fond', [200_000, '2129'], [...setAside(137_500), ...takenOut(200_000, '2129')], 137_500, null],
    ['beside a return on the group account', [100_000, '2129'], [...setAside(200_000), ...takenOut(100_000, '2129', '8810')], 200_000, 163_990],
    ['on the account the older fond is returned from', [200_000, '2110'], [...setAside(187_500, '2110'), ...takenOut(200_000, '2110')], 187_500, null],
    ['beside a fond taken over and returned in the year', null, [...setAside(137_500), ['1930', 200_000, 0], ['2124', 0, 200_000], ...takenOut(200_000, '2124')], 137_500, null],
    ['as one change with the return, a cost', [100_000, '2129'], [['2129', 100_000, 0], ['8810', 37_500, 0], ['2125', 0, 137_500]], 137_500, null],
    ['as one change with the return from an account without a year', [100_000, '2110'], [['2110', 100_000, 0], ['8810', 37_500, 0], ['2125', 0, 137_500]], 137_500, null],
    ['as one change with the return, on an account without a year', [100_000, '2129'], [['2129', 100_000, 0], ['8810', 37_500, 0], ['2110', 0, 137_500]], 137_500, null],
    ['as one change with the return, a cost, and too high', [100_000, '2129'], [['2129', 100_000, 0], ['8810', 150_000, 0], ['2125', 0, 250_000]], 250_000, 163_990],
    ['as one change with the return, an income', [200_000, '2129'], [['2129', 200_000, 0], ['8810', 0, 62_500], ['2125', 0, 137_500]], 137_500, null],
    ['as one change with the return, an income, and too high', [400_000, '2129'], [['2129', 400_000, 0], ['8810', 0, 50_000], ['2125', 0, 350_000]], 350_000, 243_460],
    ['as one change with the return, on 8811', [200_000, '2129'], [['2129', 200_000, 0], ['8811', 0, 62_500], ['2125', 0, 137_500]], 137_500, null],
    ['as one change with the return, on 8811, a cost', [100_000, '2129'], [['2129', 100_000, 0], ['8811', 37_500, 0], ['2125', 0, 137_500]], 137_500, null],
    ['in a year that hands an older fond over', [100_000, '2124'], [...setAside(137_500), ['2124', 100_000, 0], ['1930', 0, 100_000]], 137_500, null],
  ])('is what was deducted, when it was booked %s', async (_how, forward, lines, amount, max) => {
    const all = books()
    if (forward) bringForward(all, ...forward)
    all.book('by-hand', lines)
    const { avsattning, proposed } = await step()
    expect(avsattning).toMatchObject({ amount, status: max === null ? 'booked' : 'needs_correction' })
    expect(avsattning?.warnings.map((text) => /högst ([\d\s]+)kr/.exec(text)?.[1].replace(/\s/g, ''))).toEqual(max === null ? [] : [String(max)])
    expect(await inInk2(all.supabase)).toEqual(max === null ? [] : [expect.stringContaining(`är ${amount} kr, men högst ${max} kr`)])
    expect(proposed).not.toHaveProperty('periodiseringsfond_avsattning')
    expect((await post({ kind: 'bolagsskatt' })).status).toBe(max === null ? 200 : 409)
  })

  it('is not the one of a räkenskapsår that ended earlier the same calendar year', async () => {
    const all = books()
    bringForward(all, 100_000, '2125')
    // 25 % of 550 000 and the 1,96 % on the 100 000.
    expect((await step()).proposed).toMatchObject({ periodiseringsfond_avsattning: 137_990 })
    all.book('returned', takenOut(100_000, '2125'))
    expect((await step()).proposed).toMatchObject({ periodiseringsfond_avsattning: 162_990 })
  })

  it.each<[string, [fond: number, account: string] | null, number]>([
    ['', null, 137_500],
    // 1,96 % on the 100 000.
    [', also beside an older fond on an account without a year', [100_000, '2110'], 137_990],
  ])('is proposed anew when all of it was taken back%s', async (_beside, forward, proposed) => {
    const all = books()
    if (forward) bringForward(all, ...forward)
    all.book('by-hand', setAside(400_000))
    all.book('back', takenOut(400_000, '2125'))
    const { avsattning, proposed: { periodiseringsfond_avsattning } } = await step()
    expect({ avsattning, periodiseringsfond_avsattning }).toEqual({ periodiseringsfond_avsattning: proposed })
  })

  it('is held on an account of the company\'s own too, and in the declaration once that has a row', async () => {
    const { supabase, tables, book } = books()
    book('by-hand', setAside(400_000, '2125', '8812'))
    expect((await step()).avsattning).toMatchObject({ amount: 400_000, status: 'needs_correction' })
    expect(await inInk2(supabase)).toEqual([])
    tables.chart_of_accounts = [{ company_id: COMPANY_ID, account_number: '8812', account_name: 'Avsättning', sru_code: '7525' }]
    expect(await inInk2(supabase)).toEqual([expect.stringContaining('är 400000 kr, men högst 137500 kr')])
  })

  it('is looked for on the account the step books it on, also when that number comes around again', () => {
    for (const year of [2025, 2029, 2031]) {
      const rows = [{ account_number: getPeriodiseringsfondCohortAccount(year), closing_credit: 100 }] as TrialBalanceRow[]
      expect(yearsAvsattning(rows, year).booked).toBe(100)
    }
  })

  it('is not proposed a second time when it did not pass the result', async () => {
    const all = books()
    bringForward(all, 100_000)
    all.book('by-hand', [['2129', 100_000, 0], ['2125', 0, 100_000]])
    // 550 000, and 1,96 % and 4 % of the 100 000.
    expect((await step()).proposed).toEqual({ bolagsskatt: 114_527 })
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
    const [text] = (await step()).avsattning!.warnings
    expect(text.replace(/\s/g, ' ')).toContain('men högst 140 625 kr får dras av')
    expect(text.replace(/\s/g, ' ')).toContain('ingår 12 500 kr som ytterligare ej avdragsgilla kostnader: är det den för höga delen av avsättningen, ta bort beloppet')
    expect((await parseJsonResponse<{ error: { message: string } }>(await post({ kind: 'bolagsskatt' }))).body.error.message).toBe(text)
    // The declaration sends an open year to the step, which asks.
    expect(await inInk2(supabase)).toEqual([expect.stringMatching(/fyll i den i bokslutet \(Dispositioner\)\. Rätta annars avsättningen där, innan [^.]* lämnas in\.$/)])
  })

  it('asks nothing of the costs Accounted adds back itself', async () => {
    const { book } = books()
    book('by-hand', [['8811', 150_000, 0], ['2125', 0, 150_000]])
    book('representation', [['6072', 12_500, 0], ['1930', 0, 12_500]])
    const text = (await step()).avsattning?.warnings.join().replace(/\s/g, ' ')
    expect(text).toContain('men högst 137 500 kr får dras av')
    expect(text).not.toContain('ytterligare ej avdragsgilla kostnader')
  })

  // 150 000 kr is booked where 137 500 kr may be deducted.
  it.each<[string, number, number, string, string | null]>([
    ['nothing was added back', 0, 137_500, '12500 kr av avsättningen i punkt 4.3c', null],
    ['what was added back is the part not deducted', 12_500, 140_625, '9375 kr av avsättningen i punkt 4.3c', 'Är de 12500 kr som lagts till som ytterligare ej avdragsgilla kostnader (punkt 4.3c) den del av avsättningen som inte får dras av, är avdraget rätt och inget behöver ändras i deklarationen. Saknas annars'],
    ['what was added back is less than that part', 12_000, 140_500, '9500 kr av avsättningen i punkt 4.3c', null],
  ])('is told in the declaration of a closed year what to do: %s', async (_what, addedBack, max, stillToAdd, inOrder) => {
    const { supabase, tables, book } = books()
    book('by-hand', [['8811', 150_000, 0], ['2125', 0, 150_000]])
    book('close', [['8999', 400_000, 0], ['2099', 0, 400_000]], { source_type: 'year_end' })
    Object.assign(tables.fiscal_periods[0], { is_closed: true, closing_entry_id: 'close' })
    tables.fiscal_period_tax_adjustments = [
      {
        company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, source_key: 'manual:non_deductible_expenses', adjustment_type: 'non_deductible_expense',
        source: 'manual', description: '', account_number: null, amount: addedBack, included: true,
      },
    ]
    const [told, ...rest] = await inInk2(supabase)
    expect(rest).toEqual([])
    expect(told).toContain(`är 150000 kr, men högst ${max} kr`)
    expect(told).toMatch(/Saknas (annars )?en skattemässig justering, eller är avsättningen för hög, rätta det i bokslutet/)
    expect(told).toContain(`tar du i stället upp justeringen som saknas, eller ${stillToAdd}, i deklarationen`)
    if (inOrder) expect(told).toContain(inOrder)
    else expect(told).not.toContain('är avdraget rätt')
  })

  it('is held against the överskott after a särskild löneskatt that is owed, and nobody is told to leave that out', async () => {
    const { tables, book, storno } = books()
    await post({ kind: 'periodiseringsfond_avsattning' })
    book('pension', [['7410', 100_000, 0], ['1930', 0, 100_000]])
    book('income-2', [['1930', 100_000, 0], ['3001', 0, 100_000]])
    // The SLP of 24 260 kr on the pension is a cost too, once it is booked.
    const { avsattning } = await step()
    expect(avsattning).toMatchObject({ status: 'needs_correction' })
    const text = avsattning?.warnings.join().replace(/\s/g, ' ')
    expect(text).toContain('men högst 131 435 kr får dras av om de föreslagna dispositionerna bokförs (')
    expect(text).toContain('(-24 260 kr))')
    expect(text).toMatch(/Saknas en skattemässig justering, fyll i den\. Återför annars avsättningen med ett storno, så föreslås en ny i steget Dispositioner\.$/)
    // One the person unticks lowers no överskott, and is not named.
    expect((await step('?skip=sarskild_loneskatt')).avsattning).toMatchObject({ status: 'booked', warnings: [] })

    storno(String(tables.journal_entries.find((row) => row.description === AVSATTNING)!.id))
    expect((await step()).proposed).toEqual({ sarskild_loneskatt: 24_260, periodiseringsfond_avsattning: 131_435, bolagsskatt: 81_225 })
  })
})
