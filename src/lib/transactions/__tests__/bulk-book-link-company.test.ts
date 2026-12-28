/**
 * A bulk link names the verifikat by id (existing_journal_entry_id). Under a
 * key, an agent or cron the hard block (accounted#130 step 2) judges the rows
 * on that verifikat's lines before anything else reads it. The v1 and MCP
 * doors read as the service role, so the verifikat is read through the
 * company: one of another company answers not found whatever its lines, as an
 * id no company has does, and no rule runs on its lines. The company's own
 * verifikat is judged as before.
 *
 * The rows mock filters as PostgREST does, and every line is also in a flat
 * journal_entry_lines table: a read that skipped the company would find them,
 * as the service role does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { eventBus } from '@/lib/events/bus'
import { matchBookingOfRows } from '@/lib/booking-review/check'
import { hasErrorEntry } from '@/lib/errors/structured-errors'
import { latestFunctionBodies } from '@/lib/links/__tests__/link-writer-scan'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { bulkBookTransactions, type BulkBookInput } from '../bulk-book'

vi.mock('@/lib/booking-review/check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/booking-review/check')>()
  return { ...actual, matchBookingOfRows: vi.fn(actual.matchBookingOfRows) }
})
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: vi.fn(),
}))
vi.mock('@/lib/suggestion-log/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_supabase: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/transactions/inbox-underlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/inbox-underlag')>()),
  propagateUnderlagForBookedTransaction: vi.fn(async () => undefined),
}))
vi.mock('@/lib/transactions/link-learning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/link-learning')>()),
  learnFromBankLink: vi.fn(async () => undefined),
}))

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_COMPANY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TX = '11111111-1111-4111-8111-111111111111'
// The company's own verifikat: one a rule matches, one it does not.
const OWN_SUPPLIES = '22222222-2222-4222-8222-222222222222'
const OWN_FEE = '33333333-3333-4333-8333-333333333333'
// Another company's, the same two kinds, and an id no company has.
const FOREIGN_SUPPLIES = '44444444-4444-4444-8444-444444444444'
const FOREIGN_FEE = '55555555-5555-4555-8555-555555555555'
const NOWHERE = '66666666-6666-4666-8666-666666666666'

const KEY = { type: 'api_key', label: 'Bokföringsrobot', userId: 'user-1' } as const

const line = (journal_entry_id: string, account_number: string, debit_amount: number, credit_amount: number) => ({
  journal_entry_id,
  account_number,
  debit_amount,
  credit_amount,
  currency: 'SEK',
  amount_in_currency: null,
})
// Office supplies on 5410, which the company's rule names; a bank fee on 6570, which it does not.
const supplies = (id: string) => [line(id, '5410', 1250, 0), line(id, '1930', 0, 1250)]
const fee = (id: string) => [line(id, '6570', 1250, 0), line(id, '1930', 0, 1250)]

const entry = (id: string, company_id: string, lines: ReturnType<typeof line>[]) => ({
  id,
  company_id,
  status: 'posted',
  entry_date: '2026-11-03',
  source_type: 'manual',
  journal_entry_lines: lines,
})

function database() {
  const entries = [
    entry(OWN_SUPPLIES, COMPANY, supplies(OWN_SUPPLIES)),
    entry(OWN_FEE, COMPANY, fee(OWN_FEE)),
    entry(FOREIGN_SUPPLIES, OTHER_COMPANY, supplies(FOREIGN_SUPPLIES)),
    entry(FOREIGN_FEE, OTHER_COMPANY, fee(FOREIGN_FEE)),
  ]
  const db = createRowsMockSupabase({
    transactions: [
      {
        id: TX,
        company_id: COMPANY,
        amount: -1250,
        currency: 'SEK',
        description: 'Kortköp',
        merchant_name: 'Kontorsvaruhuset',
        original_description: null,
        date: '2026-11-03',
        amount_sek: null,
        exchange_rate: null,
        cash_account_id: 'cash-1930',
        journal_entry_id: null,
        is_ignored: false,
        transaction_voucher_links: [],
      },
    ],
    cash_accounts: [{ id: 'cash-1930', company_id: COMPANY, ledger_account: '1930', currency: 'SEK', enabled: true, kind: 'bank' }],
    booking_review_rules: [
      {
        id: 'r-1', rule_id: 'r-1', version: 1, company_id: COMPANY, accounts: ['5410'], counterparty_key: null,
        counterparty_label: null, amount_from_sek: null, vat_treatment: null, note: null,
        valid_from: '2026-10-29T00:00:00Z', created_by: 'u-1', created_at: '2026-10-29T00:00:00Z',
        revoked_at: null, revoked_by: null, revoked_reason: null,
      },
    ],
    journal_entries: entries,
    journal_entry_lines: entries.flatMap((e) => e.journal_entry_lines),
  })
  // bulk_book_transactions checks the verifikat's company itself (BULK_BOOK_JE_NOT_FOUND).
  db.setTable('rpc:bulk_book_transactions', (chain) => {
    const args = chain[0]!.args[0] as { p_company_id: string; p_existing_journal_entry_id: string }
    const own = entries.find((e) => e.id === args.p_existing_journal_entry_id && e.company_id === args.p_company_id)
    return own
      ? {
          data: { ok: true, mode: 'link_existing', journal_entry_id: own.id, voucher_series: 'A', voucher_number: 12, linked_tx_count: 1, tx_sum: -1250, docs_linked: 0 },
          error: null,
        }
      : { data: { ok: false, code: 'BULK_BOOK_JE_NOT_FOUND', details: { journal_entry_id: args.p_existing_journal_entry_id } }, error: null }
  })
  return db
}

type Db = ReturnType<typeof database>

function link(db: Db, journalEntryId: string, dryRun: boolean) {
  return runWithActor(KEY, () =>
    bulkBookTransactions(
      { supabase: db.supabase as never, companyId: COMPANY, userId: 'user-1', log: createLogger('test') },
      { tx_ids: [TX], existing_journal_entry_id: journalEntryId } as BulkBookInput,
      { dryRun },
    ),
  )
}

const linkRpcCalls = (db: Db) => db.findCalls('rpc:bulk_book_transactions', 'rpc')

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
})

describe.each([
  ['the dry run staging runs', true],
  ['the booking', false],
])('a bulk link by a key: %s', (_label, dryRun) => {
  it.each([
    ['another company\'s verifikat a rule would match', FOREIGN_SUPPLIES],
    ['another company\'s verifikat no rule matches', FOREIGN_FEE],
    ['an id no company has', NOWHERE],
  ])('answers %s as not found, reading none of its lines and running no rule', async (_what, journalEntryId) => {
    const db = database()

    const outcome = await link(db, journalEntryId, dryRun)

    expect(outcome).toEqual({ ok: false, code: 'BULK_BOOK_VOUCHER_NOT_FOUND' })
    expect(db.tables()).not.toContain('journal_entry_lines')
    expect(db.findCalls('journal_entries', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(matchBookingOfRows).not.toHaveBeenCalled()
    expect(linkRpcCalls(db)).toEqual([])
  })

  it('refuses the company\'s own verifikat a rule matches, judged on its lines', async () => {
    const db = database()

    const outcome = await link(db, OWN_SUPPLIES, dryRun)

    expect(outcome).toEqual({ ok: false, code: 'BOOKING_REVIEW_BULK_REFUSED', details: { transaction_ids: [TX] } })
    expect(matchBookingOfRows).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY,
      [expect.objectContaining({ id: TX })],
      [expect.objectContaining({ account_number: '5410' }), expect.objectContaining({ account_number: '1930' })],
      [expect.objectContaining({ id: 'r-1' })],
    )
    expect(linkRpcCalls(db)).toEqual([])
  })
})

describe('a bulk link by a key to the company\'s own verifikat no rule matches', () => {
  it('stages: the dry run answers the link', async () => {
    const db = database()

    const outcome = await link(db, OWN_FEE, true)

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { mode: 'link_existing', existing_journal_entry_id: OWN_FEE, existing_entry_date: '2026-11-03', tx_sum: -1250 },
    })
    expect(matchBookingOfRows).toHaveBeenCalledTimes(1)
  })

  it('links the row through bulk_book_transactions', async () => {
    const db = database()

    const outcome = await link(db, OWN_FEE, false)

    expect(outcome).toMatchObject({ ok: true, data: { mode: 'link_existing', journal_entry_id: OWN_FEE, linked_tx_count: 1 } })
    expect(linkRpcCalls(db)).toEqual([
      [expect.objectContaining({ p_company_id: COMPANY, p_existing_journal_entry_id: OWN_FEE, p_tx_ids: [TX] })],
    ])
  })
})

// The RPC refuses under names of its own. The door answers with the codes it
// publishes, the dry run's: another one has no sentence and is an internal error.
describe('a bulk link the database refuses', () => {
  function refusing(code: string, details?: Record<string, unknown>) {
    const db = database()
    db.setTable('rpc:bulk_book_transactions', { data: { ok: false, code, ...(details ? { details } : {}) }, error: null })
    return db
  }

  it.each([
    ['is not the company\'s', 'BULK_BOOK_JE_NOT_FOUND', { journal_entry_id: OWN_FEE }, 'BULK_BOOK_VOUCHER_NOT_FOUND'],
    ['has been reversed since', 'BULK_BOOK_JE_NOT_POSTED', { status: 'reversed' }, 'BULK_BOOK_VOUCHER_NOT_POSTED'],
  ])('answers a verifikat that %s as the dry run does', async (_what, rpcCode, details, code) => {
    const outcome = await link(refusing(rpcCode, details), OWN_FEE, false)

    expect(outcome).toEqual({ ok: false, code, details })
  })

  it('has a sentence for every refusal the newest bulk_book_transactions knows', async () => {
    const { body } = latestFunctionBodies().get('bulk_book_transactions')!
    const rpcCodes = [...new Set([...body.matchAll(/'code',\s*'([A-Z_]+)'/g)].map((m) => m[1]!))]
    expect(rpcCodes).toEqual(expect.arrayContaining(['BULK_BOOK_JE_NOT_FOUND', 'BULK_BOOK_JE_NOT_POSTED', 'BULK_BOOK_UNBALANCED']))

    const unexplained: string[] = []
    for (const rpcCode of rpcCodes) {
      const outcome = await link(refusing(rpcCode), OWN_FEE, false)
      if (outcome.ok || !hasErrorEntry(outcome.code)) unexplained.push(rpcCode)
    }
    // A line leaves this door with its dimensions as an object or with none
    // (mergeDimensionBags), so this one answers a bug of ours: a 500 is right.
    expect(unexplained).toEqual(['BULK_BOOK_INVALID_DIMENSIONS'])
  })
})

// A read of the verifikat that does not answer is neither not found nor a
// verifikat without lines: nothing is written and no rule is judged on it.
describe('a bulk link by a key when the verifikat cannot be read', () => {
  const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

  function unreadable() {
    const db = database()
    db.setTable('journal_entries', { data: null, error: TIMEOUT })
    return db
  }

  it('fails the dry run as the dry run\'s own read of the verifikat does', async () => {
    const db = unreadable()

    const outcome = await link(db, OWN_SUPPLIES, true)

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', error: TIMEOUT })
    expect(matchBookingOfRows).not.toHaveBeenCalled()
  })

  it('asks the approval to put the proposal back to pending, before any write', async () => {
    const db = unreadable()

    const outcome = await link(db, OWN_SUPPLIES, false)

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(matchBookingOfRows).not.toHaveBeenCalled()
    expect(linkRpcCalls(db)).toEqual([])
  })
})
