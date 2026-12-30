/**
 * Hem's month: the month it is about, who prepared what is booked in it, and
 * what is left. A proposal a person approved is the agent's preparation, and a
 * month too large to read whole gives its number without the shares.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { hemMonths, MONTH_READ_MAX, monthPreparer, readHemMonth } from '../month'

const COMPANY = 'company-1'
const TODAY = '2026-12-30'
const CLAUDE = { actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)' }

type Row = Record<string, unknown>
type Chain = { method: string; args: unknown[] }[]

const entry = (id: string, date: string, over: Row = {}): Row => ({
  id,
  entry_date: date,
  description: `Rad ${id}`,
  voucher_series: 'A',
  voucher_number: 7,
  status: 'posted',
  source_type: 'bank_transaction',
  commit_method: 'user_accept',
  committed_at: `${date}T12:00:00+00:00`,
  committed_actor_type: 'user',
  committed_actor_label: null,
  ...over,
})

/** The value a chain filters a column with, such as the first day in `.gte('entry_date', day)`. */
const asked = (chain: Chain, method: string, column: string) => chain.find((call) => call.method === method && call.args[0] === column)?.args[1]
const askedIds = (chain: Chain, column: string) => (asked(chain, 'in', column) ?? []) as string[]

/** One page of the rows a chain asks for: an answer never holds more than 1000. */
const page = (chain: Chain, rows: Row[]) => {
  const [from, to] = chain.find((call) => call.method === 'range')!.args as [number, number]
  return rows.slice(from, Math.min(to + 1, from + 1000))
}

interface Proposal {
  actor: string
  label?: string
  /** When it was made; before the booking unless the test says otherwise. */
  at?: string
  /** The bank rows of a samlingsverifikat: a receipt each. */
  receipts?: number
}

/** The books of one company: verifikat by the first day of their month. */
function books({ entries = {}, counts = {}, proposed = {}, open = 0, bankRows = true, lines = [], failing }: {
  entries?: Record<string, Row[]>
  /** How many the month holds, where that is more than the rows read. */
  counts?: Record<string, number>
  /** Per verifikat, the proposal its decision receipts name. */
  proposed?: Record<string, Proposal>
  /** The company's open bank rows, of any date. */
  open?: number
  bankRows?: boolean
  lines?: Row[]
  /** The table that answers with an error. */
  failing?: string
} = {}) {
  const answers: Record<string, (chain: Chain) => { data?: unknown; error?: unknown; count?: number }> = {
    journal_entries: (chain) => {
      const month = String(asked(chain, 'gte', 'entry_date'))
      const rows = entries[month] ?? []
      return { data: rows, count: counts[month] ?? rows.length }
    },
    suggestion_log: (chain) => ({
      data: page(
        chain,
        askedIds(chain, 'final->>journal_entry_id')
          .filter((id) => id in proposed)
          .flatMap((id) => Array.from({ length: proposed[id].receipts ?? 1 }, () => ({ entry_id: id, pending_operation_id: `op-${id}` }))),
      ),
    }),
    pending_operations: (chain) => ({
      data: askedIds(chain, 'id')
        .map((id) => {
          const { actor, label = 'Claude (Anthropic)', at = '2026-01-01T08:00:00+00:00' } = proposed[id.slice(3)]
          return { id, actor_type: actor, actor_label: label, created_at: at }
        })
        .filter((op) => askedIds(chain, 'actor_type').includes(op.actor_type)),
    }),
    // Rows of every date are left: a count that asks for some of the dates gets fewer.
    open_bank_rows: (chain) => ({ count: asked(chain, 'eq', 'is_business') === true || asked(chain, 'gte', 'date') ? 0 : open }),
    transactions: () => ({ data: bankRows ? [{ id: 'tx-1' }] : [] }),
    journal_entry_lines: (chain) => ({ data: page(chain, lines) }),
    cash_accounts: () => ({ data: [{ ledger_account: '1930' }, { ledger_account: null }] }),
  }
  return createTableMockSupabase(
    Object.fromEntries(Object.entries(answers).map(([table, answer]) => [table, (chain: Chain) => (table === failing ? { error: { message: 'statement timeout', code: '57014' } } : answer(chain))])),
  )
}

