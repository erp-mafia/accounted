/**
 * The matcher reads the ledger in one go (loadEntryViews): the drafts on the
 * skattekonto account, then the booked verifikat on it through
 * get_entries_with_account_lines. It used to be two reads in a row, each
 * paging every verifikat of the window to find those on the account. Here the same
 * made-up books are read both ways and must answer the same: same verifikat,
 * same lines, same links, whatever mix of drafts, storno pairs (in-app and
 * imported), cancelled drafts, settlements and other companies they hold.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { fetchEntryLines, fetchLinesByEntryIds, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { addDaysIso } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { fetchLiveLedgerSettlements } from '@/lib/reconciliation/ledger-settlement-store'
import type { SkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'
import {
  CANCELLATION_LOOKAROUND_DAYS,
  findCancelledEntryIds,
  type EntryForCancellation,
} from '@/lib/skatteverket/skattekonto-cancelled-entries'
import {
  findGroupMatchCandidates,
  findLedgerTwinCandidates,
  findMatchSuggestionsBulk,
  loadEntryViews,
  type EntryView,
} from '../lib/skattekonto-match'

const COMPANY = 'company-1'
const OTHER_COMPANY = 'company-2'
const FROM = '2026-03-01'
const TO = '2026-06-30'

/** Deterministic numbers in [0, 1): the same seed always makes the same books. */
function numbers(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Line = [account: string, debit: number, credit: number]

interface BookRow extends LedgerRow {
  id: string
  transaktionsdatum: string
  transaktionstext: string
  belopp_skatteverket: number
  journal_entry_id: string | null
}

/**
 * Two companies' books around FROM to TO. Few dates and few amounts, so that
 * twins, mirrors and combinations turn up on their own; storno pairs of both
 * kinds are also written out, some with one half outside the window.
 */
function makeBooks(seed: number) {
  const next = numbers(seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]
  const entries: LedgerRow[] = []
  const lines: LedgerRow[] = []
  const rows: BookRow[] = []
  const settlements: LedgerRow[] = []
  let n = 0
  const id = (kind: string) => `${kind}-${String(Math.floor(next() * 1e9)).padStart(9, '0')}-${n++}`

  const write = (entry: LedgerRow, entryLines: Line[]) => {
    entries.push(entry)
    for (const [account_number, debit_amount, credit_amount] of entryLines) {
      lines.push({ id: id('line'), journal_entry_id: entry.id, account_number, debit_amount, credit_amount, sort_order: n })
    }
    return entry
  }
  const entry = (company: string, date: string, status: string, extra: LedgerRow = {}): LedgerRow => ({
    id: id('entry'),
    company_id: company,
    voucher_series: 'A',
    voucher_number: status === 'draft' ? 0 : ++n,
    entry_date: date,
    description: `Verifikat ${n}`,
    status,
    source_type: 'manual',
    reverses_id: null,
    reversed_by_id: null,
    ...extra,
  })
  const mirror = (l: Line[]): Line[] => l.map(([a, d, c]) => [a, c, d])
  const booking = (account: string): Line[] => {
    const amount = pick([100, 250, 250, 1000, 1250, 4000.5])
    const counter = pick(['1930', '2710', '2731', '2650', '8314'])
    const other = pick([100, 250, 1000])
    const shape = next()
    if (shape < 0.45) return [[account, amount, 0], [counter, 0, amount]]
    if (shape < 0.9) return [[account, 0, amount], [counter, amount, 0]]
    // Two lines on the account, the same side or both.
    return shape < 0.95
      ? [[account, amount, 0], [account, other, 0], [counter, 0, roundOre(amount + other)]]
      : [[account, amount, 0], [account, 0, other], [counter, 0, amount], [counter, other, 0]]
  }
  const day = () => addDaysIso(FROM, Math.floor(next() * 190) - 45)

  for (let i = 0; i < 160; i++) {
    const company = next() < 0.8 ? COMPANY : OTHER_COMPANY
    const account = pick(['1630', '1630', '1630', '2012', '1930', '3001'])
    const booked = booking(account)
    const date = day()
    const kind = next()
    if (kind < 0.12) {
      write(entry(company, date, 'draft', next() < 0.2 ? { reverses_id: 'some-entry' } : {}), booked)
    } else if (kind < 0.2) {
      write(entry(company, date, 'cancelled'), booked)
    } else if (kind < 0.32) {
      // In-app storno: the original is reversed and the storno names it.
      const storno = entry(company, addDaysIso(date, pick([0, 3, 40])), 'posted', { source_type: 'storno' })
      const original = write(entry(company, date, 'reversed', { reversed_by_id: storno.id }), booked)
      write({ ...storno, reverses_id: original.id }, mirror(booked))
    } else if (kind < 0.45) {
      // Imported storno: a mirror of the same day, or a later one that names the original.
      const original = write(entry(company, date, 'posted'), booked)
      const later = next() < 0.5
      write(
        entry(company, later ? addDaysIso(date, pick([5, 25, 60])) : date, 'posted', {
          description: later ? `Korrigering av ver.nr. A${original.voucher_number}` : 'Rättelse',
        }),
        mirror(booked),
      )
    } else {
      write(entry(company, date, 'posted'), booked)
    }
  }

  const onAccount = entries.filter((e) => e.company_id === COMPANY && e.status === 'posted')
  for (const e of onAccount) {
    if (next() < 0.06) {
      settlements.push({
        settlement_id: id('settlement'), company_id: COMPANY, account_number: '1630', journal_entry_id: e.id, amount: 1,
        settled_by: 'user-1', settled_at: '2026-07-01T10:00:00Z', undone_at: next() < 0.3 ? '2026-07-02T10:00:00Z' : null,
      })
    }
  }
  for (let i = 0; i < 60; i++) {
    const linked = next() < 0.3
    const date = addDaysIso(FROM, 20 + Math.floor(next() * 80))
    rows.push({
      id: id('row'),
      company_id: COMPANY,
      transaktionsdatum: date,
      transaktionstext: pick(['Inbetalning bokförd', 'Debiterad preliminärskatt', 'Avdragen skatt april 2026', 'Kostnadsränta']),
      belopp_skatteverket: pick([100, 250, -250, 1000, -1000, -1250, 350, 4000.5]),
      status: 'booked',
      is_ignored: false,
      journal_entry_id: linked ? (pick(onAccount).id as string) : null,
    })
  }

  return {
    rows,
    tables: {
      journal_entries: entries,
      journal_entry_lines: lines,
      skattekonto_transactions: rows as LedgerRow[],
      account_reconciliation_settlements: settlements,
      agi_declarations: [],
    },
  }
}

const database = (tables: Record<string, LedgerRow[]>) =>
  createLedgerFakeDb({ companyId: COMPANY, tables }).supabase as unknown as SupabaseClient

/** The same database before get_entries_with_account_lines: the matcher pages the verifikat. */
function databaseWithoutTheFunction(tables: Record<string, LedgerRow[]>) {
  const supabase = database(tables)
  const missing = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
  return { ...supabase, rpc: async () => missing } as unknown as SupabaseClient
}

/** The reads as they were: the candidates' lines, the links to them, then the storno and settlement checks. */
async function viewsAsBefore(
  supabase: SupabaseClient,
  companyId: string,
  from: string,
  to: string,
  account: SkattekontoLedgerAccount,
): Promise<Map<string, EntryView>> {
  type Head = EntryView['entry']
  const candidates = await fetchEntryLines<{ debit_amount: number; credit_amount: number; journal_entries: Head }>({
    supabase,
    entryColumns: 'id, voucher_number, voucher_series, entry_date, description, status, company_id',
    lineColumns: 'debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q.eq('company_id', companyId).gte('entry_date', from).lte('entry_date', to).in('status', ['draft', 'posted']),
    filterLines: (q: EntryLinesQuery) => q.eq('account_number', account),
  })

  const heads = await fetchEntryLines<{ journal_entries: Omit<EntryForCancellation, 'lines'> }>({
    supabase,
    entryColumns: 'id, entry_date, status, voucher_series, voucher_number, description, reverses_id, reversed_by_id',
    lineColumns: 'debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q
        .eq('company_id', companyId)
        .gte('entry_date', addDaysIso(from, -CANCELLATION_LOOKAROUND_DAYS))
        .lte('entry_date', addDaysIso(to, CANCELLATION_LOOKAROUND_DAYS)),
    filterLines: (q: EntryLinesQuery) => q.eq('account_number', account),
  })
  const byId = new Map<string, EntryForCancellation>()
  for (const { journal_entries: e } of heads) if (!byId.has(e.id)) byId.set(e.id, { ...e, lines: [] })
  const all = await fetchLinesByEntryIds<EntryForCancellation['lines'][number] & { id: string; journal_entry_id: string }>(
    supabase,
    [...byId.keys()],
    'account_number, debit_amount, credit_amount',
  )
  for (const l of all) byId.get(l.journal_entry_id)?.lines.push(l)
  const settled = await fetchLiveLedgerSettlements(supabase, companyId, account)
  const excluded = new Set([...findCancelledEntryIds([...byId.values()]), ...settled.map((s) => s.journal_entry_id)])

  const views = new Map<string, EntryView>()
  for (const { journal_entries: e, debit_amount, credit_amount } of candidates) {
    if (excluded.has(e.id)) continue
    const view = views.get(e.id) ?? { entry: e, lines: [], otherLines: [], linked: [] }
    view.lines.push({ account_number: account, debit_amount: roundOre(Number(debit_amount)), credit_amount: roundOre(Number(credit_amount)) })
    views.set(e.id, view)
  }
  const { data } = await supabase
    .from('skattekonto_transactions')
    .select('journal_entry_id, belopp_skatteverket')
    .eq('company_id', companyId)
    .in('journal_entry_id', [...views.keys()])
  for (const r of (data ?? []) as BookRow[]) views.get(r.journal_entry_id ?? '')?.linked.push(Number(r.belopp_skatteverket))
  return views
}

/** Views in a fixed order: which verifikat comes first decides nothing. */
function inOrder(views: Map<string, EntryView>) {
  const byValue = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
  return [...views.values()]
    .map(({ entry: e, lines, linked }) => ({
      id: e.id,
      voucher: [e.voucher_series, e.voucher_number],
      date: e.entry_date,
      description: e.description,
      status: e.status,
      lines: [...lines].sort(byValue),
      linked: [...linked].sort((a, b) => a - b),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1)

describe('loadEntryViews: one read of the ledger', () => {
  it.each(SEEDS)('weighs rows against the verifikat the two paged reads found (books %i)', async (seed) => {
    const { tables } = makeBooks(seed)
    for (const account of ['1630', '2012'] as const) {
      for (const [from, to] of [[FROM, TO], ['2026-03-20', '2026-04-10']] as const) {
        const before = inOrder(await viewsAsBefore(database(tables), COMPANY, from, to, account))
        expect(inOrder(await loadEntryViews(database(tables), COMPANY, from, to, account))).toEqual(before)
        expect(inOrder(await loadEntryViews(databaseWithoutTheFunction(tables), COMPANY, from, to, account))).toEqual(before)
      }
    }
  })

  it('compares books that hold every kind of verifikat the rules tell apart', async () => {
    const seen = { open: 0, drafts: 0, linked: 0, stornoPairs: 0, settled: 0, otherCompanies: 0 }
    for (const seed of SEEDS) {
      const { tables } = makeBooks(seed)
      const views = await loadEntryViews(database(tables), COMPANY, FROM, TO, '1630')
      const inWindow = tables.journal_entries.filter(
        (e) => String(e.entry_date) >= FROM && String(e.entry_date) <= TO && e.status === 'posted' && !views.has(String(e.id)) &&
          tables.journal_entry_lines.some((l) => l.journal_entry_id === e.id && l.account_number === '1630'),
      )
      const settled = new Set(tables.account_reconciliation_settlements.map((s) => s.journal_entry_id))
      seen.open += views.size
      seen.drafts += [...views.values()].filter((v) => v.entry.status === 'draft').length
      seen.linked += [...views.values()].filter((v) => v.linked.length > 0).length
      seen.otherCompanies += inWindow.filter((e) => e.company_id === OTHER_COMPANY).length
      seen.settled += inWindow.filter((e) => settled.has(e.id)).length
      seen.stornoPairs += inWindow.filter((e) => e.company_id === COMPANY && !settled.has(e.id) && !e.reverses_id).length
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(20)
  })
})

describe('loadEntryViews: what it asks the database', () => {
  it('asks once for the verifikat on the account, however many others the window holds', async () => {
    const entry = (n: number, account: string) => ({
      id: `e-${n}`, company_id: COMPANY, voucher_series: 'A', voucher_number: n, entry_date: '2026-04-01',
      description: `Verifikat ${n}`, status: 'posted', reverses_id: null, reversed_by_id: null, account,
    })
    const entries = Array.from({ length: 2500 }, (_, i) => entry(i + 1, i < 3 ? '1630' : '1930'))
    const books = createLedgerFakeDb({
      companyId: COMPANY,
      tables: {
        journal_entries: entries,
        journal_entry_lines: entries.map((e) => ({
          id: `l-${e.id}`, journal_entry_id: e.id, account_number: e.account, debit_amount: 100, credit_amount: 0,
        })),
      },
    })

    const views = await loadEntryViews(books.supabase as unknown as SupabaseClient, COMPANY, FROM, TO, '1630')

    expect([...views.keys()].sort()).toEqual(['e-1', 'e-2', 'e-3'])
    expect(books.counts()).toEqual({
      'rpc:get_entries_with_account_lines': 1,
      journal_entries: 1, // the drafts
      account_reconciliation_settlements: 1,
      skattekonto_transactions: 1, // the rows linked to the three
    })
  })
})

describe('the searches over one read of the ledger', () => {
  it.each(SEEDS)('propose the same verifikat with and without the function (books %i)', async (seed) => {
    const { tables, rows } = makeBooks(seed)
    const open = rows.filter((r) => !r.journal_entry_id)
    const run = async (supabase: SupabaseClient) => ({
      proposals: [...(await findMatchSuggestionsBulk(supabase, COMPANY, rows, '1630'))].sort(([a], [b]) => a.localeCompare(b)),
      twins: [...(await findLedgerTwinCandidates(supabase, COMPANY, open, '1630'))].map(([row, found]) => [
        row,
        found.map((c) => c.journal_entry_id).sort(),
      ]),
      group: (await findGroupMatchCandidates(supabase, COMPANY, open.slice(0, 2).map((r) => r.id), '1630')).candidates,
    })

    const answer = await run(database(tables))
    expect(answer.proposals.length).toBeGreaterThan(0)
    expect(await run(databaseWithoutTheFunction(tables))).toEqual(answer)
  })
})
