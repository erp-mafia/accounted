/**
 * matchTransactionBatch asks whether the same payment is booked already from
 * another copy of its bank row, through the bank rows' own check
 * (../booking-duplicate-detection.ts). The already-explained guard it asked
 * before sees only verifikat no bank row is linked to. The detectors run here
 * against rows; only the booking itself and what follows it are replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createGatewaySupabase, type GatewayRequest } from '@/tests/gateway-supabase'
import { createLogger } from '@/lib/logger'

const { mockCommitBatch, mockHistory, mockFindCash, mockSingle } = vi.hoisted(() => ({
  mockCommitBatch: vi.fn(),
  mockHistory: vi.fn(),
  mockFindCash: vi.fn(),
  mockSingle: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({ commitMatchBatchAllocation: mockCommitBatch }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: mockHistory }))
vi.mock('@/lib/invoices/batch-cash-method-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/batch-cash-method-guard')>()),
  findCashMethodUnbookedAllocations: mockFindCash,
  settleSingleSupplierPayment: mockSingle,
}))
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/registration-first', () => ({
  planRegistrationsBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookRegistrationsBeforeBatchSettlement: vi.fn(async () => ({ ok: true, journalEntryIds: {}, postedJournalEntryIds: {}, warnings: [] })),
}))
vi.mock('@/lib/invoices/sale-first', () => ({
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
  bookSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, journalEntryIds: {}, postedJournalEntryIds: {}, warnings: [] })),
}))
vi.mock('@/lib/transactions/batch-allocation-events', () => ({ emitBatchAllocationEvents: vi.fn(async () => undefined) }))
vi.mock('@/lib/invoices/clear-settled-batch-allocations', () => ({ clearSettledBatchAllocationSuggestions: vi.fn(async () => undefined) }))
vi.mock('@/lib/transactions/inbox-underlag', () => ({ propagateUnderlagForBookedTransaction: vi.fn(async () => undefined) }))
vi.mock('@/lib/collections/forward-hook', () => ({ scheduleCollectionForwardDrain: vi.fn() }))

import { transactionsMatchBatch } from '@/lib/operations/transactions'
import { MatchBatchSchema } from '@/lib/api/schemas'
import { matchTransactionBatch, type MatchBatchInput } from '../match-batch'

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY = id(1)
const USER = id(2)
const BANK = id(11)
const ROW = id(21)
const BOOKED_ROW = id(22)
const ENTRY = id(31)
const HAND_ENTRY = id(32)
const NEW_ENTRY = id(33)
const DAY = '2026-11-14'

const SIDES = {
  in: { amount: 3000, kind: 'customer_invoice', table: 'invoices', ids: [id(41), id(42)] },
  out: { amount: -3000, kind: 'supplier_invoice', table: 'supplier_invoices', ids: [id(43), id(44)] },
} as const
type Side = keyof typeof SIDES

const input = (side: Side, over: Row = {}): MatchBatchInput => {
  const { kind, ids } = SIDES[side]
  const key = kind === 'customer_invoice' ? 'invoice_id' : 'supplier_invoice_id'
  return MatchBatchSchema.parse({
    allocations: [{ kind, [key]: ids[0], amount: 1000 }, { kind, [key]: ids[1], amount: 2000 }],
    ...over,
  })
}

const bankRow = (rowId: string, side: Side, over: Row = {}): Row => ({
  id: rowId, company_id: COMPANY, date: DAY, amount: SIDES[side].amount, currency: 'SEK', amount_sek: null, exchange_rate: null,
  description: 'BGGIRERING', original_description: null, reference: null, end_to_end_id: null, merchant_name: null,
  cash_account_id: BANK, journal_entry_id: null, is_booked: false, is_ignored: false, reconciliation_method: null, external_id: null,
  import_source: 'manual', bank_connection_id: null, provider_transaction_id: null, bank_file_import_id: null, balance_after: null,
  transaction_voucher_links: [], ...over,
})
const entry = (entryId: string, over: Row = {}): Row => ({
  id: entryId, company_id: COMPANY, entry_date: DAY, description: 'Betalning', voucher_series: 'A', voucher_number: 153, status: 'posted',
  source_type: 'invoice_paid', source_id: null, bank_booking_context: null, ...over,
})
const leg = (entryId: string, side: Side, amount = 3000): Row => ({
  id: id(900 + Number(entryId.slice(-2))), journal_entry_id: entryId, account_number: '1930',
  debit_amount: side === 'in' ? amount : 0, credit_amount: side === 'in' ? 0 : amount,
})

const books = (side: Side, over: Tables = {}, refuse?: (request: GatewayRequest) => boolean) =>
  createGatewaySupabase(
    {
      cash_accounts: [{ id: BANK, company_id: COMPANY, ledger_account: '1930', currency: 'SEK' }],
      [SIDES[side].table]: SIDES[side].ids.map((invoiceId, i) => ({
        id: invoiceId, company_id: COMPANY, document_type: 'invoice', credited_invoice_id: null, credit_notes: [], currency: 'SEK',
        exchange_rate: null, total: (i + 1) * 1000, remaining_amount: (i + 1) * 1000, paid_amount: 0, journal_entry_id: null,
      })),
      transactions: [bankRow(ROW, side)],
      ...over,
    },
    { refuse },
  )
/** The payment booked from another copy of its bank row. */
const copyBooked = (side: Side, over: Row = {}): Tables => ({
  transactions: [bankRow(ROW, side), bankRow(BOOKED_ROW, side, { journal_entry_id: ENTRY, is_booked: true, ...over })],
  journal_entries: [entry(ENTRY)],
  journal_entry_lines: [leg(ENTRY, side)],
})
/** The bank rows of the days around the payment cannot be read. */
const UNREAD = (r: GatewayRequest) => r.table === 'transactions' && r.url.includes('date=gte')
const SEEN = { force: true, expected_duplicate_journal_entry_id: ENTRY }