describe('hemMonths', () => {
  it('is the month the day lies in and the one before, over a year end and in a leap year', () => {
    expect(hemMonths('2026-12-30')).toEqual({ running: { from: '2026-12-01', to: '2026-12-31' }, before: { from: '2026-11-01', to: '2026-11-30' } })
    expect(hemMonths('2027-01-01')).toEqual({ running: { from: '2027-01-01', to: '2027-01-31' }, before: { from: '2026-12-01', to: '2026-12-31' } })
    expect(hemMonths('2028-02-10').running.to).toBe('2028-02-29')
  })
})

describe('monthPreparer', () => {
  const booked = (over: Partial<Parameters<typeof monthPreparer>[0]> = {}) => ({
    status: 'posted', source_type: 'bank_transaction', commit_method: 'user_accept', committed_actor_type: 'user', committed_actor_label: null, ...over,
  })

  it('is the agent that proposed it, whoever approved', () => {
    expect(monthPreparer(booked(), CLAUDE)).toEqual({ by: 'agent', agent: CLAUDE })
    expect(monthPreparer(booked(), undefined)).toEqual({ by: 'person', agent: null })
  })

  it('is the agent that booked it itself, also before the actor was recorded', () => {
    expect(monthPreparer(booked({ committed_actor_type: 'api_key', committed_actor_label: 'Kassan' }), undefined)).toEqual({ by: 'agent', agent: { actorType: 'api_key', actorLabel: 'Kassan' } })
    expect(monthPreparer(booked({ committed_actor_type: null, commit_method: 'api_key' }), undefined).by).toBe('agent')
  })

  it.each([['a rule', { committed_actor_type: 'cron' }], ['the app', { committed_actor_type: 'system' }]])('counts what %s booked as automatic', (_, over) => {
    expect(monthPreparer(booked(over), undefined)).toEqual({ by: 'automatic', agent: null })
  })

  it('counts what the app proposed as automatic, though a person approved it', () => {
    expect(monthPreparer(booked(), { actorType: 'system', actorLabel: 'Inkorgens läsning' })).toEqual({ by: 'automatic', agent: null })
  })

  it('counts history brought in as imported, whoever asked for the import', () => {
    expect(monthPreparer(booked({ source_type: 'import' }), CLAUDE)).toEqual({ by: 'imported', agent: null })
    expect(monthPreparer(booked({ commit_method: 'migration' }), undefined).by).toBe('imported')
  })
})

