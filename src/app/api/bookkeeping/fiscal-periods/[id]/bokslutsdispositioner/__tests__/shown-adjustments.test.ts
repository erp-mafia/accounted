/**
 * The year's tax is booked on the skattemässiga justeringar the page showed.
 * A meal on 6072 is not deductible (IL 16 kap. 2 §), so the choice made about
 * it decides the taxable result and the 20.6 % booked on it (IL 65 kap. 10 §).
 * Two people have the step open here: what one saves is neither saved over
 * nor booked unseen by the other. The step and the INK2 engine run on the same
 * books in the in-memory ledger.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
import { createTaxAdjustmentDraft, taxAdjustmentInput } from '@/lib/bokslut/tax-provision/tax-adjustment-draft'
import type { DispositionsProposal } from '@/lib/bokslut/types'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { GET, POST, PUT } from '../route'

type Amounts = [account: string, debit: number, credit: number]

/** A year with a result of 100 000 kr after a meal of 10 000 kr on 6072. */
function books() {
  const saved: LedgerRow[] = []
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
    fiscal_period_tax_adjustments: saved,
  }
  const { supabase } = createLedgerFakeDb({ companyId: COMPANY_ID, tables })
  const read = supabase.from
  // One row per source_key, as the table's unique key has it.
  supabase.from = ((table: string) =>
    table === 'fiscal_period_tax_adjustments'
      ? Object.assign(read(table), {
          upsert: async (rows: LedgerRow[]) => {
            for (const row of rows) {
              const at = saved.findIndex((old) => old.source_key === row.source_key)
              if (at < 0) saved.push(row)
              else saved[at] = row
            }
            return { error: null }
          },
        })
      : read(table)) as typeof read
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
      lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
      ...entry,
    })
    lines.forEach(([account_number, debit_amount, credit_amount], index) => {
      tables.journal_entry_lines.push({
        id: `${id}-${index}`, journal_entry_id: id, company_id: COMPANY_ID, dimensions: {}, account_number, debit_amount, credit_amount,
      })
    })
  }
  /** What somebody else does while the first voucher from now on is posted. */
  let meanwhile: (() => Promise<unknown>) | null = null
  vi.mocked(createJournalEntry).mockImplementation(async (_supabase, _companyId, _userId, input) => {
    const during = meanwhile
    meanwhile = null
    await during?.()
    const id = `booked-${tables.journal_entries.length}`
    book(id, input.lines.map((row): Amounts => [row.account_number, row.debit_amount ?? 0, row.credit_amount ?? 0]), {
      description: input.description, source_type: input.source_type, source_id: input.source_id ?? null,
    })
    return { id } as Awaited<ReturnType<typeof createJournalEntry>>
  })
  book('income', [['1930', 110_000, 0], ['3001', 0, 110_000]])
  book('meal', [['6072', 10_000, 0], ['1930', 0, 10_000]])

  const debited = (account: string) =>
    tables.journal_entry_lines.filter((row) => row.account_number === account).reduce((sum, row) => sum + Number(row.debit_amount), 0)
  const taxBooked = () => debited('8910')
  const ink2 = async () => {
    const { ink2s } = await generateINK2Declaration(supabase as never, COMPANY_ID, PERIOD_ID)
    return ink2s['7653']
  }
  return { book, taxBooked, debited, ink2, whilePosting: (work: () => Promise<unknown>) => { meanwhile = work } }
}

const url = '/api/bookkeeping/fiscal-periods/period-1/bokslutsdispositioner'
const idParams = { params: Promise.resolve({ id: PERIOD_ID }) }
type Answer = { data: DispositionsProposal; error?: { code: string; message: string } }

/** The step as somebody opens it, with the avsättning to periodiseringsfond left out: what it shows, and what it sends. */
async function open() {
  const load = async () => {
    const request = createMockRequest(url, { searchParams: { skip: 'periodiseringsfond_avsattning' } })
    return (await parseJsonResponse<Answer>(await GET(request, idParams))).body.data
  }
  let shown = await load()
  const saved = () => createTaxAdjustmentDraft(shown.taxAdjustments)
  const shownAdjustments = () => taxAdjustmentInput(saved())
  return {
    ticked: (account = '6072') => saved().detectedAccounts[account],
    tax: () => shown.proposals.find((row) => row.kind === 'bolagsskatt')?.amount,
    reload: async () => { shown = await load() },
    save: async (change: { tick?: boolean; cost?: string }, account = '6072') => {
      const draft = {
        ...saved(),
        ...(change.cost === undefined ? {} : { nonDeductibleExpenses: change.cost }),
        detectedAccounts: { ...saved().detectedAccounts, ...(change.tick === undefined ? {} : { [account]: change.tick }) },
      }
      const body = { ...taxAdjustmentInput(draft), shownAdjustments: shownAdjustments() }
      const answer = await parseJsonResponse<Answer>(await PUT(createMockRequest(url, { method: 'PUT', body }), idParams))
      if (answer.status === 200) shown = await load()
      return answer
    },
    book: async (...before: object[]) => {
      const body = { items: [...before, { kind: 'bolagsskatt' }], shownAdjustments: shownAdjustments() }
      return parseJsonResponse<Answer>(await POST(createMockRequest(url, { method: 'POST', body }), idParams))
    },
  }
}

