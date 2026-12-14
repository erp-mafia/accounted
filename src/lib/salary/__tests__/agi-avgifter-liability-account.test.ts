import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { addDaysIso } from '@/lib/dates/iso'
import {
  AVGIFTER_LIABILITY_ACCOUNTS,
  findAvgifterLiabilityAccount,
  findAvgifterLiabilityAccounts,
  pickAvgifterLiabilityAccount,
  type AvgifterLiabilityEntry,
} from '../agi/avgifter-liability-account'

// accounted#68: the skattekonto's AGI draw must clear the account the
// company's own avgifter liability sits on, 2731 (the salary module) or the
// group account 2730 (other payroll systems, SIE history), never the other.

type Line = { account_number: string; debit_amount: number; credit_amount: number }

const credit = (account_number: string, amount: number): Line => ({
  account_number,
  debit_amount: 0,
  credit_amount: amount,
})
const debit = (account_number: string, amount: number): Line => ({
  account_number,
  debit_amount: amount,
  credit_amount: 0,
})
const entry = (entry_date: string, ...lines: Line[]): AvgifterLiabilityEntry => ({
  entry_date,
  journal_entry_lines: lines,
})

describe('AVGIFTER_LIABILITY_ACCOUNTS', () => {
  it('names the salary module account and the BAS group account', () => {
    expect(AVGIFTER_LIABILITY_ACCOUNTS).toEqual(['2731', '2730'])
  })
})

describe('pickAvgifterLiabilityAccount', () => {
  it('answers 2730 when the payroll books the liability on the group account (the bug case)', () => {
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-09-25', credit('2730', 22319)),
        entry('2026-09-12', debit('2730', 21645)),
      ]),
    ).toBe('2730')
  })

  it('answers 2731 after a salary run here', () => {
    expect(pickAvgifterLiabilityAccount([entry('2026-09-25', credit('2731', 9426.5))])).toBe('2731')
  })

  it('takes the newest booking when the company moved from 2730 to 2731', () => {
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-03-25', credit('2731', 9426)),
        entry('2026-02-12', debit('2730', 8800)),
        entry('2026-01-25', credit('2730', 8800)),
      ]),
    ).toBe('2731')
  })

  it('skips draws and payments (debits only) to reach the liability booking', () => {
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-10-12', debit('2731', 5000)),
        entry('2026-09-30', credit('2730', 5000)),
      ]),
    ).toBe('2730')
  })

  it('follows a move between the two accounts to the account it moves the liability to', () => {
    // The company moved its open liability onto 2731: the next draw clears it there.
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-09-30', debit('2730', 6284), credit('2731', 6284)),
        entry('2026-09-25', credit('2730', 3142)),
      ]),
    ).toBe('2731')
    // The other way: the wrong draws moved off 2731 onto the liability on 2730.
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-09-30', debit('2731', 96569), credit('2730', 96569)),
        entry('2026-09-25', credit('2731', 100)),
      ]),
    ).toBe('2730')
  })

  it('skips an ingående balans that carries the liability on both accounts', () => {
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-01-01', credit('2730', 1200), credit('2731', 800), debit('1930', 2000)),
        entry('2025-12-25', credit('2731', 800)),
      ]),
    ).toBe('2731')
  })

  it('answers null when the newest date books the liability on both accounts', () => {
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-09-25', credit('2730', 100)),
        entry('2026-09-25', credit('2731', 200)),
        entry('2026-08-25', credit('2731', 200)),
      ]),
    ).toBeNull()
  })

  it('answers null with no liability booking at all', () => {
    expect(pickAvgifterLiabilityAccount([])).toBeNull()
    expect(pickAvgifterLiabilityAccount([entry('2026-09-12', debit('2731', 100))])).toBeNull()
  })

  it('counts an ingående balans that carries the liability on one account', () => {
    expect(
      pickAvgifterLiabilityAccount([
        entry('2026-01-01', credit('2730', 18000), debit('1930', 18000)),
      ]),
    ).toBe('2730')
  })

  it('ignores lines on other accounts and an entry with no lines', () => {
    expect(
      pickAvgifterLiabilityAccount([
        { entry_date: '2026-09-26', journal_entry_lines: null },
        entry('2026-09-25', debit('7510', 3142), credit('2730', 3142)),
      ]),
    ).toBe('2730')
  })
})

