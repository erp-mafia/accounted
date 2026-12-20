/**
 * The KU31 year of a dividend paid out later than it was decided, over the
 * rows of one company's books: the year check (ku31YearHasDividend), the door
 * that records who received it, its withdrawal, the payout step and the daily
 * job, with the real reads and the real reminder writes behind them.
 *
 * A reminder too many is the safe side, a KU31 nobody is reminded of is not:
 * every case where a year has a dividend nobody has reported must leave a
 * reminder open, however the amounts happen to fall.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

const clock = vi.hoisted(() => ({ today: '' }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => clock.today,
}))

const { createServiceClient } = await import('@/lib/supabase/server')
const { cancelDividend, ku31YearHasDividend, payDividend, recordLedgerDividend } = await import('../dividends')
const { settleKu31Deadline, raiseLedgerKu31Deadlines } = await import('../deadlines')

const COMPANY = 'company-1'
/** Another company with a 2026 dividend, old books and open reminders of its own: nothing here may count or write its rows. */
const NEIGHBOUR = 'company-2'
const ANNA = '44444444-4444-4444-8444-444444444444'
const BO = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown>
type Line = [account: string, debit: number, credit: number]
let tables: Record<string, Row[]>
let mock: ReturnType<typeof createRowsMockSupabase>
let ctx: OperationContext

/** A posted verifikat and its lines. */
function verifikat(id: string, entry_date: string, lines: Line[], over: Row = {}) {
  tables.journal_entries!.push({ id, company_id: COMPANY, entry_date, status: 'posted', source_type: 'manual', voucher_series: 'A', voucher_number: tables.journal_entries!.length + 1, description: 'Utdelning', ...over })
  lines.forEach(([account_number, debit_amount, credit_amount], i) =>
    tables.journal_entry_lines!.push({ id: `${id}-${i}`, journal_entry_id: id, account_number, debit_amount, credit_amount }),
  )
}
const decision = (id: string, day: string, amount: number) => verifikat(id, day, [['2098', amount, 0], ['2898', 0, amount]])
const payout = (id: string, day: string, amount: number) => verifikat(id, day, [['2898', amount, 0], ['1930', 0, amount]])
/** The opening balance of `day` with this debt on 2898. */
const opening = (day: string, debt: number) => verifikat(`ib-${day}`, day, [['1930', debt + 50_000, 0], ['2898', 0, debt], ['2081', 0, 50_000]], { source_type: 'opening_balance' })

/** A dividend in the register, payable on its decision day unless said otherwise. */
function dividend(decided_on: string, total_amount: number, over: Row = {}) {
  const row = {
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
  }
  tables.dividends!.push(row)
  return row
}

/** A table kept between calls: a chain's filters pick the rows its insert, update or delete works on. */
const kept = (table: string) => (chain: { method: string; args: unknown[] }[]) => {
  const rows = tables[table]!
  const one = chain.some((c) => c.method === 'single' || c.method === 'maybeSingle')
  const inserted = chain.find((c) => c.method === 'insert')
  if (inserted) {
    const row = { id: `${table}-${rows.length + 1}`, completed_at: null, dismissed_at: null, ...(inserted.args[0] as Row) }
    rows.push(row)
    return { data: one ? row : null }
  }
  const picked = rows.filter((row) =>
    chain.every(({ method, args: [column, value] }) => {
      const cell = row[String(column)] ?? null
      if (method === 'eq' || method === 'is') return cell === value
      if (method === 'neq') return cell !== value
      if (method === 'in') return (value as unknown[]).includes(cell)
      if (method === 'lt') return cell !== null && String(cell) < String(value)
      if (method === 'not') return cell !== null
      if (method === 'like') return String(cell).startsWith(String(value).replace(/%$/, ''))
      // The two .or() dividends are asked: 'a.eq.x,b.eq.x' and 'a.not.is.null,b.not.is.null'.
      if (method === 'or') return String(column).split(',').map((term) => term.split('.')).some(([c, op, v]) => (op === 'eq' ? row[c!] === v : row[c!] != null))
      return true
    }),
  )
  const updated = chain.find((c) => c.method === 'update')
  if (updated) picked.forEach((row) => Object.assign(row, updated.args[0]))
  if (chain.some((c) => c.method === 'delete')) picked.forEach((row) => rows.splice(rows.indexOf(row), 1))
  return { data: one ? (picked[0] ?? null) : picked }
}

/** A KU31 reminder raised earlier, open unless said otherwise. */
function reminder(year: number, over: Row = {}) {
  const row = { id: `r-${year}`, company_id: COMPANY, source_key: `bolaget:ku31:${year}`, due_date: `${year + 1}-01-31`, title: `Kontrolluppgift KU31 (utdelning) för inkomstår ${year}`, is_completed: false, completed_at: null, dismissed_at: null, status: 'overdue', ...over }
  tables.deadlines!.push(row)
  return row
}

