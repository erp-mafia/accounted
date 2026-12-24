import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InkorgItem } from '@/lib/inkorg/items'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

/**
 * Att bokföra's Börja step lists what its count adds up (need-rows.ts): the
 * open bank rows, the documents without a bank row and the open skattekonto
 * events. A step that read only the bank rows said "1 sak att bokföra" over
 * an empty list when the one thing was a document or a skattekonto event.
 */

/**
 * Each table answers its rows, narrowed by an .in('id', ids) and cut by a
 * .limit(n) when the read has them; every other filter is taken as met.
 */
const tables: Record<string, Array<{ id: string } & Record<string, unknown>>> = {}
const answer =
  (table: string): TableMockResolver =>
  (chainCalls) => {
    const ids = chainCalls.find((c) => c.method === 'in' && c.args[0] === 'id')?.args[1] as string[] | undefined
    const limit = chainCalls.find((c) => c.method === 'limit')?.args[0] as number | undefined
    const rows = (tables[table] ?? []).filter((r) => !ids || ids.includes(r.id))
    return { data: limit === undefined ? rows : rows.slice(0, limit) }
  }
const db = createTableMockSupabase()
vi.mock('@/lib/supabase/client', () => ({ createClient: () => db.supabase }))

const { loadFromTables } = await import('../StepItems')
const { TO_BOOK_PATH } = await import('@/lib/bookkeeping/to-book')

const letter: InkorgItem = {
  id: 'doc-1',
  status: 'received',
  source: 'kivra',
  created_at: '2026-12-17T09:00:00Z',
  channel_context: null,
  document_id: 'file-1',
  extracted_data: null,
  matched_transaction_id: null,
  created_supplier_invoice_id: null,
  created_journal_entry_id: null,
  email_from: 'Skatteverket',
  email_subject: null,
  error_message: null,
  kind_hint: 'government_letter',
} as InkorgItem

let inboxItems: InkorgItem[] = []
const fetched: string[] = []

beforeEach(() => {
  for (const key of Object.keys(tables)) delete tables[key]
  db.reset()
  db.setTable('open_bank_rows', answer('open_bank_rows'))
  db.setTable('skattekonto_transactions', answer('skattekonto_transactions'))
  fetched.length = 0
  inboxItems = []
  vi.stubGlobal('window', { location: { pathname: '/', search: '?steg=to-book' } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url)
      return new Response(JSON.stringify({ data: { items: inboxItems } }), { status: 200 })
    }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the Att bokföra step lists what its count holds', () => {
  it('a lone document without a bank row is listed, and opens in Inkommande', async () => {
    inboxItems = [letter]
    const items = await loadFromTables('to_book', 'c1', TO_BOOK_PATH)
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe('doc-1')
    expect(items[0].href).toContain('fokus=doc-1')
    // The list's own read of the inbox, so the step holds the list's documents.
    expect(fetched).toEqual(['/api/extensions/ext/invoice-inbox/items?scope=inbox'])
  })

  it('a lone skattekonto event is listed, and opens on the list under Skattekonto', async () => {
    tables.skattekonto_transactions = [{ id: 'skv-1', transaktionsdatum: '2026-12-12', transaktionstext: 'Debiterad preliminärskatt', belopp_skatteverket: -4200 }]
    const items = await loadFromTables('to_book', 'c1', TO_BOOK_PATH)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: 'skv-1', amount: -4200 })
    expect(items[0].href).toBe(`${TO_BOOK_PATH}?visa=skattekonto`)
  })

  it('a receipt found for an open bank row is that one row, not two', async () => {
    tables.open_bank_rows = [{ id: 'tx-1', date: '2026-12-10', description: 'KORTKÖP CAFE', amount: -89, currency: 'SEK', cash_account_id: null, document_id: null }]
    inboxItems = [{ ...letter, id: 'doc-2', kind_hint: 'receipt', bank_match: { transaction_id: 'tx-1', evidence_level: 'stark' } } as unknown as InkorgItem]
    const items = await loadFromTables('to_book', 'c1', TO_BOOK_PATH)
    expect(items.map((i) => i.id)).toEqual(['tx-1'])
    // The booking screen opens the row with its receipt, as the list's link does.
    expect(items[0].href).toContain('underlag=doc-2')
  })

  it('a receipt found for a newer bank row than the step reads is still that row', async () => {
    const bank = (n: number) => ({ id: `tx-${n}`, date: `2026-11-${String(n).padStart(2, '0')}`, description: `Rad ${n}`, amount: -n, currency: 'SEK', cash_account_id: null, document_id: null })
    tables.open_bank_rows = Array.from({ length: 10 }, (_, i) => bank(i + 1))
    inboxItems = [{ ...letter, id: 'doc-2', created_at: '2026-10-01T08:00:00Z', kind_hint: 'receipt', bank_match: { transaction_id: 'tx-10', evidence_level: 'exakt' } } as unknown as InkorgItem]
    const items = await loadFromTables('to_book', 'c1', TO_BOOK_PATH)
    expect(items.map((i) => i.id)).toEqual(['tx-1', 'tx-2', 'tx-3', 'tx-4', 'tx-5', 'tx-6', 'tx-7', 'tx-8'])
    expect(db.findCalls('open_bank_rows', 'in')).toEqual([['id', ['tx-10']]])
  })

  it('oldest first across the three, at most the cap', async () => {
    tables.open_bank_rows = [{ id: 'tx-1', date: '2026-12-10', description: 'Bank', amount: -10, currency: 'SEK', cash_account_id: null, document_id: null }]
    tables.skattekonto_transactions = [{ id: 'skv-1', transaktionsdatum: '2026-12-01', transaktionstext: 'Ränta', belopp_skatteverket: 3 }]
    inboxItems = [letter]
    const items = await loadFromTables('to_book', 'c1', TO_BOOK_PATH)
    expect(items.map((i) => i.id)).toEqual(['skv-1', 'tx-1', 'doc-1'])
  })

  it('a company without the inbox lists its bank rows', async () => {
    tables.open_bank_rows = [{ id: 'tx-1', date: '2026-12-10', description: 'Bank', amount: -10, currency: 'SEK', cash_account_id: null, document_id: null }]
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })))
    const items = await loadFromTables('to_book', 'c1', TO_BOOK_PATH)
    expect(items.map((i) => i.id)).toEqual(['tx-1'])
  })
})

describe('the deadlines step', () => {
  it('reads around the deadlines another row stands in for, so they take none of its places', async () => {
    db.setTable('deadlines', { data: [{ id: 'd-2', title: 'Arbetsgivardeklaration oktober 2026', due_date: '2026-11-12' }] })
    const items = await loadFromTables('deadlines', 'company-1', '/deadlines', ['d-1'])
    expect(items.map((item) => item.id)).toEqual(['d-2'])
    expect(db.findCalls('deadlines', 'not')).toContainEqual(['id', 'in', '(d-1)'])
  })
})