describe('findAvgifterLiabilityAccount', () => {
  it('reads the newest posted liability bookings before the cutoff, without skattekonto or storno verifikat', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [entry('2026-09-25', credit('2730', 22319))] })

    const account = await findAvgifterLiabilityAccount(
      supabase as unknown as SupabaseClient,
      'company-1',
      '2026-10-12',
    )

    expect(account).toBe('2730')
    expect(findCall('journal_entries', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['status', 'posted'])
    expect(findCall('journal_entries', 'not')).toEqual(['source_type', 'in', '(system,storno)'])
    expect(findCall('journal_entries', 'lte')).toEqual(['entry_date', '2026-10-12'])
    expect(findCall('journal_entries', 'gte')).toEqual(['entry_date', '2025-09-12'])
    expect(findCall('journal_entries', 'in')).toEqual(['journal_entry_lines.account_number', ['2731', '2730']])
    expect(findCall('journal_entries', 'order')).toEqual(['entry_date', { ascending: false }])
  })

  it('answers null on a failed read so the caller keeps its account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'boom' } })
    expect(
      await findAvgifterLiabilityAccount(supabase as unknown as SupabaseClient, 'company-1', '2026-10-12'),
    ).toBeNull()
  })
})

// The skattekonto list asks for the account of every event date on its page.
// One get_entries_with_account_lines call answers them all; each date must
// get exactly what its own read (findAvgifterLiabilityAccount) answers.
describe('findAvgifterLiabilityAccounts: one read for every date, the same answer as each date read alone', () => {
  type Status = 'draft' | 'posted' | 'reversed' | 'cancelled'
  interface Verifikat {
    id: string
    entry_date: string
    status: Status
    source_type: string
    lines: Array<{ id: string; account_number: string; debit_amount: number; credit_amount: number }>
  }

  let seq = 0
  const verifikat = (
    entry_date: string,
    lines: Array<[string, number]>,
    overrides: Partial<Pick<Verifikat, 'status' | 'source_type'>> = {},
  ): Verifikat => {
    seq += 1
    const id = `je-${String(seq).padStart(4, '0')}`
    return {
      id,
      entry_date,
      status: 'posted',
      source_type: 'manual',
      ...overrides,
      lines: lines.map(([account_number, amount], i) => ({
        id: `${id}-${i}`,
        account_number,
        debit_amount: amount > 0 ? amount : 0,
        credit_amount: amount < 0 ? -amount : 0,
      })),
    }
  }

  /** Books over three years: 2730 first, then 2731, with everything the read must leave out. */
  function books(): Verifikat[] {
    seq = 0
    const out: Verifikat[] = []
    // 2023-12: the liability on 2730.
    out.push(verifikat('2023-12-20', [['7510', 4000], ['2730', -4000]]))
    // 2024: a payment on 2731 every week, unique days: more than 50 in the lookback, none a credit.
    for (let day = '2024-01-02'; day <= '2024-12-31'; day = addDaysIso(day, 7)) {
      out.push(verifikat(day, [['2731', 150], ['1930', -150]]))
    }
    // 2025-01..09: salaries credit 2730, the draws are skattekonto verifikat (left out).
    for (let m = 1; m <= 9; m += 1) {
      const mm = String(m).padStart(2, '0')
      out.push(verifikat(`2025-${mm}-25`, [['7510', 3142], ['2730', -3142]]))
      out.push(verifikat(`2025-${mm}-12`, [['2730', 3142], ['1630', -3142]], { source_type: 'system' }))
    }
    // 2025-10 onward: the salary run here, on 2731.
    for (let m = 10; m <= 21; m += 1) {
      const y = m <= 12 ? 2025 : 2026
      const mm = String(m <= 12 ? m : m - 12).padStart(2, '0')
      out.push(verifikat(`${y}-${mm}-25`, [['7510', 9426], ['2731', -9426]]))
      out.push(verifikat(`${y}-${mm}-12`, [['2731', 9426], ['1630', -9426]], { source_type: 'system' }))
    }
    // An ingående balans that carries both accounts: credits both, says nothing.
    out.push(verifikat('2026-01-01', [['2730', -1200], ['2731', -800], ['2099', 2000]], { source_type: 'opening_balance' }))
    // Credits on 2730 the read must not count: a storno, a reversed, a draft and a cancelled verifikat.
    out.push(verifikat('2026-03-01', [['7510', 500], ['2730', -500]], { source_type: 'storno' }))
    out.push(verifikat('2026-04-10', [['7510', 500], ['2730', -500]], { status: 'reversed' }))
    out.push(verifikat('2026-05-10', [['7510', 500], ['2730', -500]], { status: 'draft' }))
    out.push(verifikat('2026-05-11', [['7510', 500], ['2730', -500]], { status: 'cancelled' }))
    // A move of the open liability from 2731 to 2730 (an omföring), and one back the next month.
    out.push(verifikat('2026-06-30', [['2731', 6284], ['2730', -6284]]))
    out.push(verifikat('2026-07-31', [['2730', 6284], ['2731', -6284]]))
    // A credit on 2730 the day the salary credits 2731: no single answer.
    out.push(verifikat('2026-08-25', [['7510', 100], ['2730', -100]]))
    // Verifikat on other accounts only.
    out.push(verifikat('2026-02-02', [['1930', 100], ['3001', -100]]))
    return out
  }

  /**
   * The per-date read as PostgREST runs it: posted, source_type not in the
   * list (NULL left out), the window, an inner embed of the lines on the
   * accounts, newest first, the limit. Same-day verifikat come in the reverse
   * of their id order, as the database may give them.
   */
  function perDateRead(ledger: Verifikat[], chain: Array<{ method: string; args: unknown[] }>) {
    let rows = [...ledger]
    let accounts: string[] = []
    let limit = Infinity
    for (const { method, args } of chain) {
      const [column, value] = args as [string, unknown]
      if (method === 'eq' && column === 'status') rows = rows.filter((e) => e.status === value)
      if (method === 'not' && column === 'source_type' && value === 'in') {
        const list = String(args[2]).replace(/[()]/g, '').split(',')
        rows = rows.filter((e) => e.source_type !== null && !list.includes(e.source_type))
      }
      if (method === 'lte' && column === 'entry_date') rows = rows.filter((e) => e.entry_date <= String(value))
      if (method === 'gte' && column === 'entry_date') rows = rows.filter((e) => e.entry_date >= String(value))
      if (method === 'in' && column === 'journal_entry_lines.account_number') accounts = value as string[]
      if (method === 'limit') limit = Number(column)
    }
    const data = rows
      .map((e) => ({ id: e.id, entry_date: e.entry_date, journal_entry_lines: e.lines.filter((l) => accounts.includes(l.account_number)) }))
      .filter((e) => e.journal_entry_lines.length > 0)
      .sort((a, b) => (a.entry_date > b.entry_date ? -1 : a.entry_date < b.entry_date ? 1 : a.id > b.id ? -1 : 1))
      .slice(0, limit)
      .map(({ entry_date, journal_entry_lines }) => ({
        entry_date,
        journal_entry_lines: journal_entry_lines.map(({ account_number, debit_amount, credit_amount }) => ({ account_number, debit_amount, credit_amount })),
      }))
    return { data }
  }

  /** public.get_entries_with_account_lines (20261023094040) over the same books. */
  function oneCall(ledger: Verifikat[], params: Record<string, unknown>) {
    const accounts = params.p_accounts as string[]
    const statuses = params.p_statuses as string[]
    const data = ledger
      .filter(
        (e) =>
          (e.status === 'posted' || e.status === 'reversed') &&
          statuses.includes(e.status) &&
          e.entry_date >= String(params.p_start) &&
          e.entry_date <= String(params.p_end) &&
          e.lines.some((l) => accounts.includes(l.account_number)),
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((e) => ({
        id: e.id,
        voucher_series: 'A',
        voucher_number: 1,
        entry_date: e.entry_date,
        description: 'Verifikat',
        status: e.status,
        source_type: e.source_type,
        source_id: null,
        reverses_id: null,
        correction_of_id: null,
        lines: e.lines
          .filter((l) => params.p_all_lines || accounts.includes(l.account_number))
          .sort((a, b) => (a.account_number < b.account_number ? -1 : a.account_number > b.account_number ? 1 : a.id < b.id ? -1 : 1)),
      }))
    return { data }
  }

  function database(ledger: Verifikat[], call: 'answers' | 'missing' | 'fails' = 'answers') {
    let perDateReads = 0
    let calls = 0
    const mock = createTableMockSupabase({
      journal_entries: (chain) => {
        perDateReads += 1
        return perDateRead(ledger, chain)
      },
      'rpc:get_entries_with_account_lines': (chain) => {
        calls += 1
        if (call === 'missing') return { error: { code: 'PGRST202', message: 'Could not find the function' } }
        if (call === 'fails') return { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
        return oneCall(ledger, chain[0].args[0] as Record<string, unknown>)
      },
    })
    return {
      supabase: mock.supabase as unknown as SupabaseClient,
      perDateReads: () => perDateReads,
      calls: () => calls,
    }
  }

  /** Every 1st, 12th, 25th and 26th from 2023-12 to 2026-10, and the days around each booking above. */
  function cutoffs(ledger: Verifikat[]): string[] {
    const days = new Set<string>()
    for (let d = '2023-12-01'; d <= '2026-10-31'; d = addDaysIso(d, 1)) {
      if (['01', '12', '25', '26'].includes(d.slice(8))) days.add(d)
    }
    for (const e of ledger) {
      days.add(addDaysIso(e.entry_date, -1))
      days.add(e.entry_date)
      days.add(addDaysIso(e.entry_date, 1))
    }
    return [...days].sort()
  }

  it('answers every date exactly as its own read does, in one call', async () => {
    const ledger = books()
    const dates = cutoffs(ledger)

    const alone = database(ledger)
    const expected = new Map<string, string | null>()
    for (const d of dates) expected.set(d, await findAvgifterLiabilityAccount(alone.supabase, 'company-1', d))

    const together = database(ledger)
    const answered = await findAvgifterLiabilityAccounts(together.supabase, 'company-1', dates)

    expect(answered).toEqual(expected)
    expect(together.calls()).toBe(1)
    expect(together.perDateReads()).toBe(0)
    // The books exercise every answer: each account, and no answer.
    const answers = new Set(expected.values())
    expect(answers).toEqual(new Set(['2730', '2731', null]))
    // The 50 newest in the lookback are all payments: the 2730 credit further back is not reached.
    expect(answered.get('2024-12-31')).toBeNull()
    expect(answered.get('2024-03-01')).toBe('2730')
    // Both accounts credited on the newest day.
    expect(answered.get('2026-08-26')).toBeNull()
    // The omföring moves the answer; the next salary moves it back.
    expect(answered.get('2026-07-01')).toBe('2730')
    expect(answered.get('2026-07-31')).toBe('2731')
  })

  it('reads each date on its own, as before, when the database has no such call', async () => {
    const ledger = books()
    const dates = ['2025-06-12', '2026-02-12', '2026-07-12']
    const db = database(ledger, 'missing')

    const answered = await findAvgifterLiabilityAccounts(db.supabase, 'company-1', [...dates, dates[0]])

    expect([...answered.entries()]).toEqual([
      ['2025-06-12', '2730'],
      ['2026-02-12', '2731'],
      ['2026-07-12', '2730'],
    ])
    expect(db.perDateReads()).toBe(3)
  })

  it('reads each date on its own, as before, when the call fails', async () => {
    const ledger = books()
    const db = database(ledger, 'fails')

    const answered = await findAvgifterLiabilityAccounts(db.supabase, 'company-1', ['2026-02-12'])

    expect(answered.get('2026-02-12')).toBe('2731')
    expect(db.calls()).toBe(1)
    expect(db.perDateReads()).toBe(1)
  })

  it('reads each date on its own when one is not written YYYY-MM-DD', async () => {
    const db = database(books())

    // The database reads 2026-2-5 as a date; compared as a string it sorts after 2026-02-28.
    await findAvgifterLiabilityAccounts(db.supabase, 'company-1', ['2026-02-12', '2026-2-5'])

    expect(db.calls()).toBe(0)
    expect(db.perDateReads()).toBe(2)
  })

  it('reads nothing for no dates', async () => {
    const db = database(books())
    expect(await findAvgifterLiabilityAccounts(db.supabase, 'company-1', [])).toEqual(new Map())
    expect(db.calls() + db.perDateReads()).toBe(0)
  })
})
