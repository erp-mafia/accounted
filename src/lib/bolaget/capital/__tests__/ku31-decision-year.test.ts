/**
 * The daily KU31 reminder (raiseLedgerKu31Deadlines) over the rows of one
 * company's books, with the real year check (ku31YearHasDividend) and the
 * real reminder writes: a year whose dividend was decided in it and paid out
 * later, or never, gets its reminder; the answer of the two reads that name
 * the companies is read past 1,000 rows; and a reminder somebody closed is
 * opened again by a dividend booked after it was closed, never by the payout
 * of one it already knew.
 *
 * The three reads are answered from the rows as their SQL reads them
 * (companies_with_dividend_payouts, companies_with_dividend_decisions,
 * companies_with_equity_payouts_among), at most 1,000 rows an answer, as PostgREST
 * answers. A dividend paid with no line on 2898 (straight from eget kapital)
 * gets the reminder of the year it was paid, an owner's withdrawal that is no
 * dividend does not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

const clock = vi.hoisted(() => ({ today: '' }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => clock.today,
}))

const { createServiceClient } = await import('@/lib/supabase/server')
const { ku31YearHasDividend } = await import('../dividends')
const { raiseLedgerKu31Deadlines } = await import('../deadlines')

const COMPANY = 'company-1'
const MAX_ROWS = 1000

type Row = Record<string, unknown>
type Line = [account: string, debit: number, credit: number]
let tables: Record<string, Row[]>
let mock: ReturnType<typeof createRowsMockSupabase>

/** A posted verifikat and its lines, booked on its own day unless said otherwise. */
function verifikat(id: string, entry_date: string, lines: Line[], over: Row = {}) {
  const booked = `${entry_date}T12:00:00.000Z`
  tables.journal_entries!.push({ id, company_id: COMPANY, entry_date, status: 'posted', source_type: 'manual', voucher_series: 'A', voucher_number: tables.journal_entries!.length + 1, description: 'Utdelning', created_at: booked, committed_at: booked, ...over })
  lines.forEach(([account_number, debit_amount, credit_amount], i) =>
    tables.journal_entry_lines!.push({ id: `${id}-${i}`, journal_entry_id: id, account_number, debit_amount, credit_amount, created_at: String(over.committed_at ?? booked) }),
  )
}
const decision = (id: string, day: string, amount: number, over: Row = {}) => verifikat(id, day, [['2098', amount, 0], ['2898', 0, amount]], over)
const payout = (id: string, day: string, amount: number, over: Row = {}) => verifikat(id, day, [['2898', amount, 0], ['1930', 0, amount]], over)

/** A dividend in the register, payable on its decision day unless said otherwise. */
function dividend(decided_on: string, total_amount: number, over: Row = {}) {
  tables.dividends!.push({
    id: `d-${tables.dividends!.length + 1}`,
    company_id: COMPANY,
    origin: 'register',
    status: 'booked',
    decided_on,
    payment_date: decided_on,
    total_amount,
    amount_per_share: null,
    decision_entry_id: null,
    payout_entry_id: null,
    created_at: `${decided_on}T09:00:00+00:00`,
    ...over,
  })
}

/** The reminders, kept between calls: a write lands on the rows its filters pick. */
function keptDeadlines(chain: { method: string; args: unknown[] }[]) {
  const rows = tables.deadlines!
  const one = chain.some((c) => c.method === 'single' || c.method === 'maybeSingle')
  const inserted = chain.find((c) => c.method === 'insert')
  if (inserted) {
    const row = { id: `r-new-${rows.length + 1}`, completed_at: null, dismissed_at: null, ...(inserted.args[0] as Row) }
    rows.push(row)
    return { data: one ? row : null, error: null }
  }
  const picked = rows.filter((row) =>
    chain.every(({ method, args: [column, value] }) => {
      if (method === 'eq' || method === 'is') return (row[String(column)] ?? null) === value
      if (method === 'in') return (value as unknown[]).includes(row[String(column)])
      return true
    }),
  )
  const updated = chain.find((c) => c.method === 'update')
  if (updated) picked.forEach((row) => Object.assign(row, updated.args[0]))
  return { data: one ? (picked[0] ?? null) : picked, error: null }
}

/** A KU31 reminder raised earlier, open unless said otherwise. */
function reminder(year: number, over: Row = {}) {
  tables.deadlines!.push({ id: `r-${year}`, company_id: COMPANY, source_key: `bolaget:ku31:${year}`, due_date: `${year + 1}-01-31`, title: `Kontrolluppgift KU31 (utdelning) för inkomstår ${year}`, is_completed: false, completed_at: null, dismissed_at: null, status: 'upcoming', ...over })
}

