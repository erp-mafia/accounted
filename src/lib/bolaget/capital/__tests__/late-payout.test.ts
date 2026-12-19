/**
 * The KU31 year of a dividend paid out later than it was decided, over the
 * rows of one company's books: the year check (ku31YearHasDividend), the door
 * that records who received it, its withdrawal and the daily job, with the
 * real reads and the real reminder writes behind them.
 *
 * A reminder too many is the safe side, a KU31 nobody is reminded of is not:
 * every case where the year has a dividend of its own must keep its reminder,
 * however the amounts happen to fall.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-12-19',
}))

const { createServiceClient } = await import('@/lib/supabase/server')
const { cancelDividend, ku31YearHasDividend, payDividend, recordLedgerDividend } = await import('../dividends')
const { dropEmptyKu31Deadline, raiseLedgerKu31Deadlines } = await import('../deadlines')

const COMPANY = 'company-1'
const ANNA = '44444444-4444-4444-8444-444444444444'

type Row = Record<string, unknown>
let tables: Record<string, Row[]>
let mock: ReturnType<typeof createRowsMockSupabase>
let ctx: OperationContext

/** A posted verifikat and its lines, each [account, debit, credit]. */
function verifikat(id: string, entry_date: string, lines: Array<[string, number, number]>, source_type = 'manual') {
  tables.journal_entries!.push({ id, company_id: COMPANY, entry_date, status: 'posted', source_type, voucher_series: 'A', voucher_number: tables.journal_entries!.length + 1, description: 'Utdelning' })
  lines.forEach(([account_number, debit_amount, credit_amount], i) =>
    tables.journal_entry_lines!.push({ id: `${id}-${i}`, journal_entry_id: id, account_number, debit_amount, credit_amount }),
  )
}
const decision = (id: string, day: string, amount: number) => verifikat(id, day, [['2098', amount, 0], ['2898', 0, amount]])
const payout = (id: string, day: string, amount: number) => verifikat(id, day, [['2898', amount, 0], ['1930', 0, amount]])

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
    const row = { id: `${table}-${rows.length + 1}`, ...(inserted.args[0] as Row) }
    rows.push(row)
    return { data: one ? row : null }
  }
  const picked = rows.filter((row) =>
    chain.every(({ method, args: [column, value] }) => {
      const cell = row[String(column)] ?? null
      if (method === 'eq' || method === 'is') return cell === value
      if (method === 'neq') return cell !== value
      if (method === 'in') return (value as unknown[]).includes(cell)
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

/** An open KU31 reminder raised earlier. */
function reminder(year: number, over: Row = {}) {
  const row = { id: `r-${year}`, company_id: COMPANY, source_key: `bolaget:ku31:${year}`, due_date: `${year + 1}-01-31`, title: `Kontrolluppgift KU31 (utdelning) för inkomstår ${year}`, is_completed: false, dismissed_at: null, status: 'overdue', ...over }
  tables.deadlines!.push(row)
  return row
}

/** The KU31 reminders as [inkomstår, done]. */
const reminders = () => tables.deadlines!.map((d) => [Number(String(d.source_key).split(':')[2]), d.is_completed]).sort()
const dailyJob = async () => {
  const { raised, removed, failed } = await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-19')
  return { raised, removed, failed }
}
const yearHasDividend = (year: number) => ku31YearHasDividend(mock.supabase as never, COMPANY, year)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('BOLAGET_COMPANY_IDS', '*')
  tables = {
    companies: [{ id: COMPANY, entity_type: 'aktiebolag', archived_at: null }],
    company_settings: [{ company_id: COMPANY, kontrolluppgifter_enabled: false }],
    journal_entries: [],
    journal_entry_lines: [],
    dividends: [],
    dividend_distributions: [],
    parties: [{ id: ANNA, company_id: COMPANY }],
    ku31_filings: [],
    deadlines: [],
    'rpc:companies_with_dividend_payouts': [{ company_id: COMPANY }],
  }
  mock = createRowsMockSupabase(tables)
  mock.setTable('deadlines', kept('deadlines'))
  mock.setTable('dividends', kept('dividends'))
  vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: 'u1', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
})

describe('a dividend decided in 2024 and paid out in 2026', () => {
  const record = (over: Row = {}) =>
    recordLedgerDividend(
      ctx,
      { decided_on: '2024-05-20', decided_by: 'arsstamma', paid_on: '2024-05-20', payout_entry_id: 'late', recipients: [{ party_id: ANNA, amount: 100_000 }], ...over },
      { dryRun: false },
    )

  beforeEach(() => {
    decision('decision', '2024-05-20', 100_000)
    payout('late', '2026-03-10', 100_000)
  })

  it('has a 2026 reminder until somebody says when it was decided: the ledger does not', async () => {
    expect(await yearHasDividend(2026)).toBe(true)
    expect(await dailyJob()).toEqual({ raised: 1, removed: 0, failed: 0 })
    expect(reminders()).toEqual([[2026, false]])
  })

  it('moves to 2024 once recorded there: the 2026 reminder goes, and the daily job does not bring it back', async () => {
    await dailyJob()
    expect(await record()).toMatchObject({ ok: true })
    expect(await yearHasDividend(2026)).toBe(false)
    expect(await yearHasDividend(2024)).toBe(true)
    expect(reminders()).toEqual([[2024, false]])
    expect(await dailyJob()).toEqual({ raised: 0, removed: 0, failed: 0 })
    expect(reminders()).toEqual([[2024, false]])
  })

  it('leaves no open reminder when KU31 for 2024 was filed already', async () => {
    await dailyJob()
    expect(await record({ ku31_already_filed: true })).toMatchObject({ ok: true })
    expect(reminders()).toEqual([[2024, true]])
    expect(await dailyJob()).toEqual({ raised: 0, removed: 0, failed: 0 })
    expect(reminders()).toEqual([[2024, true]])
  })

  /** "Avbryt" on the dividend recorded last. */
  const withdraw = () => cancelDividend(ctx, { dividend_id: String(tables.dividends!.at(-1)!.id) }, { dryRun: false })
  /** The books start after 2024: its decision is not in them, only the debt, if that. */
  const booksStartLater = () => {
    tables.journal_entries!.splice(0, 1)
    tables.journal_entry_lines!.splice(0, 2)
    expect(tables.journal_entries!.map((e) => e.id)).not.toContain('decision')
  }

  it('gets its 2026 reminder back when the record is withdrawn; 2024 keeps its own, since the ledger has its decision', async () => {
    await dailyJob()
    await record()
    expect(await withdraw()).toMatchObject({ ok: true })
    expect(tables.dividends!.map((d) => d.status)).toEqual(['cancelled'])
    expect(reminders()).toEqual([[2024, false], [2026, false]])
  })

  it('withdrawn in books that start after 2024, 2024 keeps none of its own', async () => {
    booksStartLater()
    await dailyJob()
    await record()
    expect(reminders()).toEqual([[2024, false]])
    await withdraw()
    expect(reminders()).toEqual([[2026, false]])
  })

  it('withdrawn once the payout was reversed, nothing is left to remind of', async () => {
    booksStartLater()
    await record()
    tables.journal_entries!.find((e) => e.id === 'late')!.status = 'reversed'
    verifikat('storno', '2026-03-10', [['1930', 100_000, 0], ['2898', 0, 100_000]], 'storno')
    await withdraw()
    expect(reminders()).toEqual([])
  })

  describe('beside a dividend of 2026 that only the ledger has: 2026 keeps its reminder, now and after the daily job', () => {
    const stays = async (over: Row = {}) => {
      await dailyJob()
      expect(await record(over)).toMatchObject({ ok: true })
      expect(reminders()).toEqual([[2024, false], [2026, false]])
      expect(await dailyJob()).toEqual({ raised: 0, removed: 0, failed: 0 })
      tables.deadlines!.length = 0
      expect(await dailyJob()).toEqual({ raised: 1, removed: 0, failed: 0 })
    }

    it('decided and still owed', async () => {
      verifikat('decision-26', '2026-05-20', [['2091', 150_000, 0], ['2898', 0, 150_000]])
      await stays()
    })

    it('decided straight from the result of the year', async () => {
      verifikat('decision-26', '2026-05-20', [['2099', 150_000, 0], ['2898', 0, 100_000], ['2091', 0, 50_000]])
      await stays()
    })

    it('decided and left in the company as an aktieägartillskott, never paid out', async () => {
      decision('decision-26', '2026-05-20', 150_000)
      verifikat('kept', '2026-05-21', [['2898', 150_000, 0], ['2093', 0, 150_000]])
      await stays()
    })

    it('decided in the verifikat that pays the old one, for as much', async () => {
      tables.journal_entry_lines!.push(
        { id: 'late-2', journal_entry_id: 'late', account_number: '2091', debit_amount: 100_000, credit_amount: 0 },
        { id: 'late-3', journal_entry_id: 'late', account_number: '2898', debit_amount: 0, credit_amount: 100_000 },
      )
      await stays()
    })

    it('paid with the old one in one transfer, which can only be recorded whole', async () => {
      decision('decision-26', '2026-02-20', 150_000)
      payout('both', '2026-04-10', 250_000)
      tables.journal_entries!.splice(tables.journal_entries!.findIndex((e) => e.id === 'late'), 1)
      await stays({ payout_entry_id: 'both', recipients: [{ party_id: ANNA, amount: 250_000 }] })
    })
  })

  it('a credit on 2898 that takes nothing from eget kapital is no dividend of 2026: money sent back, or the debt the books open with', async () => {
    await dailyJob()
    verifikat('returned', '2026-03-12', [['1930', 5_000, 0], ['2898', 0, 5_000]])
    verifikat('ib', '2026-01-01', [['1930', 60_000, 0], ['2091', 40_000, 0], ['2898', 0, 100_000]], 'opening_balance')
    await record()
    expect(reminders()).toEqual([[2024, false]])
  })

  describe('whether KU31 for 2024 was filed, asked again', () => {
    const secondPayout = () => {
      payout('late-2', '2026-04-10', 40_000)
      return { payout_entry_id: 'late-2', recipients: [{ party_id: ANNA, amount: 40_000 }] }
    }

    it('a second dividend of 2024 that was not in it puts the closed reminder back', async () => {
      await record({ ku31_already_filed: true })
      expect(reminders()).toEqual([[2024, true]])
      expect(await record({ ...secondPayout(), ku31_already_filed: false })).toMatchObject({ ok: true })
      expect(reminders()).toEqual([[2024, false]])
      expect(tables.deadlines![0]).toMatchObject({ status: 'overdue', completed_at: null })
    })

    it('so does the same record entered again without it, after a tick by mistake', async () => {
      await record({ ku31_already_filed: true })
      await withdraw()
      await record({ ku31_already_filed: false })
      expect(reminders().filter(([year]) => year === 2024)).toEqual([[2024, false]])
    })

    it('leaves the reminder a person ticked off under Deadlines, or dismissed, as they left it', async () => {
      const done = reminder(2024, { is_completed: true })
      await record({ ku31_already_filed: false })
      expect(reminders()).toEqual([[2024, true]])
      Object.assign(done, { status: 'confirmed', dismissed_at: '2026-11-01T00:00:00Z' })
      await record({ ...secondPayout(), ku31_already_filed: false })
      expect(reminders()).toEqual([[2024, true]])
    })
  })

  it('takes away a 2026 reminder raised before this rule, but not one somebody is working on', async () => {
    dividend('2024-05-20', 100_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'late' })
    const raised = reminder(2026, { due_date: '2027-02-01', status: 'in_progress' })
    expect(await dailyJob()).toEqual({ raised: 0, removed: 0, failed: 0 })
    expect(reminders()).toEqual([[2026, false]])
    raised.status = 'upcoming'
    expect(await dailyJob()).toEqual({ raised: 0, removed: 1, failed: 0 })
    expect(reminders()).toEqual([])
  })
})