describe('readHemMonth', () => {
  it('counts the month, who prepared it, and what is left', async () => {
    const { supabase, findCalls } = books({
      entries: {
        '2026-12-01': [
          entry('a', '2026-12-23'),
          entry('b', '2026-12-18'),
          entry('c', '2026-12-14', { committed_actor_type: 'mcp_oauth', committed_actor_label: 'Claude (Anthropic)' }),
          entry('d', '2026-12-04', { committed_actor_type: 'cron' }),
          entry('e', '2026-12-03', { source_type: 'import' }),
          entry('f', '2026-12-02'),
          entry('g', '2026-12-01'),
        ],
      },
      proposed: { b: { actor: 'mcp_oauth' }, f: { actor: 'user' }, g: { actor: 'system', label: 'Inkorgens läsning' } },
      open: 3,
    })
    const month = await readHemMonth(supabase as never, COMPANY, TODAY)
    expect(month).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-31',
      booked: 7,
      prepared: { agent: 2, person: 2, automatic: 2, imported: 1 },
      agents: [CLAUDE],
      left: 3,
      hasBankRows: true,
    })
    expect(month.latest.map(({ id, by }) => [id, by])).toEqual([['a', 'person'], ['b', 'agent'], ['c', 'agent'], ['d', 'automatic'], ['e', 'imported']])
    // Booked verifikat of this company and these days only: the set the verifikat list shows.
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('journal_entries', 'in')).toContainEqual(['status', ['posted', 'reversed']])
    expect(findCalls('journal_entries', 'lte')).toContainEqual(['entry_date', '2026-12-31'])
    for (const table of ['suggestion_log', 'pending_operations', 'transactions', 'cash_accounts']) expect(findCalls(table, 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('gives each row the amount the verifikat list shows: the money that moved, not the omslutning', async () => {
    const line = (account_number: string, debit_amount: number, credit_amount: number) => ({ journal_entry_id: 'a', account_number, debit_amount, credit_amount })
    const { supabase } = books({
      entries: { '2026-12-01': [entry('a', '2026-12-23')] },
      lines: [line('6540', 154, 0), line('2645', 38.5, 0), line('2614', 0, 38.5), line('1930', 0, 154)],
    })
    expect((await readHemMonth(supabase as never, COMPANY, TODAY)).latest[0].amount).toBe(154)
  })

  it('says who proposed a verifikat only when the proposal came before the booking', async () => {
    const { supabase } = books({
      entries: { '2026-12-01': [entry('fee', '2026-12-20'), entry('rent', '2026-12-10', { committed_actor_type: 'cron' }), entry('lunch', '2026-12-05')] },
      proposed: {
        // Booked by hand, and by a rule: later an agent only tied bank rows to them.
        fee: { actor: 'mcp_oauth', at: '2026-12-20T12:00:01+00:00' },
        rent: { actor: 'mcp_oauth', at: '2026-12-28T09:00:00+00:00' },
        lunch: { actor: 'mcp_oauth', at: '2026-12-05T11:59:59.5+00:00' },
      },
    })
    const month = await readHemMonth(supabase as never, COMPANY, TODAY)
    expect(month.latest.map(({ id, by }) => [id, by])).toEqual([['fee', 'person'], ['rent', 'automatic'], ['lunch', 'agent']])
    expect(month.prepared).toEqual({ agent: 1, person: 1, automatic: 1, imported: 0 })
  })

  it('reads every receipt of a month of samlingsverifikat, one per bank row', async () => {
    const rows = Array.from({ length: 31 }, (_, i) => entry(`day${i}`, '2026-12-20'))
    const { supabase } = books({ entries: { '2026-12-01': rows }, proposed: Object.fromEntries(rows.map(({ id }) => [id, { actor: 'mcp_oauth', receipts: 40 }])) })
    expect((await readHemMonth(supabase as never, COMPANY, TODAY)).prepared).toEqual({ agent: 31, person: 0, automatic: 0, imported: 0 })
  })

  it('names the agent that prepared most first', async () => {
    const { supabase } = books({
      entries: { '2026-12-01': [entry('a', '2026-12-23'), entry('b', '2026-12-22'), entry('c', '2026-12-21')] },
      proposed: { a: { actor: 'api_key', label: 'Webbutiken' }, b: { actor: 'mcp_oauth' }, c: { actor: 'mcp_oauth' } },
    })
    expect((await readHemMonth(supabase as never, COMPANY, TODAY)).agents).toEqual([CLAUDE, { actorType: 'api_key', actorLabel: 'Webbutiken' }])
  })

  it('shows the month before until the running one holds a verifikat, with everything that is left', async () => {
    const { supabase } = books({ entries: { '2026-12-01': [entry('a', '2026-12-30')] }, open: 9 })
    expect(await readHemMonth(supabase as never, COMPANY, '2027-01-02')).toMatchObject({ from: '2026-12-01', to: '2026-12-31', booked: 1, left: 9 })
  })

  it('is the running month when neither holds one', async () => {
    const { supabase } = books({ open: 4, bankRows: false })
    expect(await readHemMonth(supabase as never, COMPANY, TODAY)).toMatchObject({ from: '2026-12-01', booked: 0, latest: [], left: 4, hasBankRows: false })
  })

  it('says how many a very large month holds, and not who prepared a part of them', async () => {
    const rows = Array.from({ length: MONTH_READ_MAX }, (_, i) => entry(`v${i}`, '2026-12-20'))
    const { supabase, findCalls } = books({ entries: { '2026-12-01': rows }, counts: { '2026-12-01': 2064 }, proposed: { v0: { actor: 'mcp_oauth' } } })
    const month = await readHemMonth(supabase as never, COMPANY, TODAY)
    expect(month).toMatchObject({ booked: 2064, prepared: null, agents: [] })
    // The rows shown still say it, and only they are asked about.
    expect(month.latest[0]).toMatchObject({ by: 'agent', agent: CLAUDE })
    expect(findCalls('suggestion_log', 'in')).toEqual([['final->>journal_entry_id', ['v0', 'v1', 'v2', 'v3', 'v4']]])
  })

  it.each(['journal_entries', 'suggestion_log', 'pending_operations', 'open_bank_rows', 'transactions', 'journal_entry_lines', 'cash_accounts'])('throws when %s cannot be read', async (failing) => {
    const { supabase } = books({ entries: { '2026-12-01': [entry('a', '2026-12-23')] }, proposed: { a: { actor: 'mcp_oauth' } }, failing })
    await expect(readHemMonth(supabase as never, COMPANY, TODAY)).rejects.toThrow('statement timeout')
  })
})