const reminders = (open: boolean) =>
  tables.deadlines!
    .filter((d) => d.company_id === COMPANY && open === (!d.is_completed && !d.dismissed_at))
    .map((d) => Number(String(d.source_key).split(':')[2]))
    .sort()
/** The inkomstår somebody is reminded of, and the ones whose reminder somebody closed. */
const openYears = () => reminders(true)
const closedYears = () => reminders(false)
/** How many reminders the daily job raised. */
const dailyJob = async () => {
  const { raised, failed } = await raiseLedgerKu31Deadlines(mock.supabase as never, clock.today)
  expect(failed).toBe(0)
  return raised
}
const yearHasDividend = (year: number) => ku31YearHasDividend(mock.supabase as never, COMPANY, year)
/** From here on the database refuses to write the reminder of `year`. */
const refuseReminder = (year: number) => {
  const table = kept('deadlines')
  mock.setTable('deadlines', (chain) => {
    const inserted = chain.find((c) => c.method === 'insert')?.args[0] as Row | undefined
    return inserted?.source_key === `bolaget:ku31:${year}` ? { data: null, error: { message: 'statement timeout' } } : table(chain)
  })
}

const neighbourRows = () => JSON.stringify([tables.deadlines, tables.dividends].map((rows) => rows!.filter((row) => row.company_id === NEIGHBOUR)))
let neighbourBefore: string

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('BOLAGET_COMPANY_IDS', '*')
  clock.today = '2026-12-19'
  tables = {
    companies: [{ id: COMPANY, entity_type: 'aktiebolag', archived_at: null }],
    company_settings: [{ company_id: NEIGHBOUR, kontrolluppgifter_enabled: true }, { company_id: COMPANY, kontrolluppgifter_enabled: false }],
    journal_entries: [],
    journal_entry_lines: [],
    dividends: [],
    dividend_distributions: [],
    parties: [{ id: ANNA, company_id: COMPANY }, { id: BO, company_id: COMPANY }],
    ku31_filings: [],
    deadlines: [],
    'rpc:companies_with_dividend_payouts': [{ company_id: COMPANY }],
  }
  mock = createRowsMockSupabase(tables)
  mock.setTable('deadlines', kept('deadlines'))
  mock.setTable('dividends', kept('dividends'))
  vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: 'u1', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }

  for (const year of [2024, 2025, 2026]) reminder(year, { id: `n-${year}`, company_id: NEIGHBOUR, ...(year === 2026 ? { due_date: '2027-02-01' } : {}) })
  dividend('2026-05-20', 70_000, { id: 'n-d', company_id: NEIGHBOUR })
  verifikat('n-first', '2019-01-01', [['1930', 1_000, 0], ['2081', 0, 1_000]], { company_id: NEIGHBOUR })
  verifikat('n-paid', '2026-06-01', [['2898', 70_000, 0], ['1930', 0, 70_000]], { company_id: NEIGHBOUR })
  neighbourBefore = neighbourRows()
})

afterEach(() => expect(neighbourRows(), "the neighbour's rows").toBe(neighbourBefore))

/** Who received the payout: "Ange mottagare" under Företaget, Kapital. */
const record = (over: Row = {}) =>
  recordLedgerDividend(
    ctx,
    { decided_on: '2024-05-20', decided_by: 'arsstamma', paid_on: '2024-05-20', payout_entry_id: 'late', recipients: [{ party_id: ANNA, amount: 100_000 }], ...over },
    { dryRun: false },
  )
/** "Avbryt" on the dividend recorded last. */
const withdraw = () => cancelDividend(ctx, { dividend_id: String(tables.dividends!.at(-1)!.id) }, { dryRun: false })