it('a company that decides in December and pays in January has the reminder of each year from its own decision', async () => {
  decision('decision-25', '2025-12-15', 100_000)
  payout('paid-25', '2026-01-10', 100_000)
  dividend('2025-12-15', 100_000, { origin: 'ledger', status: 'paid', payout_entry_id: 'paid-25' })
  expect(await dailyJob()).toEqual({ raised: 0, removed: 0, failed: 0 })
  decision('decision-26', '2026-12-15', 100_000)
  expect(await dailyJob()).toEqual({ raised: 1, removed: 0, failed: 0 })
})

it('a register dividend marked paid with a payout of a later year leaves no reminder there, though the daily job has moved on', async () => {
  decision('decision-24', '2024-05-20', 100_000)
  payout('paid-25', '2025-03-10', 100_000)
  const booked = dividend('2024-05-20', 100_000, { decision_entry_id: 'decision-24' })
  reminder(2025)
  expect(await payDividend(ctx, { dividend_id: String(booked.id), journal_entry_id: 'paid-25' }, { dryRun: false })).toMatchObject({ ok: true })
  expect(reminders()).toEqual([[2024, false]])
})

it('a dividend booked while an empty year loses its reminder gets it back', async () => {
  reminder(2026)
  const table = kept('deadlines')
  mock.setTable('deadlines', (chain) => {
    // Booked by another call after the year was found empty: its own step finds the reminder in place.
    if (chain.some((c) => c.method === 'delete')) dividend('2026-12-19', 50_000)
    return table(chain)
  })
  await dropEmptyKu31Deadline(ctx, 2026)
  expect(reminders()).toEqual([[2026, false]])
  expect(tables.deadlines![0]).not.toMatchObject({ id: 'r-2026' })
})

describe("a year with a dividend of its own keeps its reminder beside an earlier year's", () => {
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

  it("one transfer pays the earlier dividend and this year's: the earlier one accounts for its own amount only", async () => {
    payout('both', '2026-06-01', 150_000)
    const earlier = dividend('2025-05-20', 100_000, { status: 'paid', payout_entry_id: 'both' })
    expect(await yearHasDividend(2026)).toBe(true)
    earlier.total_amount = 150_000
    expect(await yearHasDividend(2026)).toBe(false)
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
