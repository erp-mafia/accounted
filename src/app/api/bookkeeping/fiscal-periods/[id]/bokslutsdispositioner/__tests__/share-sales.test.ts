/**
 * What the year-end step books is what it showed, in a year with a share
 * sale. INK2S 4.7 and 4.8 move the taxable result, and with it the
 * bolagsskatt and the 25 % cap of the periodiseringsfond. The preview (GET)
 * and the booking (POST) run here on the same books in the in-memory ledger,
 * where each voucher POST books is added.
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
import type { ShareSaleAnswer } from '@/lib/reports/ink2/share-sale-answers'
import { taxedSalesBasis } from '@/lib/reports/ink2/share-sales'
import type { ProposedDisposition } from '@/lib/bokslut/types'
import { GET, POST } from '../route'

type Line = { account_number: string; debit_amount: number; credit_amount: number }

const line = (account_number: string, debit_amount: number, credit_amount: number): Line => ({ account_number, debit_amount, credit_amount })

interface Year {
  /** The result of the share sale booked in 2025, beside a result of 550 000 kr, and what was sold. */
  sale: [result: number, answer: ShareSaleAnswer]
  /** A förlust on a kapitalplacering in 2024, with no vinst to deduct it from. */
  lossOf2024?: number
  /** 4.7 e and f as the company confirmed them; the proposals when left out. */
  confirmed?: { '7658': number; '7757': number }
  /** The avsättning typed in the step; the proposed one when left out. */
  typed?: number
  /** A bolagsskatt the step booked before, which its storno has taken back. */
  stornoed?: number
}

function books({ sale: [saleResult, answer], lossOf2024, stornoed, confirmed }: Year): Record<string, LedgerRow[]> {
  const basis = taxedSalesBasis([{ entryId: 'sale', voucher: null, date: '2025-06-01', description: 'sale', accounts: ['8221'], result: saleResult }], lossOf2024 ?? 0)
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
    ink2_declaration_inputs: [
      {
        company_id: COMPANY_ID,
        fiscal_period_id: PERIOD_ID,
        field_values: confirmed ?? {},
        confirmed_against: confirmed ? { '7658': basis, '7757': basis } : {},
        share_sales: { sale: answer },
      },
    ],
  }
  if (lossOf2024) {
    tables.fiscal_periods.push({
      ...tables.fiscal_periods[0], id: 'period-2024', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31',
    })
    tables.ink2_declaration_inputs.push({
      company_id: COMPANY_ID, fiscal_period_id: 'period-2024', field_values: {}, share_sales: { 'sale-2024': 'kapitalplacering' },
    })
    add(tables, 'sale-2024', '2024-06-01', [line('8221', lossOf2024, 0), line('1350', 0, lossOf2024)], 'manual', 'period-2024')
  }
  add(tables, 'capital', '2025-01-02', [line('1930', 25_000, 0), line('2081', 0, 25_000)])
  add(tables, 'income', '2025-03-01', [line('1930', 550_000, 0), line('3001', 0, 550_000)])
  add(tables, 'bought', '2025-04-01', [line('1350', 100_000, 0), line('1930', 0, 100_000)])
  add(tables, 'sale', '2025-06-01', [
    line('1930', 100_000 + saleResult, 0),
    line('1350', 0, 100_000),
    saleResult > 0 ? line('8221', 0, saleResult) : line('8221', -saleResult, 0),
  ])
  if (stornoed) {
    add(tables, 'tax', '2025-12-31', [line('8910', stornoed, 0), line('2512', 0, stornoed)], 'year_end')
    add(tables, 'storno', '2025-12-31', [line('2512', stornoed, 0), line('8910', 0, stornoed)], 'storno')
    const [tax, storno] = tables.journal_entries.slice(-2)
    Object.assign(tax, { status: 'reversed', source_id: PERIOD_ID })
    Object.assign(storno, { reverses_id: 'tax' })
  }
  return tables
}

function add(
  tables: Record<string, LedgerRow[]>,
  id: string,
  entry_date: string,
  lines: Line[],
  source_type = 'manual',
  fiscal_period_id = PERIOD_ID,
) {
  tables.journal_entries.push({
    id,
    company_id: COMPANY_ID,
    fiscal_period_id,
    entry_date,
    description: id,
    voucher_series: 'A',
    voucher_number: tables.journal_entries.length + 1,
    status: 'posted',
    source_type,
    source_id: null,
    reverses_id: null,
    correction_of_id: null,
  })
  lines.forEach((row, index) => {
    tables.journal_entry_lines.push({ id: `${id}-${index}`, journal_entry_id: id, company_id: COMPANY_ID, dimensions: {}, ...row })
  })
}

const url = '/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner'
const idParams = { params: Promise.resolve({ id: PERIOD_ID }) }