describe('a dividend decided in 2024 and paid out in 2026', () => {
  beforeEach(() => {
    decision('decision', '2024-05-20', 100_000)
    payout('late', '2026-03-10', 100_000)
  })

  it('a reminder opened again keeps the words somebody wrote in it', async () => {
    const closed = reminder(2024, { is_completed: true, completed_at: '2025-01-20T10:00:00Z', notes: 'Ring revisorn' })
    await record()
    expect([openYears(), closed]).toEqual([[2024], expect.objectContaining({ is_completed: false, notes: 'Ring revisorn' })])
  })
  /** The books start after 2024: its decision is not in them. */
  const booksStartLater = () => {
    for (const table of [tables.journal_entries!, tables.journal_entry_lines!]) {
      const kept = table.filter((row) => row.id !== 'decision' && row.journal_entry_id !== 'decision')
      table.splice(0, table.length, ...kept)
    }
  }

  it('has a 2026 reminder until somebody says when it was decided: the ledger does not', async () => {
    expect(await yearHasDividend(2026)).toBe(true)
    expect(await dailyJob()).toBe(1)
    expect(openYears()).toEqual([2026])
  })

  it('moves to 2024 once recorded there: the 2026 reminder goes, and the daily job does not bring it back', async () => {
    await dailyJob()
    expect(await record()).toMatchObject({ ok: true })
    expect(await yearHasDividend(2026)).toBe(false)
    expect(await yearHasDividend(2024)).toBe(true)
    expect(openYears()).toEqual([2024])
    expect(await dailyJob()).toBe(0)
    expect(openYears()).toEqual([2024])
  })

  it('leaves no open reminder when a KU31 for 2024 has it already', async () => {
    await dailyJob()
    expect(await record({ ku31_already_filed: true })).toMatchObject({ ok: true })
    expect([openYears(), closedYears()]).toEqual([[], [2024]])
    // Filed on a person's word: an agent may put the reminder back, which 'confirmed' (Skatteverket's word) refuses.
    expect(tables.deadlines!.at(-1)).toMatchObject({ source_key: 'bolaget:ku31:2024', status: 'submitted' })
    expect(await dailyJob()).toBe(0)
    expect(openYears()).toEqual([])
  })

  it('is not accounted for by a record saved by half: 2026 is still reminded of', async () => {
    dividend('2024-05-20', 100_000, { origin: 'ledger', status: 'decided', payout_entry_id: 'late' })
    expect(await dailyJob()).toBe(1)
    expect(openYears()).toEqual([2026])
  })

  it('keeps its 2026 reminder when the one of 2024 could not be written, unless 2024 needs none', async () => {
    await dailyJob()
    refuseReminder(2024)
    expect(await record({ ku31_already_filed: false })).toMatchObject({ ok: true })
    expect(openYears()).toEqual([2026])
    await withdraw()
    await record({ ku31_already_filed: true })
    expect(openYears()).toEqual([])
  })

  describe('withdrawn', () => {
    it('gives 2026 its reminder back; 2024 keeps its own, since the ledger has its decision', async () => {
      await dailyJob()
      await record()
      expect(await withdraw()).toMatchObject({ ok: true })
      expect(tables.dividends!.at(-1)).toMatchObject({ company_id: COMPANY, status: 'cancelled' })
      expect(openYears()).toEqual([2024, 2026])
    })

    it('in books that start after 2024, 2024 keeps none', async () => {
      booksStartLater()
      await dailyJob()
      await record()
      expect(openYears()).toEqual([2024])
      await withdraw()
      expect(openYears()).toEqual([2026])
    })

    it('opens the 2026 reminder somebody ticked off while the payout was 2024\'s', async () => {
      booksStartLater()
      await record()
      reminder(2026, { is_completed: true, completed_at: '2026-12-18T10:00:00Z' })
      await withdraw()
      expect([openYears(), closedYears()]).toEqual([[2026], []])
    })

    it('leaves the 2024 reminder when the one of 2026 could not be written', async () => {
      booksStartLater()
      await record()
      refuseReminder(2026)
      await withdraw()
      expect(openYears()).toEqual([2024])
    })

    it('once the payout was reversed, nothing is left to remind of', async () => {
      booksStartLater()
      await record()
      tables.journal_entries!.find((e) => e.id === 'late')!.status = 'reversed'
      verifikat('storno', '2026-03-10', [['1930', 100_000, 0], ['2898', 0, 100_000]], { source_type: 'storno' })
      await withdraw()
      expect(openYears()).toEqual([])
    })
  })

  describe('beside a dividend of 2026 that only the ledger has, 2026 keeps its reminder, now and at the daily job', () => {
    const stays = async (over: Row = {}) => {
      await dailyJob()
      expect(await record(over)).toMatchObject({ ok: true })
      expect(openYears()).toEqual([2024, 2026])
      tables.deadlines!.splice(0, tables.deadlines!.length, ...tables.deadlines!.filter((d) => d.company_id !== COMPANY))
      expect(await dailyJob()).toBe(1)
    }
    const own: Array<{ is: string; booked: Array<[id: string, day: string, lines: Line[]]> }> = [
      { is: 'decided and still owed', booked: [['own', '2026-05-20', [['2091', 150_000, 0], ['2898', 0, 150_000]]]] },
      { is: 'decided straight from the result of the year', booked: [['own', '2026-05-20', [['2099', 150_000, 0], ['2898', 0, 100_000], ['2091', 0, 50_000]]]] },
      { is: 'paid out the same year, for as much', booked: [['own', '2026-05-20', [['2098', 100_000, 0], ['2898', 0, 100_000]]], ['own-paid', '2026-05-21', [['2898', 100_000, 0], ['1930', 0, 100_000]]]] },
      { is: 'left in the company as an aktieägartillskott, never paid out', booked: [['own', '2026-05-20', [['2098', 150_000, 0], ['2898', 0, 150_000]]], ['own-left', '2026-05-21', [['2898', 150_000, 0], ['2093', 0, 150_000]]]] },
      { is: 'decided in December and left in the company in January', booked: [['own', '2025-12-15', [['2098', 150_000, 0], ['2898', 0, 150_000]]], ['own-left', '2026-01-15', [['2898', 150_000, 0], ['2093', 0, 150_000]]]] },
      { is: 'set against the owner\'s loan account, past 2898', booked: [['own', '2026-05-20', [['2091', 150_000, 0], ['2893', 0, 150_000]]]] },
      { is: 'paid straight from eget kapital, past 2898', booked: [['own', '2026-05-20', [['2091', 150_000, 0], ['1930', 0, 150_000]]]] },
    ]
    it.each(own)('$is', async ({ booked }) => {
      for (const [id, day, lines] of booked) verifikat(id, day, lines)
      await stays()
    })

    it('decided in the verifikat that pays the old one, for as much', async () => {
      tables.journal_entry_lines!.push(
        { id: 'late-2', journal_entry_id: 'late', account_number: '2091', debit_amount: 100_000, credit_amount: 0 },
        { id: 'late-3', journal_entry_id: 'late', account_number: '2898', debit_amount: 0, credit_amount: 100_000 },
      )
      await stays()
    })

    it('paid straight from eget kapital in the verifikat that pays the old one', async () => {
      tables.journal_entry_lines!.push(
        { id: 'late-2', journal_entry_id: 'late', account_number: '2091', debit_amount: 80_000, credit_amount: 0 },
        { id: 'late-3', journal_entry_id: 'late', account_number: '1930', debit_amount: 0, credit_amount: 80_000 },
      )
      await stays()
    })

    it('paid with the old one in one transfer, which can only be recorded whole', async () => {
      decision('decision-26', '2026-02-20', 150_000)
      payout('both', '2026-04-10', 250_000)
      tables.journal_entries!.splice(tables.journal_entries!.findIndex((e) => e.id === 'late'), 1)
      await stays({ payout_entry_id: 'both', recipients: [{ party_id: ANNA, amount: 250_000 }] })
    })

    it('still owed in the opening balance of books that start during 2026', async () => {
      booksStartLater()
      opening('2026-03-01', 160_000)
      await stays()
    })
  })

  describe('beside verifikat that are no dividend of 2026, the 2026 reminder goes', () => {
    const goes = async () => {
      await dailyJob()
      expect(await record()).toMatchObject({ ok: true })
      expect(openYears()).toEqual([2024])
    }

    it('the opening balance of 1 January, with that debt and an older one', async () => {
      opening('2026-01-01', 160_000)
      verifikat('loss', '2026-01-01', [['2091', 30_000, 0], ['2099', 0, 30_000]], { source_type: 'opening_balance' })
      await goes()
    })

    it('the opening balance the books start with during 2026, with that debt alone', async () => {
      booksStartLater()
      // A draft from before is no book.
      verifikat('draft', '2025-12-01', [['1930', 1, 0], ['2081', 0, 1]], { status: 'draft' })
      opening('2026-03-01', 100_000)
      await goes()
    })

    it('the opening balance of a broken fiscal year in books that go further back', async () => {
      opening('2026-03-01', 160_000)
      await goes()
    })

    it('the result of last year moved within eget kapital, and the closing of the books', async () => {
      verifikat('moved', '2026-05-20', [['2098', 80_000, 0], ['2091', 0, 80_000]])
      verifikat('closing', '2026-12-18', [['2091', 20_000, 0], ['8999', 0, 20_000]], { source_type: 'year_end' })
      verifikat('imported', '2026-12-18', [['2099', 20_000, 0], ['8999', 0, 20_000]], { source_type: 'import' })
      verifikat('drafted', '2026-12-18', [['2091', 20_000, 0], ['1930', 0, 20_000]], { status: 'draft' })
      await goes()
    })

    it('a payout booked by mistake and reversed', async () => {
      verifikat('mistake', '2026-02-01', [['2898', 100_000, 0], ['1930', 0, 100_000]], { status: 'reversed' })
      verifikat('storno', '2026-02-02', [['1930', 100_000, 0], ['2898', 0, 100_000]], { source_type: 'storno' })
      await goes()
    })

    it('another dividend of an earlier year, booked this year straight against the owner\'s loan account', async () => {
      verifikat('set-off', '2026-01-10', [['2091', 80_000, 0], ['2893', 0, 80_000]])
      dividend('2024-11-15', 80_000, { decision_entry_id: 'set-off' })
      await goes()
    })
  })

  it('money sent back to 2898 cannot be told from a decision: the reminder stays', async () => {
    verifikat('returned', '2026-03-12', [['1930', 5_000, 0], ['2898', 0, 5_000]])
    await dailyJob()
    await record()
    expect(openYears()).toEqual([2024, 2026])
  })

  it('leaves a reminder somebody is working on as it is, of either year', async () => {
    const [earlier, late] = [2024, 2026].map((year) => reminder(year, { status: 'in_progress' }))
    await record({ ku31_already_filed: false })
    expect(openYears()).toEqual([2024, 2026])
    expect([earlier!.status, late!.status]).toEqual(['in_progress', 'in_progress'])
  })

  it('the daily job never takes a reminder away: one raised before the dividend was dated is left for a person', async () => {
    dividend('2024-05-20', 100_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'late' })
    reminder(2026, { due_date: '2027-02-01', status: 'upcoming' })
    expect(await dailyJob()).toBe(0)
    expect(openYears()).toEqual([2026])
  })
})