beforeEach(() => vi.clearAllMocks())

describe('the skattemässiga justeringar a page showed, when somebody else has saved others', () => {
  it('books no tax on an untick the page never showed, and books it once the page shows it', async () => {
    const { taxBooked, ink2 } = books()
    const page = await open()
    const colleague = await open()
    expect([page.ticked(), page.tax()]).toEqual([true, 22_660])

    expect((await colleague.save({ tick: false })).status).toBe(200)
    const refused = await page.book()
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code).toBe('TAX_ADJUSTMENTS_CHANGED')
    expect(taxBooked()).toBe(0)

    await page.reload()
    expect([page.ticked(), page.tax()]).toEqual([false, 20_600])
    expect((await page.book()).status).toBe(200)
    expect(taxBooked()).toBe(20_600)
    expect(await ink2()).toBe(0)
  })

  it('saves nothing over the untick, and both choices stand once the page has shown it', async () => {
    const { ink2 } = books()
    const page = await open()
    const colleague = await open()
    await colleague.save({ tick: false })

    const refused = await page.save({ cost: '3000' })
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code).toBe('TAX_ADJUSTMENTS_CHANGED')
    expect(await ink2()).toBe(0)

    await page.reload()
    expect((await page.save({ cost: '3000' })).status).toBe(200)
    expect([page.ticked(), page.tax()]).toEqual([false, 21_218])
    expect(await ink2()).toBe(3_000)
  })

  it('books no tax on an untick a colleague saves while the dispositions before the tax are posted', async () => {
    const { taxBooked, debited, whilePosting } = books()
    const page = await open()
    const colleague = await open()
    whilePosting(() => colleague.save({ tick: false }))

    const refused = await page.book({ kind: 'periodiseringsfond_avsattning', desiredAmount: 10_000 })
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code).toBe('TAX_ADJUSTMENTS_CHANGED')
    expect([debited('8811'), taxBooked()]).toEqual([10_000, 0])

    await page.reload()
    expect([page.ticked(), page.tax()]).toEqual([false, 18_540])
    expect((await page.book()).status).toBe(200)
    expect(taxBooked()).toBe(18_540)
  })

  it('books no avsättning on an untick saved while the särskild löneskatt before it is posted', async () => {
    const { book, debited, whilePosting } = books()
    book('pension', [['7410', 20_000, 0], ['1930', 0, 20_000]])
    const page = await open()
    const colleague = await open()
    whilePosting(() => colleague.save({ tick: false }))

    const refused = await page.book({ kind: 'sarskild_loneskatt' }, { kind: 'periodiseringsfond_avsattning', desiredAmount: 10_000 })
    expect(refused.status).toBe(409)
    expect([debited('7533') > 0, debited('8811')]).toEqual([true, 0])
  })

  it('books no tax on an answer about an account the page never showed', async () => {
    const { book, taxBooked } = books()
    const page = await open()
    book('other cost', [['6992', 5_000, 0], ['1930', 0, 5_000]])
    await (await open()).save({ tick: false }, '6992')
    expect((await page.book()).status).toBe(409)
    expect(taxBooked()).toBe(0)

    await page.reload()
    expect([page.ticked('6992'), page.tax()]).toEqual([false, 21_630])
    expect((await page.book()).status).toBe(200)
    expect(taxBooked()).toBe(21_630)
  })

  it('keeps an untick when its voucher is reversed before a page that shows the old tick saves', async () => {
    const { book } = books()
    const page = await open()
    await (await open()).save({ tick: false })
    book('meal reversed', [['1930', 10_000, 0], ['6072', 0, 10_000]])

    expect((await page.save({ cost: '3000' })).status).toBe(409)
    await page.reload()
    expect((await page.save({ cost: '3000' })).status).toBe(200)

    book('meal again', [['6072', 10_000, 0], ['1930', 0, 10_000]])
    await page.reload()
    expect([page.ticked(), page.tax()]).toEqual([false, 21_218])
  })

  it('lets a page go on when a colleague saved the same, and after its own save', async () => {
    const { taxBooked } = books()
    const page = await open()
    await (await open()).save({})
    expect((await page.save({ tick: false })).status).toBe(200)
    expect((await page.book()).status).toBe(200)
    expect(taxBooked()).toBe(20_600)
  })

  it('takes a request that does not say what it showed as before', async () => {
    const { taxBooked } = books()
    await (await open()).save({ tick: false })
    const answer = await POST(createMockRequest(url, { method: 'POST', body: { items: [{ kind: 'bolagsskatt' }] } }), idParams)
    expect(answer.status).toBe(200)
    expect(taxBooked()).toBe(20_600)
  })
})