const reminders = (open: boolean) =>
  tables.deadlines!
    .filter((d) => d.company_id === COMPANY && open === (!d.is_completed && !d.dismissed_at))
    .map((d) => Number(String(d.source_key).split(':')[2]))
    .sort()
const openYears = () => reminders(true)
const closedYears = () => reminders(false)

const dailyJob = async () => {
  const result = await raiseLedgerKu31Deadlines(mock.supabase as never, clock.today)
  expect(result.failed).toBe(0)
  return result
}

/** The verifikat of one company that are posted, between two days, of a source that is an event. */
function postedBetween(companyId: string, from: string, to: string, notEvents: readonly string[]) {
  return tables.journal_entries!.filter((e) => e.company_id === companyId && e.status === 'posted' && !notEvents.includes(String(e.source_type)) && String(e.entry_date) >= from && String(e.entry_date) <= to)
}
const linesOf = (entryId: unknown) => tables.journal_entry_lines!.filter((l) => l.journal_entry_id === entryId)
const companyIds = () => [...new Set(tables.journal_entries!.map((e) => String(e.company_id)))]

/** An RPC's company list as PostgREST answers it: ordered as asked, the range asked for, at most 1,000 rows. */
function answered(ids: string[], chain: { method: string; args: unknown[] }[]) {
  const rows = [...ids].sort().map((company_id) => ({ company_id }))
  const range = chain.find((c) => c.method === 'range')
  const from = range ? Number(range.args[0]) : 0
  const to = range ? Number(range.args[1]) + 1 : rows.length
  return { data: rows.slice(from, Math.min(to, from + MAX_ROWS)), error: null }
}
/** Companies the payout read answers before this one, with nothing else in the tables. */
let extraPayers: string[] = []

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('BOLAGET_COMPANY_IDS', '*')
  clock.today = '2026-12-19'
  extraPayers = []
  tables = {
    companies: [{ id: COMPANY, entity_type: 'aktiebolag', archived_at: null }],
    company_settings: [{ company_id: COMPANY, kontrolluppgifter_enabled: false }],
    journal_entries: [],
    journal_entry_lines: [],
    dividends: [],
    dividend_distributions: [],
    ku31_filings: [],
    deadlines: [],
  }
  mock = createRowsMockSupabase(tables)
  mock.setTable('deadlines', keptDeadlines)
  // companies_with_dividend_payouts: a posted verifikat, no storno, debiting 2898.
  mock.setTable('rpc:companies_with_dividend_payouts', (chain) => {
    const { p_from, p_to } = chain[0]!.args[0] as { p_from: string; p_to: string }
    const paying = companyIds().filter((id) => postedBetween(id, p_from, p_to, ['storno']).some((e) => linesOf(e.id).some((l) => l.account_number === '2898' && Number(l.debit_amount) > 0)))
    return answered([...paying, ...extraPayers], chain)
  })
  // companies_with_dividend_decisions: a posted verifikat of an event crediting 2898 and debiting one of the accounts given.
  mock.setTable('rpc:companies_with_dividend_decisions', (chain) => {
    const { p_from, p_to, p_decided_from, p_not_events } = chain[0]!.args[0] as { p_from: string; p_to: string; p_decided_from: string[]; p_not_events: string[] }
    const deciding = companyIds().filter((id) =>
      postedBetween(id, p_from, p_to, p_not_events).some((e) => {
        const lines = linesOf(e.id)
        return lines.some((l) => l.account_number === '2898' && Number(l.credit_amount) > 0) && lines.some((l) => p_decided_from.includes(String(l.account_number)) && Number(l.debit_amount) > 0)
      }),
    )
    return answered(deciding, chain)
  })
  // companies_with_equity_payouts_among: of the companies asked about, a posted verifikat of an event debiting one of the accounts paid from and crediting one outside fritt eget kapital and 2898.
  mock.setTable('rpc:companies_with_equity_payouts_among', (chain) => {
    const { p_company_ids, p_from, p_to, p_paid_from, p_decided_from, p_not_events } = chain[0]!.args[0] as { p_company_ids: string[]; p_from: string; p_to: string; p_paid_from: string[]; p_decided_from: string[]; p_not_events: string[] }
    const paying = companyIds().filter((id) => p_company_ids.includes(id) &&
      postedBetween(id, p_from, p_to, p_not_events).some((e) => {
        const lines = linesOf(e.id)
        return lines.some((l) => p_paid_from.includes(String(l.account_number)) && Number(l.debit_amount) > 0) && lines.some((l) => Number(l.credit_amount) > 0 && l.account_number !== '2898' && !p_decided_from.includes(String(l.account_number)))
      }),
    )
    return answered(paying, chain)
  })
  vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
})