describe('a closed reminder answers for the dividends known when it was closed', () => {
  /** One dividend of 2026, Anna's half paid out then and Bo's in March 2027, after KU31 for 2026 was filed with Anna. */
  const untilBoIsPaid = async (closed: Row) => {
    decision('decision', '2026-05-20', 200_000)
    payout('anna', '2026-06-01', 100_000)
    expect(await record({ decided_on: '2026-05-20', paid_on: '2026-05-20', payout_entry_id: 'anna' })).toMatchObject({ ok: true })
    expect(openYears()).toEqual([2026])
    Object.assign(tables.deadlines!.at(-1)!, { status: 'confirmed', ...closed })
    clock.today = '2027-03-20'
    payout('bo', '2027-03-10', 100_000)
    expect(await dailyJob()).toBe(1)
    expect([openYears(), closedYears()]).toEqual([[2027], [2026]])
  }
  const recordBo = (ku31_already_filed?: boolean | null) =>
    record({ decided_on: '2026-05-20', paid_on: '2026-05-20', payout_entry_id: 'bo', recipients: [{ party_id: BO, amount: 100_000 }], ku31_already_filed })
  const ticked = { is_completed: true, completed_at: '2027-01-20T12:00:00.000Z' }
  const dismissed = { dismissed_at: '2027-01-20T10:00:00.000Z' }

  it.each([
    { how: 'ticked off', closed: ticked, answer: false, said: 'Bo is not on it' },
    { how: 'dismissed', closed: dismissed, answer: false, said: 'Bo is not on it' },
    { how: 'ticked off without a time', closed: { is_completed: true, completed_at: null }, answer: false, said: 'Bo is not on it' },
    { how: 'ticked off', closed: ticked, answer: null, said: 'nothing, when nobody was asked' },
    { how: 'dismissed', closed: dismissed, answer: undefined, said: 'nothing, when nobody was asked' },
  ])('$how, it is open again once somebody says $said', async ({ closed, answer }) => {
    await untilBoIsPaid(closed)
    expect(await recordBo(answer)).toMatchObject({ ok: true })
    expect([openYears(), closedYears()]).toEqual([[2026], []])
    expect(tables.deadlines!.at(-1)).toMatchObject({ source_key: 'bolaget:ku31:2026', status: 'overdue', completed_at: null, dismissed_at: null, due_date: '2027-02-01' })
    expect(await dailyJob()).toBe(0)
  })

  it('stays closed when Bo is on it too', async () => {
    await untilBoIsPaid(ticked)
    expect(await recordBo(true)).toMatchObject({ ok: true })
    expect([openYears(), closedYears()]).toEqual([[], [2026]])
  })

  it('stays closed for a payout of the year itself, recorded after the tick: it was there to report', async () => {
    decision('decision', '2026-05-20', 100_000)
    payout('anna', '2026-06-01', 100_000)
    reminder(2026, ticked)
    expect(await record({ decided_on: '2026-05-20', paid_on: '2026-05-20', payout_entry_id: 'anna' })).toMatchObject({ ok: true })
    expect([openYears(), closedYears()]).toEqual([[], [2026]])
  })

  describe('a dividend in the register, its payout of a later year linked', () => {
    const link = async (closed: Row) => {
      decision('decision', '2024-12-20', 100_000)
      payout('paid', '2025-01-10', 100_000)
      const booked = dividend('2024-12-20', 100_000, { decision_entry_id: 'decision', created_at: '2025-01-15T09:00:00.123456+00:00' })
      reminder(2024, closed)
      reminder(2025)
      expect(await payDividend(ctx, { dividend_id: String(booked.id), journal_entry_id: 'paid' }, { dryRun: false })).toMatchObject({ ok: true })
    }

    it('is on the KU31 filed after it was registered: closed stays closed, and the payout year has none', async () => {
      await link({ is_completed: true, completed_at: '2025-01-31T10:00:00Z' })
      expect([openYears(), closedYears()]).toEqual([[], [2024]])
    })

    it.each([
      { how: 'ticked off', closed: { is_completed: true, completed_at: '2025-01-10T10:00:00Z' } },
      { how: 'dismissed', closed: { dismissed_at: '2025-01-10T10:00:00Z' } },
    ])('is on none when the reminder was $how before that: it is open again', async ({ closed }) => {
      await link(closed)
      expect([openYears(), closedYears()]).toEqual([[2024], []])
    })

    it.each([
      { completed_at: '2025-01-31T10:00:00Z', dismissed_at: '2025-01-10T10:00:00Z' },
      { completed_at: '2025-01-10T10:00:00Z', dismissed_at: '2025-01-31T10:00:00Z' },
    ])('counts the last time it was closed ($completed_at, $dismissed_at)', async (closed) => {
      await link({ is_completed: true, ...closed })
      expect(closedYears()).toEqual([2024])
    })
  })

  describe('two dividends of 2024 paid out in 2026, each with its own answer', () => {
    const two = async (first: boolean | undefined, second: boolean) => {
      payout('late', '2026-03-10', 100_000)
      payout('late-2', '2026-04-10', 40_000)
      await record({ ku31_already_filed: first })
      await record({ payout_entry_id: 'late-2', recipients: [{ party_id: ANNA, amount: 40_000 }], ku31_already_filed: second })
      return openYears()
    }

    it.each([
      { first: true, second: false, open: [2024] },
      // An answer that KU31 lacks one stands until that one is withdrawn or the reminder is ticked off.
      { first: false, second: true, open: [2024] },
      // Nobody was asked about the first, so nobody has said that KU31 has it: a reminder too many.
      { first: undefined, second: true, open: [2024] },
      { first: false, second: false, open: [2024] },
      { first: true, second: true, open: [] },
    ])('KU31 is filed: $first and then $second', async ({ first, second, open }) => {
      expect(await two(first, second)).toEqual(open)
    })

    it('a tick by mistake on one that is withdrawn leaves the reminder of the other', async () => {
      expect(await two(false, true)).toEqual([2024])
      await withdraw()
      // The withdrawn one's payout waits for its recipients again, in its own year.
      expect(openYears()).toEqual([2024, 2026])
    })

    it('a tick by mistake is taken back by recording it again', async () => {
      payout('late', '2026-03-10', 100_000)
      await record({ ku31_already_filed: true })
      await withdraw()
      await record({ ku31_already_filed: false })
      expect(openYears()).toEqual([2024])
    })
  })
})

