import { beforeEach, describe, expect, it, vi } from 'vitest'

const capable = vi.hoisted(() => vi.fn())
const ownSuggestion = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/has-capability', () => ({ getCompanyIdsWithCapability: capable }))
vi.mock('@/lib/transactions/own-suggestion', () => ({ rowsWithOwnSuggestion: ownSuggestion }))

import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import type { Transaction } from '@/types'
import { planAssistantReads, type PlanOptions } from '../plan-reads'
import { ASSISTANT_READS_PER_COMPANY_PER_DAY, ASSISTANT_READS_PER_DAY } from '../read-budget'

/** 18:00 in Stockholm: three quarters of the day has passed. */
const NOW = new Date('2026-10-26T17:00:00Z')
const TODAY = '2026-10-26'

type Row = Record<string, unknown>
type Call = { method: string; args: unknown[] }

/** The columns the chain asked for, and no others: as PostgREST answers. */
function asked(rows: Row[], calls: Call[]): Row[] {
  const list = String(calls.find((c) => c.method === 'select')?.args[0] ?? '*')
  if (list === '*') return rows
  const columns = new Set(list.split(',').map((column) => column.trim()))
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => columns.has(column))))
}

/** The rows a chain of PostgREST calls answers with, for the calls the planner makes. */
function answer(rows: Row[], calls: Call[]): Row[] {
  let out = [...rows]
  const orders: Array<{ column: string; ascending: boolean }> = []
  for (const { method, args } of calls) {
    const column = String(args[0])
    const value = args[1]
    if (method === 'eq' || method === 'is') out = out.filter((r) => (r[column] ?? null) === value)
    if (method === 'not') out = out.filter((r) => (r[column] ?? null) !== args[2])
    if (method === 'in') out = out.filter((r) => (value as unknown[]).includes(r[column]))
    if (method === 'lt') out = out.filter((r) => Number(r[column]) < Number(value))
    if (method === 'lte') out = out.filter((r) => String(r[column]) <= String(value))
    if (method === 'gte') out = out.filter((r) => String(r[column]) >= String(value))
    if (method === 'order') orders.push({ column, ascending: (value as { ascending?: boolean } | undefined)?.ascending !== false })
  }
  out.sort((a, b) => {
    for (const { column, ascending } of orders) {
      const [x, y] = [String(a[column]), String(b[column])]
      if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1)
    }
    return 0
  })
  const range = calls.find((c) => c.method === 'range')?.args as [number, number] | undefined
  return asked(range ? out.slice(range[0], range[1] + 1) : out, calls)
}

interface World {
  transactions?: Transaction[]
  reads?: Row[]
  documents?: Row[]
  inbox?: Row[]
  companies?: Row[]
  settings?: Row[]
}

function world(w: World) {
  const ids = [...new Set((w.transactions ?? []).map((t) => t.company_id))]
  const table = (rows: Row[]) => (calls: Call[]) => ({ data: answer(rows, calls) })
  return createTableMockSupabase({
    transactions: table((w.transactions ?? []) as unknown as Row[]),
    transaction_assistant_reads: table(w.reads ?? []),
    document_attachments: table(w.documents ?? []),
    invoice_inbox_items: table(w.inbox ?? []),
    companies: table(w.companies ?? ids.map((id) => ({ id, entity_type: 'aktiebolag' }))),
    company_settings: table(w.settings ?? ids.map((id) => ({ company_id: id, vat_registered: true, is_sandbox: false }))),
  })
}

const open = (id: string, over: Partial<Transaction> = {}): Transaction =>
  makeTransaction({
    id,
    company_id: 'co-1',
    amount: -100,
    date: '2026-10-20',
    is_business: null,
    journal_entry_id: null,
    document_id: null,
    ...over,
  } as Partial<Transaction>)

async function plan(w: World, over: Partial<PlanOptions> = {}) {
  const mock = world(w)
  const planned = await planAssistantReads(mock.supabase as unknown as SupabaseClient, {
    perRun: 25,
    perCompany: 8,
    windowDays: 45,
    budget: { used: 0, usedByCompany: new Map() },
    now: NOW,
    ...over,
  })
  return { planned, ids: planned.map((p) => p.tx.id), kinds: planned.map((p) => p.kind), ...mock }
}

beforeEach(() => {
  vi.clearAllMocks()
  capable.mockImplementation(async (_db: unknown, ids: string[]) => new Set(ids))
  ownSuggestion.mockResolvedValue(new Set())
})