const run = (db: ReturnType<typeof books>, body: MatchBatchInput, options: Parameters<typeof matchTransactionBatch>[3] = {}) =>
  matchTransactionBatch(
    { supabase: db.supabase as SupabaseClient, companyId: COMPANY, userId: USER, log: createLogger('test') },
    ROW,
    body,
    options,
  )

beforeEach(() => {
  vi.clearAllMocks()
  mockFindCash.mockResolvedValue({ ok: true, unbooked: [] })
  mockCommitBatch.mockResolvedValue({
    data: { ok: true, tx_id: ROW, journal_entry_id: NEW_ENTRY, voucher_series: 'A', voucher_number: 154, allocations: [], total_allocated: 3000, leftover: 0 },
    error: null,
  })
})

describe.each<[Side]>([['in'], ['out']])('a payment %s that is booked from another copy of its bank row', (side) => {
  it.each([[true], [false]])('is asked about, naming the verifikat (dry run %s)', async (dryRun) => {
    const outcome = await run(books(side, copyBooked(side)), input(side), { dryRun })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
      details: { transaction_id: ROW, candidate: { journal_entry_id: ENTRY, transaction_id: BOOKED_ROW, voucher_label: 'A153' } },
    })
    expect((outcome as { messageSv?: string }).messageSv).toContain('(A153, 2026-11-14)')
    expect(mockCommitBatch).not.toHaveBeenCalled()
    expect(mockHistory).not.toHaveBeenCalled()
  })

  it('is booked when the person names that verifikat, and the decision is kept once it is posted', async () => {
    expect(await run(books(side, copyBooked(side)), input(side, SEEN), { via: 'dashboard_force' })).toMatchObject({
      ok: true,
      data: { journal_entry_id: NEW_ENTRY },
    })
    expect(mockHistory).toHaveBeenCalledTimes(1)
    expect(mockHistory.mock.calls[0]![0]).toMatchObject({
      companyId: COMPANY,
      aggregateId: ROW,
      eventType: 'BankTransactionDuplicateDismissed',
      payload: { dismissed_journal_entry_id: ENTRY, dismissed_transaction_id: BOOKED_ROW, via: 'dashboard_force' },
    })
  })

  it('keeps no such record of a dry run, which says what is booked past, nor of a booking that was refused', async () => {
    expect(await run(books(side, copyBooked(side)), input(side, SEEN), { dryRun: true })).toMatchObject({
      ok: true,
      preview: { skipped_duplicate_check: { found: [{ journal_entry_id: ENTRY }], unread: false } },
    })
    mockCommitBatch.mockResolvedValue({ data: { ok: false, code: 'BATCH_PERIOD_LOCKED' }, error: null })
    expect(await run(books(side, copyBooked(side)), input(side, SEEN))).toMatchObject({ ok: false, code: 'BATCH_PERIOD_LOCKED' })
    expect(mockHistory).not.toHaveBeenCalled()
  })

  it('is not booked on the name of another verifikat', async () => {
    const guess = input(side, { ...SEEN, expected_duplicate_journal_entry_id: HAND_ENTRY })
    expect(await run(books(side, copyBooked(side)), guess)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH' })
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  it('books a second real payment without a question: the bank gave the two rows an id each', async () => {
    const feed = (day: string, ref: string) => ({
      import_source: 'enable_banking', bank_connection_id: id(51), date: day, provider_transaction_id: ref, external_id: `eb_X_${day}_300000_0`,
    })
    const db = books(side, {
      ...copyBooked(side),
      transactions: [
        bankRow(ROW, side, feed(DAY, 'ref-a')),
        bankRow(BOOKED_ROW, side, { ...feed('2026-11-13', 'ref-b'), journal_entry_id: ENTRY, is_booked: true }),
      ],
    })
    expect(await run(db, input(side))).toMatchObject({ ok: true, data: { journal_entry_id: NEW_ENTRY } })
  })
})

describe('the check cannot be read', () => {
  it('books for a person and says so, on the dry run too', async () => {
    const booked = await run(books('in', {}, UNREAD), input('in'))
    expect(booked).toMatchObject({ ok: true, warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
    expect(await run(books('in', {}, UNREAD), input('in'), { dryRun: true })).toMatchObject({ ok: true, preview: { duplicate_check_failed: true } })
  })

  it.each([[true], [false]])('leaves a batch nobody confirmed for a person (dry run %s)', async (dryRun) => {
    expect(await run(books('in', {}, UNREAD), input('in'), { dryRun, unattended: true })).toMatchObject({
      ok: false,
      code: 'BANK_ROW_READ_FAILED',
      details: { read: 'duplicate_check' },
    })
    expect(mockCommitBatch).not.toHaveBeenCalled()
  })

  it('does not book on a named verifikat it could not look for', async () => {
    expect(await run(books('in', {}, UNREAD), input('in', SEEN))).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH' })
  })
})

describe('beside the already-explained guard (issue #2294)', () => {
  /** A verifikat of the payment with no bank row, as "Markera som betald" posts it. */
  const byHand: Tables = { journal_entries: [entry(HAND_ENTRY, { voucher_number: 90 })], journal_entry_lines: [leg(HAND_ENTRY, 'in')] }
  const both: Tables = {
    ...copyBooked('in'),
    journal_entries: [entry(ENTRY), ...byHand.journal_entries!],
    journal_entry_lines: [leg(ENTRY, 'in'), ...byHand.journal_entry_lines!],
  }
  const SET = { force: true, expected_journal_entry_ids: [HAND_ENTRY] }

  it('a verifikat with no bank row keeps its own answer, and is asked about once', async () => {
    expect(await run(books('in', byHand), input('in'))).toMatchObject({
      ok: false,
      code: 'BATCH_TX_POSSIBLE_DUPLICATE',
      details: { force_rejected: false, vouchers: [{ journal_entry_id: HAND_ENTRY }] },
    })
    expect(await run(books('in', byHand), input('in', SET))).toMatchObject({ ok: true })
    expect(mockHistory).toHaveBeenCalledTimes(1)
  })

  it('an answer to one question is no answer to the other', async () => {
    expect(await run(books('in', both), input('in', SET))).toMatchObject({
      code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
      details: { candidate: { journal_entry_id: ENTRY } },
    })
    expect(await run(books('in', both), input('in', SEEN))).toMatchObject({ code: 'BATCH_TX_POSSIBLE_DUPLICATE', details: { force_rejected: false } })
    expect(await run(books('in', both), input('in', { ...SET, ...SEEN }))).toMatchObject({ ok: true })
    expect(mockHistory).toHaveBeenCalledTimes(2)
  })

  it('force names a verifikat of one of them, or is no answer at all', () => {
    const parse = (over: Row) => MatchBatchSchema.safeParse({ ...input('in'), ...over }).success
    expect(parse({ force: true })).toBe(false)
    expect(parse(SEEN)).toBe(true)
    expect(parse({ force: true, expected_duplicate_journal_entry_id: 'A153' })).toBe(false)
  })
})

describe('one unbooked kontantmetoden supplier invoice, handed to the single match', () => {
  const single = MatchBatchSchema.parse({ allocations: [{ kind: 'supplier_invoice', supplier_invoice_id: id(43), amount: 3000 }] })

  beforeEach(() => {
    mockFindCash.mockResolvedValue({ ok: true, unbooked: [{ kind: 'supplier_invoice', id: id(43), invoice_number: 'F-1' }] })
    mockSingle.mockResolvedValue({ ok: true, data: { journal_entry_id: NEW_ENTRY } })
  })

  it('is asked about before it is handed over, and the answer is kept', async () => {
    expect(await run(books('out', copyBooked('out')), single)).toMatchObject({ ok: false, code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' })
    expect(mockSingle).not.toHaveBeenCalled()
    expect(await run(books('out', copyBooked('out')), { ...single, ...SEEN })).toMatchObject({ ok: true })
    // The single match asks a question of its own: this verifikat has been answered for.
    expect(mockSingle.mock.calls[0]![3]).toMatchObject({ answeredDuplicateId: ENTRY })
    expect(mockHistory).toHaveBeenCalledTimes(1)
  })

  it('says once that the check could not be read', async () => {
    const warning = { code: 'DUPLICATE_CHECK_FAILED', message_sv: 'x', message_en: 'x' }
    mockSingle.mockResolvedValueOnce({ ok: true, data: {}, warnings: [warning] })
    expect(await run(books('out', {}, UNREAD), single)).toMatchObject({ ok: true, warnings: [warning] })
    const quiet = await run(books('out', {}, UNREAD), single)
    expect(quiet).toMatchObject({ ok: true, warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] })
  })
})

describe('the agent and the approver', () => {
  const stage = transactionsMatchBatch.mcp!.stage!
  const candidate = {
    transaction_id: BOOKED_ROW, journal_entry_id: ENTRY, voucher_label: 'A153', entry_date: DAY, description: null, amount: 3000,
    account_number: null, currency: null, amount_in_currency: null, amount_verified: true, unverified_reason: null,
  }

  it('the refusal names the verifikat, the way on that works and the word past it', () => {
    const refused = (over: Row = {}) =>
      stage.refusal!({ code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', details: { candidate: { ...candidate, ...over }, transaction_id: ROW } }, {} as never, [])!.message
    const link = `link the row to that verifikat (gnubok_link_transaction_to_journal_entry, journal_entry_id ${ENTRY})`
    // The booked row holds the verifikat's bank leg: a copy of it cannot be linked there.
    expect(refused()).toContain('looks already booked by verifikat A153 (2026-11-14)')
    expect(refused()).toContain('Once the user agrees that this row is a copy of the bank row that verifikat is booked from, ignore it (gnubok_ignore_transaction).')
    expect(refused()).not.toContain(link)
    expect(refused()).toContain(`expected_duplicate_journal_entry_id ${ENTRY}`)
    // No bank row of its own, or a samlingsverifikat with a part left: the row is linked there.
    expect(refused({ transaction_id: null })).toContain(`If it is the same payment, ${link}`)
    expect(refused({ covering: { unlinked: 5000 } })).toContain(`If it is the same payment, ${link}`)
  })

  it('the card says which verifikat is booked past', () => {
    const extras = stage.extras!({} as never, { skipped_duplicate_check: { found: [candidate], unread: false } })
    expect(extras?.complianceNote).toContain('Varningen för dubbel bokföring hoppas över: verifikat A153 (2026-11-14)')
  })
})