describe('"KU31 is filed already" is about every dividend of the year, not only the one recorded', () => {
  /** One dividend paid out in two transfers: 60 000 to Anna, 40 000 to Bo. */
  const toAnna = { payout_entry_id: 'late', recipients: [{ party_id: ANNA, amount: 60_000 }] }
  const toBo = { payout_entry_id: 'late-2', recipients: [{ party_id: BO, amount: 40_000 }] }

  describe('another dividend of the year is only in the ledger, its reminder open', () => {
    const of2026 = { decided_on: '2026-05-20', paid_on: '2026-05-20' }
    beforeEach(async () => {
      decision('decision', '2026-05-20', 100_000)
      decision('own', '2026-11-20', 40_000)
      payout('own-paid', '2026-12-01', 40_000)
      expect(await dailyJob()).toBe(1)
      payout('late', '2027-03-10', 100_000)
      clock.today = '2027-03-20'
    })

    it('stays open when KU31 lacks the other', async () => {
      await record({ ...of2026, ku31_already_filed: false })
      expect([openYears(), closedYears()]).toEqual([[2026], []])
    })

    it('is done when KU31 has both, and stays done when the other is recorded too', async () => {
      await record({ ...of2026, ku31_already_filed: true })
      expect([openYears(), closedYears()]).toEqual([[], [2026]])
      await record({ ...of2026, payout_entry_id: 'own-paid', recipients: [{ party_id: ANNA, amount: 40_000 }], ku31_already_filed: true })
      await dailyJob()
      expect([openYears(), closedYears()]).toEqual([[], [2026]])
    })
  })

  describe.each([
    { paid: 'the same year', day: '2024-06-10', before: [] },
    { paid: 'the same year, its reminder open', day: '2024-06-10', before: [2024] },
    { paid: 'two years later', day: '2026-03-10', before: [2026] },
  ])('a dividend of 2024 to two owners in two transfers, paid $paid', ({ day, before }) => {
    beforeEach(() => {
      decision('decision', '2024-05-20', 100_000)
      payout('late', day, 60_000)
      payout('late-2', day, 40_000)
      before.forEach((year) => reminder(year))
    })

    it('KU31 for 2024 has both: nobody is reminded of anything', async () => {
      await record({ ...toAnna, ku31_already_filed: true })
      await record({ ...toBo, ku31_already_filed: true })
      expect([openYears(), closedYears()]).toEqual([[], [2024]])
    })

    it.each([{ who: 'somebody says so', answer: false }, { who: 'nobody was asked', answer: undefined }])('KU31 for 2024 lacks one of them: 2024 has a reminder when $who', async ({ answer }) => {
      await record({ ...toAnna, ku31_already_filed: answer })
      await record({ ...toBo, ku31_already_filed: answer })
      expect(openYears()).toEqual([2024])
    })
  })

  it('a late payout recorded as not filed, withdrawn and entered again as filed', async () => {
    decision('decision', '2024-05-20', 100_000)
    payout('late', '2026-03-10', 100_000)
    await record()
    await withdraw()
    expect(openYears()).toEqual([2024, 2026])
    await record({ ku31_already_filed: true })
    expect([openYears(), closedYears()]).toEqual([[], [2024]])
  })
})