describe('a dividend decided in a year and not paid out in it', () => {
  it('decided in December 2025 and paid out in January 2026: 2025 is reminded of in January', async () => {
    decision('decision', '2025-12-15', 100_000)
    payout('payout', '2026-01-15', 100_000)
    clock.today = '2026-01-20'
    expect(await dailyJob()).toMatchObject({ year: 2025, raised: 1 })
    expect(openYears()).toEqual([2025])
  })

  it('decided in December and not paid out yet: the year is reminded of', async () => {
    decision('decision', '2026-12-10', 60_000)
    expect(await dailyJob()).toMatchObject({ year: 2026, raised: 1 })
    expect(openYears()).toEqual([2026])
  })

  it('decided and never paid out: the year is reminded of', async () => {
    decision('decision', '2026-05-20', 60_000)
    expect(await dailyJob()).toMatchObject({ raised: 1 })
  })

  it('none when the register says the stämma decided a payment day next year', async () => {
    decision('decision', '2026-12-10', 60_000)
    dividend('2026-12-10', 60_000, { payment_date: '2027-01-15', decision_entry_id: 'decision' })
    expect(await dailyJob()).toMatchObject({ raised: 0 })
    expect(openYears()).toEqual([])
  })

  it('none for a decision reversed by storno, an opening balance or a year-end entry', async () => {
    decision('decision', '2026-05-20', 60_000, { status: 'reversed' })
    verifikat('storno', '2026-05-21', [['2898', 60_000, 0], ['2098', 0, 60_000]], { source_type: 'storno' })
    decision('ib', '2026-01-01', 40_000, { source_type: 'opening_balance' })
    decision('bokslut', '2026-12-31', 40_000, { source_type: 'year_end' })
    expect(await dailyJob()).toMatchObject({ raised: 0 })
  })

  it('none for a credit on 2898 that is no decision: a transfer that came back', async () => {
    verifikat('back', '2026-06-01', [['1930', 5_000, 0], ['2898', 0, 5_000]])
    expect(await dailyJob()).toMatchObject({ raised: 0 })
  })
})

describe('a dividend paid with no line on 2898', () => {
  it('paid straight from eget kapital to the bank (D 2091 / K 1930): the year it was paid is reminded of', async () => {
    verifikat('equity', '2026-06-01', [['2091', 50_000, 0], ['1930', 0, 50_000]])
    expect(await dailyJob()).toMatchObject({ year: 2026, raised: 1 })
    expect(openYears()).toEqual([2026])
  })

  it("set against the owner's loan account (D 2098 / K 2893): the year is reminded of", async () => {
    verifikat('equity', '2026-06-01', [['2098', 50_000, 0], ['2893', 0, 50_000]])
    expect(await dailyJob()).toMatchObject({ raised: 1 })
  })

  it('a reminder somebody closed opens again for one booked after it was closed', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    verifikat('equity', '2026-11-05', [['2091', 30_000, 0], ['1930', 0, 30_000]])
    expect(await dailyJob()).toMatchObject({ reopened: 1 })
    expect(openYears()).toEqual([2026])
  })

  it('a reminder closed after one was booked stays closed', async () => {
    verifikat('equity', '2026-03-01', [['2091', 30_000, 0], ['1930', 0, 30_000]])
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    expect(await dailyJob()).toMatchObject({ reopened: 0 })
    expect(closedYears()).toEqual([2026])
  })

  it('none for a resultatdisposition (D 2098 / K 2091) or a fondemission (D 2091 / K 2081)', async () => {
    verifikat('disposition', '2026-05-20', [['2098', 120_000, 0], ['2091', 0, 120_000]])
    verifikat('bonus-issue', '2026-06-01', [['2091', 25_000, 0], ['2081', 0, 25_000]])
    expect(await dailyJob()).toMatchObject({ raised: 0 })
    expect(openYears()).toEqual([])
  })

  it("none for an owner's withdrawal in an aktiebolag that is no dividend (D 2893 / K 1930)", async () => {
    verifikat('loan', '2026-06-01', [['2893', 20_000, 0], ['1930', 0, 20_000]])
    expect(await dailyJob()).toMatchObject({ raised: 0 })
  })

  it("none for an enskild firma's eget uttag (D 2013 / K 1930)", async () => {
    tables.companies = [{ id: COMPANY, entity_type: 'enskild_firma', archived_at: null }]
    verifikat('uttag', '2026-06-01', [['2013', 20_000, 0], ['1930', 0, 20_000]])
    expect(await dailyJob()).toMatchObject({ raised: 0 })
  })

  it('none for one reversed by storno', async () => {
    verifikat('equity', '2026-06-01', [['2091', 50_000, 0], ['1930', 0, 50_000]], { status: 'reversed' })
    verifikat('storno', '2026-06-02', [['1930', 50_000, 0], ['2091', 0, 50_000]], { source_type: 'storno' })
    expect(await dailyJob()).toMatchObject({ raised: 0 })
  })

  it("none when the register names it as the payout of an earlier year's dividend", async () => {
    verifikat('equity', '2026-01-15', [['2091', 50_000, 0], ['1930', 0, 50_000]])
    dividend('2025-12-15', 50_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'equity' })
    expect(await dailyJob()).toMatchObject({ raised: 0 })
  })
})

