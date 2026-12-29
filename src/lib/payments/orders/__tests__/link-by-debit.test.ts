/**
 * Orders without a supplier invoice (skattekonto, salary) are linked to
 * their own debit and executed, never booked by it: a signed order whose
 * bank keeps answering RCVD is otherwise left waiting for good.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { createIngestClaims, type IngestBatch } from '@/lib/transactions/ingest-matcher'
import type { IngestResult, RawTransaction } from '@/types'

const mockCreateJournalEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: (...args: unknown[]) => mockCreateJournalEntry(...args),
  findFiscalPeriod: vi.fn(),
  reverseEntry: vi.fn(),
}))
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: vi.fn() } }))
// The service writer a caller that passes none gets (a bank ingest); the
// tests that reach it set it.
const mock = vi.hoisted(() => ({ writer: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.writer }))
// A manual payment's debit is booked once linked (manual-booking.test.ts covers the booking itself).
const mockBookManual = vi.hoisted(() => vi.fn())
vi.mock('../manual-booking', () => ({ bookManualOrderDebit: mockBookManual }))
// An utlägg payment's debit books its claims paid (bank-payment-debit.test.ts covers the booking itself).
const mockBookExpensePayout = vi.hoisted(() => vi.fn())
vi.mock('@/lib/composition/expense-payout-debit', () => ({
  EXPENSE_PAYOUT_DEBIT: { id: 'expense-claims-bank-payment', module: 'expenses', book: mockBookExpensePayout },
}))

import { linkOrderToDebit, loadOpenPaymentOrders, PAYMENT_ORDER_MATCH_METHOD } from '../auto-settle'
import { debitOfTransaction, findLinkableOrderForDebit, findOrderForDebit, isDebitLinkableOrder } from '../debit-match'
import { paymentOrderIngestMatcher } from '../ingest-matcher'
import {
  ARCIM,
  arcimDebit,
  arcimOrder,
  asSession,
  RCVD_TAX,
  rcvdTaxBatch,
  rcvdTaxDebit,
  rcvdTaxOrder,
  salaryDebit,
  salaryOrder,
} from './fixtures'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as unknown as Logger
let db: ReturnType<typeof createTableMockSupabase>

/** The order as the loaders hand it on once its finished signing is read: signed_at from the batch. */
const signedTaxOrder = (overrides = {}) => rcvdTaxOrder({ signed_at: rcvdTaxBatch().signed_at, ...overrides })

function writes(): Array<{ table: string; method: string; args: unknown[] }> {
  return db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))
}

function events(): Array<Record<string, unknown>> {
  return db.findCalls('payment_order_events', 'insert').flatMap(([rows]) => rows as Array<Record<string, unknown>>)
}

/** The answers a link reads, and the compare-and-set when the same client writes it. */
const linkAnswers = () => ({
  payment_orders: [
    { data: rcvdTaxOrder() }, // read again before the link
    { data: [] }, // no other order is linked to the debit
    { data: [{ id: RCVD_TAX.orderId }] }, // the compare-and-set
  ],
  payment_order_batches: { data: [rcvdTaxBatch()] },
  transactions: { data: rcvdTaxDebit() },
  payment_order_events: { data: null },
})

beforeEach(() => {
  vi.clearAllMocks()
  mock.writer = null
  db = createTableMockSupabase(linkAnswers())
})