describe("the payout's year has a dividend of its own that nobody has recorded: it has a reminder too", () => {
  const two = () => {
    decision('decision', '2024-06-20', 100_000)
    payout('late', '2025-02-10', 100_000)
    decision('own', '2025-06-20', 40_000)
    payout('own-paid', '2025-06-25', 40_000)
  }

  it('a 2024 dividend paid out in 2025, beside one of 2025', async () => {
    two()
    await record()
    expect(openYears()).toEqual([2024, 2025])
  })

  it('but not again when somebody closed the one of 2025', async () => {
    two()
    reminder(2025, { is_completed: true, completed_at: '2026-01-31T10:00:00Z' })
    await record()
    expect([openYears(), closedYears()]).toEqual([[2024], [2025]])
  })

  it('both paid straight from eget kapital, which the daily job does not see', async () => {
    verifikat('late', '2026-03-10', [['2091', 100_000, 0], ['1930', 0, 100_000]])
    verifikat('own', '2026-05-20', [['2091', 40_000, 0], ['1930', 0, 40_000]])
    await record()
    expect(openYears()).toEqual([2024, 2026])
  })
})

describe('the company has the kontrolluppgifter deadline on, which covers the year to file', () => {
  beforeEach(() => {
    tables.company_settings!.find((row) => row.company_id === COMPANY)!.kontrolluppgifter_enabled = true
    payout('late', '2026-03-10', 100_000)
  })

  it.each([
    { ku31_already_filed: false, open: [2024], closed: [] },
    { ku31_already_filed: true, open: [], closed: [2024] },
  ])('an earlier year has a reminder of its own, done when its KU31 is filed ($ku31_already_filed)', async ({ ku31_already_filed, open, closed }) => {
    reminder(2026)
    await record({ ku31_already_filed })
    expect([openYears(), closedYears()]).toEqual([open, closed])
  })

  it('the year to file has none', async () => {
    await record({ decided_on: '2026-02-20', paid_on: '2026-02-20' })
    expect(await dailyJob()).toBe(0)
    expect([openYears(), closedYears()]).toEqual([[], []])
  })
})