describe('the companies the two reads name, past the first 1,000', () => {
  it('a paying company after 1,000 others gets its reminder', async () => {
    extraPayers = Array.from({ length: MAX_ROWS + 5 }, (_, i) => `0000-${String(i).padStart(5, '0')}`)
    payout('payout', '2026-06-01', 100_000)
    expect(await dailyJob()).toMatchObject({ raised: 1 })
    expect(openYears()).toEqual([2026])
  })
})

describe('a reminder somebody closed', () => {
  beforeEach(() => {
    decision('first', '2026-03-01', 100_000)
    payout('first-paid', '2026-03-10', 100_000)
  })

  it('opens again for a second dividend booked after it was ticked off', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z', status: 'submitted', notes: 'Lämnad' })
    decision('second', '2026-11-05', 30_000)
    payout('second-paid', '2026-11-06', 30_000)
    const { raised, reopened } = await dailyJob()
    expect(openYears()).toEqual([2026])
    expect({ raised, reopened }).toEqual({ raised: 0, reopened: 1 })
    expect(tables.deadlines![0]).toMatchObject({ notes: 'Lämnad', completed_at: null })
  })

  it('opens again for a December decision not paid out, booked after it was dismissed', async () => {
    reminder(2026, { dismissed_at: '2026-04-01T10:00:00Z' })
    decision('second', '2026-12-10', 30_000)
    await dailyJob()
    expect(openYears()).toEqual([2026])
  })

  it('opens again for a second payout nobody has decided in the books', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    payout('second-paid', '2026-11-06', 30_000)
    await dailyJob()
    expect(openYears()).toEqual([2026])
  })

  it('stays closed when nothing was booked after it', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    await dailyJob()
    expect(closedYears()).toEqual([2026])
  })

  it('stays closed for the payout of a decision it knew', async () => {
    tables.journal_entries!.splice(1)
    tables.journal_entry_lines!.splice(2)
    reminder(2026, { dismissed_at: '2026-03-02T10:00:00Z' })
    payout('first-paid', '2026-03-10', 100_000)
    await dailyJob()
    expect(closedYears()).toEqual([2026])
  })

  it('stays closed for a dividend of an earlier year paid out after it, named in the register', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    payout('late', '2026-11-06', 50_000)
    dividend('2025-05-20', 50_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'late', created_at: '2026-11-07T09:00:00Z' })
    await dailyJob()
    expect(closedYears()).toEqual([2026])
  })

  it("opens again for a new decision while an earlier year's payout booked after it takes the opening debt down", async () => {
    tables.journal_entries!.splice(0)
    tables.journal_entry_lines!.splice(0)
    verifikat('ib', '2026-03-01', [['1930', 150_000, 0], ['2898', 0, 100_000], ['2081', 0, 50_000]], { source_type: 'opening_balance' })
    decision('d1', '2026-04-01', 50_000)
    reminder(2026, { is_completed: true, completed_at: '2026-04-02T10:00:00Z' })
    payout('old-paid', '2026-05-01', 100_000)
    dividend('2025-05-20', 100_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'old-paid', created_at: '2025-06-01T09:00:00Z' })
    decision('d2', '2026-06-01', 80_000)
    payout('d2-paid', '2026-06-02', 80_000)
    await dailyJob()
    expect(openYears()).toEqual([2026])
  })

  it("opens again for a payout nobody decided in the books, while an earlier year's payout booked after it took the opening debt", async () => {
    tables.journal_entries!.splice(0)
    tables.journal_entry_lines!.splice(0)
    verifikat('ib', '2026-03-01', [['1930', 150_000, 0], ['2898', 0, 100_000], ['2081', 0, 50_000]], { source_type: 'opening_balance' })
    decision('d1', '2026-04-01', 50_000)
    reminder(2026, { is_completed: true, completed_at: '2026-04-02T10:00:00Z' })
    payout('old-paid', '2026-05-01', 100_000)
    dividend('2025-05-20', 100_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'old-paid', created_at: '2025-06-01T09:00:00Z' })
    payout('p2', '2026-06-02', 80_000)
    await dailyJob()
    expect(openYears()).toEqual([2026])
  })

  it('opens again for a dividend an inline rättelse added to a verifikat booked before it was closed', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    verifikat('old', '2026-02-01', [['1930', 30_000, 0], ['2098', 0, 30_000]])
    tables.journal_entry_lines!.push(
      { id: 'old-added-1', journal_entry_id: 'old', account_number: '2098', debit_amount: 30_000, credit_amount: 0, created_at: '2026-11-05T10:00:00Z' },
      { id: 'old-added-2', journal_entry_id: 'old', account_number: '2898', debit_amount: 0, credit_amount: 30_000, created_at: '2026-11-05T10:00:00Z' },
    )
    await dailyJob()
    expect(openYears()).toEqual([2026])
  })

  it('keeps a removal somebody made while the daily job was reading', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-04-01T10:00:00Z' })
    decision('second', '2026-11-05', 30_000)
    mock.setTable('deadlines', (chain) => {
      if (chain.some((c) => c.method === 'update')) tables.deadlines![0]!.dismissed_at = '2026-12-19T08:00:00Z'
      return keptDeadlines(chain)
    })
    expect(await dailyJob()).toMatchObject({ reopened: 0 })
    expect(tables.deadlines![0]).toMatchObject({ is_completed: true, dismissed_at: '2026-12-19T08:00:00Z' })
  })

  it('a verifikat dated in the year but booked before it was closed opens nothing', async () => {
    reminder(2026, { is_completed: true, completed_at: '2026-12-15T10:00:00Z' })
    decision('second', '2026-11-05', 30_000, { committed_at: '2026-12-14T10:00:00Z' })
    await dailyJob()
    expect(closedYears()).toEqual([2026])
  })
})