describe('planAssistantReads', () => {
  it('takes rows with a read document first, then money out, newest first in each', async () => {
    const { ids, kinds, planned } = await plan({
      transactions: [
        open('line-old', { date: '2026-10-01' }),
        open('line-new', { date: TODAY }),
        open('doc-old', { date: '2026-09-20', document_id: 'd-1' }),
        open('doc-new', { date: '2026-10-10', document_id: 'd-2' }),
      ],
      documents: [
        { id: 'd-1', extracted_data: {} },
        { id: 'd-2', extracted_data: {} },
      ],
    })
    expect(ids).toEqual(['doc-new', 'doc-old', 'line-new', 'line-old'])
    expect(kinds).toEqual(['document', 'document', 'bank_line', 'bank_line'])
    expect(planned[0]).toMatchObject({ companyId: 'co-1', entityType: 'aktiebolag', vatRegistered: true })
  })

  it('hands on the whole bank row: the proposals read more of it than the plan does', async () => {
    const bank = {
      counterparty_account: '5050-1055',
      counterparty_iban: 'SE4550000000058398257466',
      reference: '16556123456781',
      exchange_rate: 11.2,
      stripe_managed_payments: true,
    } as Partial<Transaction>
    const { planned } = await plan({
      transactions: [open('line', bank), open('doc', { ...bank, document_id: 'd-1' })],
      documents: [{ id: 'd-1', extracted_data: {} }],
    })
    expect(planned.map((p) => p.tx)).toEqual([expect.objectContaining({ id: 'doc', ...bank }), expect.objectContaining({ id: 'line', ...bank })])
    expect(ownSuggestion).toHaveBeenCalledWith(expect.anything(), 'co-1', 'aktiebolag', expect.arrayContaining([expect.objectContaining(bank)]))
  })

  it('reads again a row whose receipt came after its read, and leaves one read with its receipt', async () => {
    const { ids } = await plan({
      transactions: [
        open('late-receipt', { document_id: 'd-1' }),
        open('read-with-it', { document_id: 'd-2' }),
        open('read-too-early', { document_id: 'd-3' }),
      ],
      documents: [
        { id: 'd-1', extracted_data: {} },
        { id: 'd-2', extracted_data: {} },
        { id: 'd-3', extracted_data: {} },
      ],
      reads: [
        { transaction_id: 'late-receipt', underlag_key: null, has_underlag: false },
        { transaction_id: 'read-with-it', underlag_key: 'd-2', has_underlag: true },
        // Read after the receipt was attached and before anything had read the receipt.
        { transaction_id: 'read-too-early', underlag_key: 'd-3', has_underlag: false },
      ],
    })
    expect(ids.sort()).toEqual(['late-receipt', 'read-too-early'])
  })

  it('reads money in only with a read document', async () => {
    const { ids } = await plan({
      transactions: [
        open('in-bare', { amount: 500 }),
        open('in-receipt', { amount: 500, document_id: 'd-1' }),
        open('in-unread-file', { amount: 500, document_id: 'd-2' }),
        open('in-inbox', { amount: 500, document_id: 'd-3' }),
      ],
      documents: [
        { id: 'd-1', extracted_data: {} },
        { id: 'd-2', extracted_data: null },
        { id: 'd-3', extracted_data: null },
      ],
      inbox: [{ document_id: 'd-3', matched_transaction_id: 'in-inbox', extracted_data: {} }],
    })
    expect(ids.sort()).toEqual(['in-inbox', 'in-receipt'])
  })

  it('leaves out rows dated ahead, before the window, booked, triaged, ignored or already read', async () => {
    const { ids } = await plan({
      transactions: [
        open('ahead', { date: '2026-10-27' }),
        open('ahead-receipt', { date: '2026-11-30', document_id: 'd-1' }),
        open('too-old', { date: '2026-09-10' }),
        open('booked', { journal_entry_id: 'je-1' }),
        open('triaged', { is_business: true }),
        open('ignored', { is_ignored: true }),
        open('read', {}),
        open('today', { date: TODAY }),
      ],
      documents: [{ id: 'd-1', extracted_data: {} }],
      reads: [{ transaction_id: 'read', underlag_key: null, has_underlag: false }],
    })
    expect(ids).toEqual(['today'])
  })

  it('leaves out a company that is archived or without AI, a sandbox, and one whose legal form cannot be read', async () => {
    const companies = ['co-ok', 'co-no-ai', 'co-sandbox', 'co-odd']
    capable.mockImplementation(async (_db: unknown, ids: string[]) => new Set(ids.filter((id) => id !== 'co-no-ai')))
    const { ids } = await plan({
      transactions: companies.flatMap((id) => [
        open(`${id}-line`, { company_id: id }),
        open(`${id}-doc`, { company_id: id, document_id: `d-${id}` }),
      ]),
      documents: companies.map((id) => ({ id: `d-${id}`, extracted_data: {} })),
      companies: companies.map((id) => ({ id, entity_type: id === 'co-odd' ? 'something' : 'enskild_firma' })),
      settings: companies.map((id) => ({ company_id: id, vat_registered: false, is_sandbox: id === 'co-sandbox' })),
    })
    expect(ids).toEqual(['co-ok-doc', 'co-ok-line'])
  })

  it('fills the run past rows it cannot read, instead of looking at one fixed window of them', async () => {
    capable.mockImplementation(async (_db: unknown, ids: string[]) => new Set(ids.filter((id) => id !== 'co-gone')))
    const { ids } = await plan({
      transactions: [
        ...Array.from({ length: 450 }, (_, i) => open(`gone-${String(i).padStart(3, '0')}`, { company_id: 'co-gone', date: TODAY })),
        open('reachable', { date: '2026-10-02' }),
      ],
    })
    expect(ids).toEqual(['reachable'])
  })

  it('skips money out the company itself already answers, asking each company once for the page', async () => {
    ownSuggestion.mockResolvedValue(new Set(['known']))
    const { ids } = await plan({ transactions: [open('known'), open('unknown')] })
    expect(ids).toEqual(['unknown'])
    expect(ownSuggestion).toHaveBeenCalledTimes(1)
  })

  it('reads a row with a receipt also when the company already answers it', async () => {
    ownSuggestion.mockResolvedValue(new Set(['known']))
    const { ids } = await plan({
      transactions: [open('known', { document_id: 'd-1' })],
      documents: [{ id: 'd-1', extracted_data: {} }],
    })
    expect(ids).toEqual(['known'])
  })

  it('keeps to the run, to the company\'s share of the run, and to its share of the day', async () => {
    const rows = ['co-1', 'co-2', 'co-3'].flatMap((id) =>
      Array.from({ length: 12 }, (_, i) => open(`${id}-${String(i).padStart(2, '0')}`, { company_id: id })),
    )
    const perCompany = async (over: Partial<PlanOptions>) => {
      const { planned } = await plan({ transactions: rows }, over)
      return planned.reduce<Record<string, number>>((n, p) => ({ ...n, [p.companyId]: (n[p.companyId] ?? 0) + 1 }), {})
    }
    expect(await perCompany({})).toEqual({ 'co-1': 8, 'co-2': 8, 'co-3': 8 })
    expect(await perCompany({ perRun: 10 })).toEqual({ 'co-1': 8, 'co-2': 2 })
    const usedByCompany = new Map([
      ['co-1', ASSISTANT_READS_PER_COMPANY_PER_DAY],
      ['co-2', ASSISTANT_READS_PER_COMPANY_PER_DAY - 3],
    ])
    expect(await perCompany({ budget: { used: 77, usedByCompany } })).toEqual({ 'co-2': 3, 'co-3': 8 })
  })

  it('keeps a self-hosted installation to the run and no day\'s ceiling, at any hour', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    try {
      const transactions = Array.from({ length: 12 }, (_, i) => open(`tx-${String(i).padStart(2, '0')}`))
      const { ids } = await plan({ transactions }, { now: new Date('2026-10-25T23:00:00Z') })
      expect(ids).toHaveLength(8)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('asks nothing of the database once the day is spent', async () => {
    const { ids, calls } = await plan(
      { transactions: [open('tx-1', { document_id: 'd-1' })], documents: [{ id: 'd-1', extracted_data: {} }] },
      { budget: { used: ASSISTANT_READS_PER_DAY, usedByCompany: new Map() } },
    )
    expect(ids).toEqual([])
    expect(calls).toEqual([])
  })

  it('still reads receipts when the share of the other rows is spent for the hour', async () => {
    const { ids } = await plan(
      {
        transactions: [open('line'), open('receipt', { document_id: 'd-1' })],
        documents: [{ id: 'd-1', extracted_data: {} }],
      },
      { budget: { used: 300, usedByCompany: new Map() } },
    )
    expect(ids).toEqual(['receipt'])
  })

  it('fails the run when something it needs cannot be read, instead of planning nothing or guessing', async () => {
    const cases: Array<[string, string]> = [
      ['transactions', 'timeout'],
      ['transaction_assistant_reads', 'assistant read freshness failed'],
      ['document_attachments', 'assistant read documents failed'],
      ['companies', 'assistant read companies failed'],
      ['company_settings', 'assistant read companies failed'],
    ]
    for (const [table, message] of cases) {
      const mock = world({
        transactions: [open('tx-1', { document_id: 'd-1' })],
        documents: [{ id: 'd-1', extracted_data: {} }],
      })
      mock.setTable(table, { data: null, error: { message: 'timeout' } })
      await expect(
        planAssistantReads(mock.supabase as unknown as SupabaseClient, {
          perRun: 25,
          perCompany: 8,
          windowDays: 45,
          budget: { used: 0, usedByCompany: new Map() },
          now: NOW,
        }),
        table,
      ).rejects.toThrow(message)
    }
  })
})