it('a dividend of an earlier year settled long ago does not hide one of December left in the company in January', async () => {
  decision('decision-24', '2024-05-20', 50_000)
  payout('paid-24', '2024-06-01', 50_000)
  dividend('2024-05-20', 50_000, { status: 'paid', decision_entry_id: 'decision-24', payout_entry_id: 'paid-24' })
  decision('december', '2025-12-15', 150_000)
  verifikat('left', '2026-01-15', [['2898', 150_000, 0], ['2093', 0, 150_000]])
  expect(await dailyJob()).toBe(1)
  expect(openYears()).toEqual([2026])
})

it('a company that decides in December and pays in January has the reminder of each year from its own decision', async () => {
  decision('decision-25', '2025-12-15', 100_000)
  payout('paid-25', '2026-01-10', 100_000)
  dividend('2025-12-15', 100_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'paid-25' })
  expect(await dailyJob()).toBe(0)
  decision('decision-26', '2026-12-15', 100_000)
  expect(await dailyJob()).toBe(1)
})

it('a register dividend marked paid with a payout of a later year leaves no reminder there, though the daily job has moved on', async () => {
  decision('decision-24', '2024-05-20', 100_000)
  payout('paid-25', '2025-03-10', 100_000)
  const booked = dividend('2024-05-20', 100_000, { decision_entry_id: 'decision-24' })
  reminder(2025)
  // Marked as paid on the decision day: the verifikat's own year is the one that loses its reminder.
  expect(await payDividend(ctx, { dividend_id: String(booked.id), journal_entry_id: 'paid-25', paid_on: '2024-05-20' }, { dryRun: false })).toMatchObject({ ok: true })
  expect(openYears()).toEqual([2024])
})