/** What the step shows, and what POST books. */
async function shownAndBooked(year: Year) {
  const tables = books(year)
  const { supabase } = createLedgerFakeDb({ companyId: COMPANY_ID, tables })
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

  const preview = await parseJsonResponse<{ data: { proposals: ProposedDisposition[] } }>(await GET(createMockRequest(url), idParams))
  expect(preview.status).toBe(200)
  const amounts = (rows: Array<{ kind: string; amount: number }>) =>
    Object.fromEntries(rows.map(({ kind, amount }) => [kind, amount]))
  const shown = amounts(preview.body.data.proposals)

  const booked: Array<{ kind: string; amount: number }> = []
  vi.mocked(createJournalEntry).mockImplementation(async (_supabase, _companyId, _userId, input) => {
    const id = `booked-${booked.length}`
    const lines = input.lines.map((row) => line(row.account_number, row.debit_amount ?? 0, row.credit_amount ?? 0))
    add(tables, id, input.entry_date, lines, input.source_type)
    booked.push({
      kind: lines.some((row) => row.account_number === '8910') ? 'bolagsskatt' : 'periodiseringsfond_avsattning',
      amount: lines.reduce((sum, row) => sum + row.debit_amount, 0),
    })
    return { id } as Awaited<ReturnType<typeof createJournalEntry>>
  })
  const items = [
    { kind: 'periodiseringsfond_avsattning', desiredAmount: year.typed ?? shown.periodiseringsfond_avsattning },
    { kind: 'bolagsskatt' },
  ]
  const response = await POST(createMockRequest(url, { method: 'POST', body: { items } }), idParams)
  expect(response.status).toBe(200)

  // The step as it reads afterwards, with its word on each booked amount.
  const after = await parseJsonResponse<{ data: { completedDispositions: Array<{ kind: string; status: string }> } }>(
    await GET(createMockRequest(url), idParams),
  )
  return { shown, booked: amounts(booked), toCorrect: after.body.data.completedDispositions.filter((row) => row.status === 'needs_correction') }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

describe('bokslutsdispositioner in a year with a share sale', () => {
  // The taxable result, before the avsättning, by what was sold:
  it.each<[string, Year, number]>([
    ['a tax free vinst on näringsbetingade andelar', { sale: [50_000, 'naringsbetingad'] }, 550_000],
    ['the same, with an avsättning typed above the 25 % that may be set aside', { sale: [50_000, 'naringsbetingad'], typed: 150_000 }, 550_000],
    ['the same, after the storno of a tax booked as if the vinst were taxed', { sale: [50_000, 'naringsbetingad'], stornoed: 95_275 }, 550_000],
    ['a förlust on näringsbetingade andelar that is not deducted', { sale: [-50_000, 'naringsbetingad'] }, 550_000],
    ['a taxed vinst on a kapitalplacering', { sale: [50_000, 'kapitalplacering'] }, 600_000],
    ['a taxed vinst that takes the förlust of the year before', { sale: [50_000, 'kapitalplacering'], lossOf2024: 30_000 }, 570_000],
    [
      'a förlust of the year before confirmed above the vinst, which takes no more than itself',
      { sale: [50_000, 'kapitalplacering'], lossOf2024: 80_000, confirmed: { '7658': 50_000, '7757': 80_000 } },
      550_000,
    ],
    ['a förlust on a kapitalplacering with no vinst to deduct it from', { sale: [-50_000, 'kapitalplacering'] }, 550_000],
    ['a sale that is no share sale', { sale: [50_000, 'annat'] }, 600_000],
  ])('books the bolagsskatt and the avsättning it showed: %s', async (_what, year, taxable) => {
    const { shown, booked, toCorrect } = await shownAndBooked(year)
    expect(shown.periodiseringsfond_avsattning).toBe(taxable * 0.25)
    expect(shown.bolagsskatt).toBe(Math.floor(taxable * 0.75 * 0.206))
    expect(booked).toEqual(shown)
    expect(toCorrect).toEqual([])
  })

  it.each([
    ['the bolagsskatt', [{ kind: 'periodiseringsfond_avsattning', desiredAmount: 1_000 }, { kind: 'bolagsskatt' }]],
    ['the deferred tax', [{ kind: 'uppskjuten_skatt_kap29' }]],
  ])('books nothing when an earlier year cannot be read, not even the items before %s', async (_tax, taxItems) => {
    const tables = books({ sale: [50_000, 'kapitalplacering'], lossOf2024: 30_000 })
    // Only a K3 year has a deferred tax.
    tables.companies[0].accounting_framework = 'k3'
    add(tables, 'pension', '2025-05-01', [line('7412', 10_000, 0), line('1930', 0, 10_000)])
    const { supabase } = createLedgerFakeDb({ companyId: COMPANY_ID, tables })
    const answer = supabase.rpc.getMockImplementation()!
    supabase.rpc.mockImplementation((name, args = {}) =>
      args.p_fiscal_period_id === 'period-2024'
        ? Promise.resolve({ data: null, error: { message: 'canceling statement due to statement timeout' } })
        : answer(name, args),
    )
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const items = [{ kind: 'sarskild_loneskatt' }, ...taxItems]
    const response = await POST(createMockRequest(url, { method: 'POST', body: { items } }), idParams)
    expect(response.status).toBe(503)
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})