describe('findLinkableOrderForDebit', () => {
  const debit = debitOfTransaction(rcvdTaxDebit())

  it("links the signed skattekonto order to its booked debit by Skatteverket's hyphenated bankgiro", () => {
    expect(findLinkableOrderForDebit(debit, [signedTaxOrder()])).toEqual({ order: signedTaxOrder(), basis: 'payee' })
  })

  it('never links an order whose signing did not finish: awaiting_signature without signed_at, or still submitted', () => {
    expect(isDebitLinkableOrder(rcvdTaxOrder())).toBe(false)
    expect(findLinkableOrderForDebit(debit, [rcvdTaxOrder()])).toBeNull()
    expect(findLinkableOrderForDebit(debit, [signedTaxOrder({ status: 'submitted' })])).toBeNull()
  })

  it.each(['submitted', 'awaiting_signature', 'accepted'] as const)('links one the bank does not find by the same evidence, %s as far as we know', (status) => {
    const lost = rcvdTaxOrder({ status, provider_status_at: '2026-10-26T17:05:00Z', provider_not_found_at: '2026-10-26T17:20:00Z' })
    expect(findLinkableOrderForDebit(debit, [lost])).toEqual({ order: lost, basis: 'payee' })
    expect(findLinkableOrderForDebit({ ...debit, description: 'BETALNING' }, [lost])).toBeNull()
  })

  it('links an unsigned one that may be signed all the same, by the same evidence', () => {
    const maybe = { ...rcvdTaxOrder({ status: 'submitted' }), maybe_signed: true }
    expect(findLinkableOrderForDebit(debit, [maybe])).toEqual({ order: maybe, basis: 'payee' })
    expect(findLinkableOrderForDebit({ ...debit, description: 'BETALNING' }, [maybe])).toBeNull()
  })

  it('no longer links an unsigned one once the bank finds it again', () => {
    const found = rcvdTaxOrder({ status: 'submitted', provider_status_at: '2026-10-26T17:30:00Z', provider_not_found_at: '2026-10-26T17:20:00Z' })
    expect(findLinkableOrderForDebit(debit, [found])).toBeNull()
  })

  it('never links another amount, another account, a day outside the window, or an order linked already', () => {
    expect(findLinkableOrderForDebit({ ...debit, amount: -12344 }, [signedTaxOrder()])).toBeNull()
    expect(findLinkableOrderForDebit({ ...debit, cash_account_id: null }, [signedTaxOrder()])).toBeNull()
    expect(findLinkableOrderForDebit({ ...debit, date: '2026-10-31' }, [signedTaxOrder()])).toBeNull()
    expect(findLinkableOrderForDebit(debit, [signedTaxOrder({ status: 'executed', matched_transaction_id: 'tx-other' })])).toBeNull()
  })

  it('wants the debit to name the order besides its amount: no bankgiro, no OCR, no end-to-end id is no link', () => {
    expect(findLinkableOrderForDebit({ ...debit, description: 'BETALNING' }, [signedTaxOrder()])).toBeNull()
    expect(findLinkableOrderForDebit({ ...debit, description: 'BETALNING OCR 1655446688087' }, [signedTaxOrder()])).toMatchObject({ basis: 'reference' })
    expect(
      findLinkableOrderForDebit({ ...debit, description: 'BETALNING', end_to_end_id: signedTaxOrder().end_to_end_id.toUpperCase() }, [signedTaxOrder()]),
    ).toMatchObject({ basis: 'end_to_end_id' })
  })

  it('never links by amount a debit that carries another of our end-to-end ids', () => {
    expect(findLinkableOrderForDebit({ ...debit, end_to_end_id: `ACC${'f'.repeat(32)}` }, [signedTaxOrder()])).toBeNull()
  })

  it("links a salary payment by the run's message, compared without regard to case or å/ä/ö", () => {
    const match = findLinkableOrderForDebit(debitOfTransaction(salaryDebit('tx-1')), [salaryOrder('s1')])
    expect(match).toMatchObject({ basis: 'reference' })
    expect(match?.order.id).toBe('s1')
  })

  it("tells two salaries of one amount apart by the bank's own id of each in the text", () => {
    const twins = [
      salaryOrder('s1', { provider_payment_id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d' }),
      salaryOrder('s2', { provider_payment_id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' }),
    ]
    const text = '5990000001 EndToEndID: 1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed'
    const row = debitOfTransaction(salaryDebit('tx-1', { description: text, original_description: text }))

    expect(findLinkableOrderForDebit(row, twins)).toMatchObject({ order: { id: 's2' }, basis: 'end_to_end_id' })
    // Of another amount it is not that payment's own debit.
    expect(findLinkableOrderForDebit({ ...row, amount: -1 }, twins)).toBeNull()
  })

  it("never links an utlägg payment by its message alone: a transfer typed in the online bank may say 'Utlägg' too", () => {
    const utlagg = salaryOrder('e1', { purpose: 'expense_payout', salary_run_id: null, reference: 'Utlägg', payee_name: 'Anna Exempel' })
    const typedByHand = debitOfTransaction(salaryDebit('tx-1', { description: 'UTLÄGG', original_description: 'UTLÄGG' }))
    expect(findLinkableOrderForDebit(typedByHand, [utlagg])).toBeNull()
    // The payee or the bank's end-to-end id names it.
    expect(findLinkableOrderForDebit({ ...typedByHand, description: 'UTLÄGG ANNA EXEMPEL' }, [utlagg])).toMatchObject({ basis: 'payee' })
    expect(findLinkableOrderForDebit({ ...typedByHand, end_to_end_id: utlagg.end_to_end_id }, [utlagg])).toMatchObject({ basis: 'end_to_end_id' })
  })

  it('does not guess between two salary payments of the same amount the message cannot tell apart, and lets the payee account decide', () => {
    const twins = [salaryOrder('s1'), salaryOrder('s2', { payee_clearing: '6000', payee_account: '123456789' })]
    expect(findLinkableOrderForDebit(debitOfTransaction(salaryDebit('tx-1')), twins)).toBeNull()

    const named = debitOfTransaction(salaryDebit('tx-1', { counterparty_account: '000608123456789' }))
    expect(findLinkableOrderForDebit(named, twins)).toMatchObject({ order: { id: 's2' }, basis: 'payee' })
  })

  it('leaves supplier invoice orders to findOrderForDebit, which still never takes an order without an invoice', () => {
    const supplierDebit = debitOfTransaction(arcimDebit())
    expect(findLinkableOrderForDebit(supplierDebit, [arcimOrder()])).toBeNull()
    expect(findOrderForDebit(supplierDebit, [arcimOrder()])).toMatchObject({ basis: 'payee', confidence: 0.98 })
    expect(findOrderForDebit(debit, [signedTaxOrder()])).toBeNull()
  })
})

describe('linkOrderToDebit', () => {
  // As the status sync links: one service client reads and writes.
  const link = () =>
    linkOrderToDebit(db.supabase as unknown as SupabaseClient, {
      order: { id: RCVD_TAX.orderId, company_id: RCVD_TAX.companyId },
      transaction: { id: RCVD_TAX.transactionId },
      basis: 'payee',
      log,
      writer: db.supabase as unknown as SupabaseClient,
    })

  it('links nothing when the order cannot be read again: link_failed, never "not linkable"', async () => {
    db.setTable('payment_orders', { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    expect(await link()).toEqual({ ok: false, reason: 'link_failed' })
    expect(writes()).toEqual([])
  })

  it('links nothing when the debit cannot be read again: link_failed, never "not open"', async () => {
    db.setTable('transactions', { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    expect(await link()).toEqual({ ok: false, reason: 'link_failed' })
    expect(writes()).toEqual([])
  })

  it('moves the RCVD order of a finished signing to executed on its debit, linked, with a matched event, and books nothing', async () => {
    expect(await link()).toEqual({ ok: true, fromStatus: 'awaiting_signature' })

    // The signing is read for the order still awaiting_signature.
    expect(db.findCalls('payment_order_batches', 'in')).toEqual([['id', [RCVD_TAX.batchId]]])
    const update = db.findCall('payment_orders', 'update')?.[0] as Record<string, unknown>
    expect(update).toMatchObject({
      status: 'executed',
      executed_at: '2026-10-27T00:00:00.000Z',
      matched_transaction_id: RCVD_TAX.transactionId,
    })
    expect(typeof update.matched_at).toBe('string')
    // Compare-and-set on the status read, and never over another link.
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'awaiting_signature'])
    expect(db.findCalls('payment_orders', 'is')).toEqual(
      expect.arrayContaining([['matched_transaction_id', null], ['supplier_invoice_id', null]]),
    )
    expect(events()).toEqual([
      expect.objectContaining({
        payment_order_id: RCVD_TAX.orderId,
        event_type: 'matched',
        from_status: 'awaiting_signature',
        to_status: 'executed',
        provider_status: 'RCVD',
        detail: expect.objectContaining({
          transaction_id: RCVD_TAX.transactionId,
          by: 'debit',
          method: PAYMENT_ORDER_MATCH_METHOD,
          matched_by: 'payee',
          purpose: 'skattekonto',
        }),
      }),
    ])
    // Only the order and its event are written: no journal entry, no transaction update.
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
    expect(writes().map((w) => `${w.table}.${w.method}`)).toEqual(['payment_orders.update', 'payment_order_events.insert'])
  })

  it('moves one the bank does not find from submitted to executed on its debit', async () => {
    db.setTable('payment_orders', [
      { data: rcvdTaxOrder({ status: 'submitted', provider_status_at: '2026-10-26T17:05:00Z', provider_not_found_at: '2026-10-26T17:20:00Z' }) },
      { data: [] },
      { data: [{ id: RCVD_TAX.orderId }] },
    ])

    expect(await link()).toEqual({ ok: true, fromStatus: 'submitted' })
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'executed', matched_transaction_id: RCVD_TAX.transactionId })
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'submitted'])
  })

  it('keeps the time the bank reported for an order it already executed', async () => {
    db.setTable('payment_orders', [
      { data: rcvdTaxOrder({ status: 'executed', provider_status: 'ACSC', executed_at: '2026-10-27T03:00:00Z', signed_at: '2026-10-26T17:09:00Z' }) },
      { data: [] },
      { data: [{ id: RCVD_TAX.orderId }] },
    ])

    expect(await link()).toEqual({ ok: true, fromStatus: 'executed' })
    expect(db.findCall('payment_orders', 'update')?.[0]).not.toHaveProperty('executed_at', expect.anything())
  })

  it('leaves an order whose signing never finished, and writes nothing', async () => {
    db.setTable('payment_order_batches', { data: [rcvdTaxBatch({ status: 'awaiting_signature', signed_at: null })] })

    expect(await link()).toEqual({ ok: false, reason: 'order_not_linkable' })
    expect(writes()).toEqual([])
  })

  it('links the debit of an unsigned one that may be signed with another payment of its signing, and of no other unsigned one', async () => {
    const unsigned = rcvdTaxOrder({ status: 'submitted' })
    const signed = { ...rcvdTaxOrder({ id: 'signed-with-it' }), signed_at: rcvdTaxBatch().signed_at }
    for (const [beside, outcome] of [[[], { ok: false, reason: 'order_not_linkable' }], [[signed], { ok: true }]] as const) {
      db.setTable('payment_orders', [
        { data: unsigned }, // read again before the link
        { data: [unsigned, ...beside] }, // the payments of its signing
        { data: [] }, // no other order is linked to the debit
        { data: [{ id: RCVD_TAX.orderId }] }, // the compare-and-set
      ])
      expect(await link()).toMatchObject(outcome)
    }
  })

  it('leaves a debit of another amount, and writes nothing', async () => {
    db.setTable('transactions', { data: rcvdTaxDebit({ amount: -12000 }) })

    expect(await link()).toEqual({ ok: false, reason: 'debit_does_not_match' })
    expect(writes()).toEqual([])
  })

  it('never links a debit another order is linked to already', async () => {
    db.setTable('payment_orders', [{ data: rcvdTaxOrder() }, { data: [{ id: 'other-order' }] }])

    expect(await link()).toEqual({ ok: false, reason: 'transaction_linked_elsewhere' })
    expect(writes()).toEqual([])
  })

  it('reports a lost compare-and-set without an event', async () => {
    db.setTable('payment_orders', [{ data: rcvdTaxOrder() }, { data: [] }, { data: [] }])

    expect(await link()).toEqual({ ok: false, reason: 'link_failed' })
    expect(events()).toEqual([])
    expect(log.warn).toHaveBeenCalled()
  })
})

describe('loadOpenPaymentOrders with orders without an invoice', () => {
  it('loads the RCVD order of a finished signing as signed, next to the supplier orders, and drops one whose signing is open', async () => {
    const open = rcvdTaxOrder({ id: 'tax-open', batch_id: 'batch-open', end_to_end_id: `ACC${'1'.repeat(32)}` })
    db.setTable('payment_orders', { data: [arcimOrder(), rcvdTaxOrder(), open] })
    db.setTable('payment_order_batches', {
      data: [rcvdTaxBatch(), rcvdTaxBatch({ id: 'batch-open', status: 'awaiting_signature', signed_at: null })],
    })

    const orders = await loadOpenPaymentOrders(db.supabase as unknown as SupabaseClient, RCVD_TAX.companyId)

    expect(orders.map((o) => [o.id, o.signed_at])).toEqual([
      [ARCIM.orderId, arcimOrder().signed_at],
      [RCVD_TAX.orderId, rcvdTaxBatch().signed_at],
    ])
  })

  it('loads an unsigned order only when the bank does not find its payment, or when it may be signed with such a one', async () => {
    const lost = rcvdTaxOrder({ id: 'tax-lost', status: 'submitted', provider_status_at: null, provider_not_found_at: '2026-10-26T17:20:00Z' })
    const beside = rcvdTaxOrder({ id: 'tax-beside', status: 'submitted' })
    const alone = rcvdTaxOrder({ id: 'tax-alone', status: 'submitted', batch_id: 'batch-alone' })
    db.setTable('payment_orders', { data: [alone, beside, lost] })
    const orders = await loadOpenPaymentOrders(db.supabase as unknown as SupabaseClient, RCVD_TAX.companyId)
    expect(orders.map((o) => [o.id, isDebitLinkableOrder(o)])).toEqual([['tax-beside', true], ['tax-lost', true]])
  })
})

describe('the payment-order ingest pass and a debit of an order without an invoice', () => {
  let service: ReturnType<typeof createTableMockSupabase>

  /** A poll or a file import: the batch's client is the person's session, which only reads payment orders. */
  function ingestBatch(): IngestBatch {
    return {
      supabase: db.supabase as unknown as SupabaseClient,
      companyId: RCVD_TAX.companyId,
      userId: RCVD_TAX.userId,
      options: {},
      log,
      result: { auto_matched_invoices: 0 } as IngestResult,
      claims: createIngestClaims(),
      pools: { customerInvoices: vi.fn(), supplierInvoices: [] },
      logMatch: vi.fn(),
    }
  }
  const raw = { date: '2026-10-27', amount: -12345, description: '5050-1055 Betalning', currency: 'SEK' } as RawTransaction

  beforeEach(() => {
    db = createTableMockSupabase(asSession(linkAnswers()))
    service = createTableMockSupabase({ payment_orders: { data: [{ id: RCVD_TAX.orderId }] }, payment_order_events: { data: null } })
    mock.writer = service.supabase
  })

  it("links the order with the service writer, filtered to the order and the company it was read from, and leaves the row to the passes after it: nothing booked, no hint", async () => {
    const batch = ingestBatch()
    const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [signedTaxOrder()] }, { tx: rcvdTaxDebit({ journal_entry_id: null }), raw, reread: false })

    expect(outcome).toBe('none')
    expect(batch.claims.has('payment_order', RCVD_TAX.orderId)).toBe(true)
    // The session writes nothing; the service writer writes the link, compare-and-set as the status sync's, and its event.
    expect(writes()).toEqual([])
    expect(service.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'executed', matched_transaction_id: RCVD_TAX.transactionId })
    expect(service.findCalls('payment_orders', 'eq')).toEqual([['id', RCVD_TAX.orderId], ['company_id', RCVD_TAX.companyId], ['status', 'awaiting_signature']])
    expect(service.findCalls('payment_orders', 'is')).toEqual([['matched_transaction_id', null], ['supplier_invoice_id', null]])
    expect(service.findCall('payment_order_events', 'insert')?.[0]).toEqual([
      expect.objectContaining({ company_id: RCVD_TAX.companyId, payment_order_id: RCVD_TAX.orderId, event_type: 'matched', to_status: 'executed' }),
    ])
    expect(service.tables()).toEqual(['payment_orders', 'payment_order_events'])
    expect(batch.logMatch).not.toHaveBeenCalled()
    expect(batch.result.auto_matched_invoices).toBe(0)
    expect(mockCreateJournalEntry).not.toHaveBeenCalled()
  })

  it('logs a refused link with the order id and leaves the order to the status sync', async () => {
    service.setTable('payment_orders', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const batch = ingestBatch()

    const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [signedTaxOrder()] }, { tx: rcvdTaxDebit({ journal_entry_id: null }), raw, reread: false })

    expect(outcome).toBe('none')
    expect(service.findCalls('payment_order_events', 'insert')).toEqual([])
    expect(log.error).toHaveBeenCalledWith(
      'payment order could not be linked to its debit',
      undefined,
      expect.objectContaining({ orderId: RCVD_TAX.orderId, transactionId: RCVD_TAX.transactionId, code: '57014' }),
    )
    expect(log.info).toHaveBeenCalledWith('payment order left for the status sync', expect.objectContaining({ orderId: RCVD_TAX.orderId, reason: 'link_failed' }))
  })

  it("never links with the service writer from a bank file the person uploaded: the link is the person's own and refused, as before", async () => {
    const fromFile = rcvdTaxDebit({ journal_entry_id: null, import_source: 'csv_generic' })
    db = createTableMockSupabase(asSession({ ...linkAnswers(), transactions: { data: fromFile } }))
    const batch = ingestBatch()

    const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [signedTaxOrder()] }, { tx: fromFile, raw, reread: false })

    expect(outcome).toBe('none')
    // The status sync trusts only bank-feed debits to move an order: a file's never reaches the service role.
    expect(service.tables()).toEqual([])
    expect(writes().map((w) => `${w.table}.${w.method}`)).toEqual(['payment_orders.update'])
    expect(events()).toEqual([])
    expect(log.error).toHaveBeenCalledWith(
      'payment order could not be linked to its debit',
      undefined,
      expect.objectContaining({ orderId: RCVD_TAX.orderId, code: '42501' }),
    )
  })

  describe('a manual payment', () => {
    /** The skattekonto fixture as a payment a person entered by hand to the same bankgiro. */
    const manual = (overrides = {}) =>
      signedTaxOrder({ purpose: 'manual', payee_source: 'manual', payee_name: 'Långivaren AB', reference_type: 'message', reference: 'Amortering', counter_account: '2393', ...overrides })

    beforeEach(() => {
      db = createTableMockSupabase(asSession({ ...linkAnswers(), payment_orders: [{ data: manual() }, { data: [] }, { data: [{ id: RCVD_TAX.orderId }] }] }))
    })

    it('books the debit against its counter account once linked, and explains the row', async () => {
      mockBookManual.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-1' })
      const batch = ingestBatch()
      const tx = rcvdTaxDebit({ journal_entry_id: null })

      const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [manual()] }, { tx, raw, reread: false })

      expect(outcome).toBe('explained')
      expect(service.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'executed', matched_transaction_id: RCVD_TAX.transactionId })
      expect(mockBookManual).toHaveBeenCalledWith(db.supabase, { order: expect.objectContaining({ id: RCVD_TAX.orderId, purpose: 'manual' }), transaction: tx, log })
    })

    it('leaves the row to the passes after it when the booking is refused', async () => {
      mockBookManual.mockResolvedValueOnce({ ok: false, reason: 'booking_refused', code: 'PERIOD_LOCKED' })
      const batch = ingestBatch()

      const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [manual()] }, { tx: rcvdTaxDebit({ journal_entry_id: null }), raw, reread: false })

      expect(outcome).toBe('none')
      expect(service.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'executed' })
    })

    it('books nothing when the link is refused', async () => {
      service.setTable('payment_orders', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      const batch = ingestBatch()

      const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [manual()] }, { tx: rcvdTaxDebit({ journal_entry_id: null }), raw, reread: false })

      expect(outcome).toBe('none')
      expect(mockBookManual).not.toHaveBeenCalled()
    })
  })

  describe('an utlägg payment', () => {
    /** The skattekonto fixture as a payment of an employee's utlägg. */
    const utlagg = (overrides = {}) =>
      signedTaxOrder({ purpose: 'expense_payout', payee_source: 'employee', payee_name: 'Anna Berg', reference_type: 'message', reference: 'Utlägg', ...overrides })

    beforeEach(() => {
      db = createTableMockSupabase(asSession({ ...linkAnswers(), payment_orders: [{ data: utlagg() }, { data: [] }, { data: [{ id: RCVD_TAX.orderId }] }] }))
    })

    it('books its claims paid once linked, and explains the row', async () => {
      mockBookExpensePayout.mockResolvedValueOnce({ ok: true, journalEntryId: 'je-1' })
      const batch = ingestBatch()
      const tx = rcvdTaxDebit({ journal_entry_id: null })

      const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [utlagg()] }, { tx, raw, reread: false })

      expect(outcome).toBe('explained')
      expect(mockBookExpensePayout).toHaveBeenCalledWith(db.supabase, {
        order: expect.objectContaining({ id: RCVD_TAX.orderId, purpose: 'expense_payout' }),
        transaction: tx,
        log,
      })
      expect(mockBookManual).not.toHaveBeenCalled()
    })

    it('keeps the row from the passes after it when the booking is refused: its claims are booked against it alone', async () => {
      mockBookExpensePayout.mockResolvedValueOnce({ ok: false, reason: 'booking_refused', code: 'PERIOD_LOCKED' })
      const outcome = await paymentOrderIngestMatcher.match(ingestBatch(), { orders: [utlagg()] }, { tx: rcvdTaxDebit({ journal_entry_id: null }), raw, reread: false })
      expect(outcome).toBe('explained')
    })
  })

  it('books nothing for a skattekonto order it links', async () => {
    const batch = ingestBatch()
    await paymentOrderIngestMatcher.match(batch, { orders: [signedTaxOrder()] }, { tx: rcvdTaxDebit({ journal_entry_id: null }), raw, reread: false })
    expect(mockBookManual).not.toHaveBeenCalled()
    expect(mockBookExpensePayout).not.toHaveBeenCalled()
  })

  it('does nothing for an order whose signing did not finish', async () => {
    const batch = ingestBatch()
    const outcome = await paymentOrderIngestMatcher.match(batch, { orders: [rcvdTaxOrder()] }, { tx: rcvdTaxDebit(), raw, reread: false })

    expect(outcome).toBe('none')
    expect(writes()).toEqual([])
    expect(service.tables()).toEqual([])
    expect(batch.claims.has('payment_order', RCVD_TAX.orderId)).toBe(false)
  })
})