it('a dividend booked while an empty year loses its reminder gets it back', async () => {
  reminder(2026)
  const table = kept('deadlines')
  mock.setTable('deadlines', (chain) => {
    // Booked by another call after the year was found empty: its own step finds the reminder in place.
    if (chain.some((c) => c.method === 'delete')) dividend('2026-12-19', 50_000)
    return table(chain)
  })
  await settleKu31Deadline(ctx, 2026)
  expect(openYears()).toEqual([2026])
  expect(tables.deadlines!.map((d) => d.id)).not.toContain('r-2026')
})

describe("a year with a dividend of its own keeps its reminder beside another year's", () => {
  it('two dividends of the same amount: the earlier one, paid in two transfers, does not take the later one for its payout', async () => {
    decision('decision-25', '2025-05-20', 100_000)
    dividend('2025-05-20', 100_000, { decision_entry_id: 'decision-25' })
    payout('first', '2025-06-01', 60_000)
    payout('second', '2025-07-01', 40_000)
    payout('own', '2026-06-01', 100_000)
    expect(await yearHasDividend(2026)).toBe(true)
  })

  it('the earlier dividend was paid straight from eget kapital, past 2898', async () => {
    decision('decision-25', '2025-05-20', 100_000)
    dividend('2025-05-20', 100_000, { decision_entry_id: 'decision-25' })
    verifikat('from-equity', '2025-06-01', [['2091', 100_000, 0], ['1930', 0, 100_000]])
    payout('own', '2026-06-01', 100_000)
    expect(await yearHasDividend(2026)).toBe(true)
  })

  it.each([
    { through: 'on 2898', lines: [['2898', 150_000, 0], ['1930', 0, 150_000]] as Line[] },
    { through: 'straight from eget kapital', lines: [['2091', 150_000, 0], ['1930', 0, 150_000]] as Line[] },
  ])("one transfer $through pays the earlier dividend and this year's: the earlier one accounts for its own amount only", async ({ lines }) => {
    verifikat('both', '2026-06-01', lines)
    const earlier = dividend('2025-05-20', 100_000, { status: 'paid', payout_entry_id: 'both' })
    expect(await yearHasDividend(2026)).toBe(true)
    earlier.total_amount = 150_000
    expect(await yearHasDividend(2026)).toBe(false)
  })

  it("a dividend decided now and drawn next year accounts for its decision, not for money paid out before its day", async () => {
    decision('december', '2026-12-15', 50_000)
    dividend('2026-12-15', 50_000, { payment_date: '2027-01-10', decision_entry_id: 'december', payout_entry_id: 'early', status: 'paid' })
    expect(await yearHasDividend(2026)).toBe(false)
    payout('early', '2026-12-18', 50_000)
    expect(await yearHasDividend(2026)).toBe(true)
  })

  it('a payout of the same amount that nobody linked to the earlier dividend', async () => {
    decision('decision-24', '2024-05-20', 100_000)
    dividend('2024-05-20', 100_000, { decision_entry_id: 'decision-24' })
    payout('unlinked', '2026-03-10', 100_000)
    expect(await yearHasDividend(2026)).toBe(true)
  })

  it('a second late transfer the earlier dividend does not name', async () => {
    dividend('2024-05-20', 100_000, { status: 'paid', payout_entry_id: 'first' })
    payout('first', '2026-03-10', 60_000)
    payout('second', '2026-04-10', 40_000)
    expect(await yearHasDividend(2026)).toBe(true)
  })

  it('the dividend that named the payout was cancelled', async () => {
    payout('late', '2026-03-10', 100_000)
    dividend('2024-05-20', 100_000, { status: 'cancelled', payout_entry_id: 'late' })
    expect(await yearHasDividend(2026)).toBe(true)
  })

  it('a dividend of the year itself, paid out or not', async () => {
    const own = dividend('2026-05-20', 100_000)
    expect(await yearHasDividend(2026)).toBe(true)
    own.status = 'cancelled'
    expect(await yearHasDividend(2026)).toBe(false)
  })
})