describe('one verifikat named by a dividend of an earlier year (POST /api/bolaget/capital/dividends/ledger takes decision_entry_id)', () => {
  it("as its decision, while it also pays this year's dividend straight from eget kapital: the year keeps its reminder", async () => {
    verifikat('both', '2026-03-01', [['2091', 180_000, 0], ['2898', 0, 100_000], ['1930', 0, 80_000]])
    payout('old-paid', '2026-03-05', 100_000)
    dividend('2024-05-20', 100_000, { origin: 'ledger', status: 'paid', decision_entry_id: 'both', payout_entry_id: 'old-paid' })
    expect(await ku31YearHasDividend(mock.supabase as never, COMPANY, 2026)).toBe(true)
  })

  it('as its decision and its payout, in books that start with the debt: the year has no dividend', async () => {
    verifikat('ib', '2026-03-01', [['1930', 150_000, 0], ['2898', 0, 100_000], ['2081', 0, 50_000]], { source_type: 'opening_balance' })
    payout('old-paid', '2026-04-01', 100_000)
    dividend('2024-05-20', 100_000, { origin: 'ledger', status: 'paid', decision_entry_id: 'old-paid', payout_entry_id: 'old-paid' })
    expect(await ku31YearHasDividend(mock.supabase as never, COMPANY, 2026)).toBe(false)
  })

  it('as its decision and its payout, a verifikat that books both: the year has no dividend', async () => {
    verifikat('both', '2026-04-01', [['2098', 100_000, 0], ['2898', 0, 100_000], ['2898', 100_000, 0], ['1930', 0, 100_000]])
    dividend('2024-05-20', 100_000, { origin: 'ledger', status: 'paid', decision_entry_id: 'both', payout_entry_id: 'both' })
    expect(await ku31YearHasDividend(mock.supabase as never, COMPANY, 2026)).toBe(false)
  })
})
