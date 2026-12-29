import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  isSkattekontoDayInPayment,
  isSkattekontoPaymentSigned,
  readSkattekontoPaymentsTowards,
  skattekontoOrdersDuplicates,
  skattekontoPaymentDayFor,
  skattekontoPaymentPaysDeclaration,
} from '../skattekonto-day'
import { PAYMENT_ORDER_STATUSES, UNANSWERED_SIGNING_MINUTES } from '../status'

const NOW = Date.parse('2026-11-24T20:10:00Z')
const minutesBefore = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
/** A signing nobody finished, started `minutes` before NOW. */
const openSigning = (minutes: number) => ({ status: 'awaiting_signature', signing_started_at: minutesBefore(minutes) })
/** The bank has never lost it. */
const FOUND = { provider_payment_id: null, provider_status_at: null, provider_not_found_at: null, requested_execution_date: '2026-11-25' }
/** The bank holds the payment and does not find it: its last answer is older than the 404. */
const LOST = { ...FOUND, provider_payment_id: 'pay-1', provider_status_at: minutesBefore(120), provider_not_found_at: minutesBefore(60) }
/** A signing whose BankID finished `minutes` before NOW (the bank may still be confirming it). */
const finishedSigning = (minutes: number) => ({ status: 'signed', signing_started_at: minutesBefore(minutes) })

describe('skattekontoPaymentDayFor', () => {
  it('is the banking day before the due date', () => {
    // Monday 14 December 2026 (the 12th is a Saturday): the Friday before.
    expect(skattekontoPaymentDayFor('2026-12-14', '2026-11-24')).toBe('2026-12-11')
  })

  it('is never before the earliest day the bank takes', () => {
    // Due tomorrow: the bank takes nothing earlier than tomorrow.
    expect(skattekontoPaymentDayFor('2026-11-26', '2026-11-25')).toBe('2026-11-26')
  })
})

describe('isSkattekontoDayInPayment', () => {
  it('is false for an order nobody signed yet', () => {
    expect(isSkattekontoDayInPayment({ status: 'draft', batch_id: null })).toBe(false)
    expect(isSkattekontoDayInPayment({ status: 'approved', batch_id: null })).toBe(false)
  })

  it('is true once the order is claimed for signing, signed or at the bank', () => {
    expect(isSkattekontoDayInPayment({ status: 'approved', batch_id: 'batch-1' })).toBe(true)
    for (const status of ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']) {
      expect(isSkattekontoDayInPayment({ status, batch_id: null })).toBe(true)
    }
  })
})

describe('readSkattekontoPaymentsTowards', () => {
  const order = (status: string, day: string, batch: string | null = 'batch-1') => ({
    id: `order-${status}-${day}`,
    status,
    amount: '100.00',
    batch_id: batch,
    requested_execution_date: day,
    signing: null,
  })

  it('reads from the banking day before the due date through the due date, earliest first', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [order('accepted', '2026-12-14'), order('draft', '2026-12-11', null), order('executed', '2026-12-11')] })

    const found = await readSkattekontoPaymentsTowards(supabase as unknown as SupabaseClient, 'company-1', '2026-12-14')

    expect(found.map((o) => o.id)).toEqual(['order-executed-2026-12-11', 'order-accepted-2026-12-14'])
    // The signing is read with the order, as Hem's cover rule reads it.
    expect(findCalls('payment_orders', 'select')).toEqual([
      [expect.stringContaining('signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at)')],
    ])
    expect(findCalls('payment_orders', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['purpose', 'skattekonto'],
    ])
    expect(findCalls('payment_orders', 'gte')).toEqual([['requested_execution_date', '2026-12-11']])
    expect(findCalls('payment_orders', 'lte')).toEqual([['requested_execution_date', '2026-12-14']])
    // Cancelled, failed and rejected orders pay nothing: never read.
    expect(findCalls('payment_orders', 'in')).toEqual([
      ['status', ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed']],
    ])
  })

  it('answers nothing for a draft or an approved order nobody claimed for signing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [order('draft', '2026-12-11', null), order('approved', '2026-12-11', null)] })

    expect(await readSkattekontoPaymentsTowards(supabase as unknown as SupabaseClient, 'company-1', '2026-12-14')).toEqual([])
  })

  it('keeps an order that reached the bank unsigned: it is shown, though it pays nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [order('submitted', '2026-12-11')] })

    const found = await readSkattekontoPaymentsTowards(supabase as unknown as SupabaseClient, 'company-1', '2026-12-14')

    expect(found.map((o) => o.status)).toEqual(['submitted'])
    expect(isSkattekontoPaymentSigned(found[0], NOW)).toBe(false)
  })

  it('takes one the bank calls unsigned for signed when another payment of its signing was: the tax is not paid again', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ ...order('submitted', '2026-12-11'), provider_payment_id: 'pay-1' }] })
    enqueue({ data: [] }) // it was in no other signing before
    enqueue({ data: [{ id: 'signed-with-it', batch_id: 'batch-1', status: 'accepted', signed_at: '2026-12-08T09:05:00Z' }] })

    const [found] = await readSkattekontoPaymentsTowards(supabase as unknown as SupabaseClient, 'company-1', '2026-12-14')

    expect(isSkattekontoPaymentSigned(found!, NOW)).toBe(true)
  })
})

describe('isSkattekontoPaymentSigned', () => {
  it('is true for an executed order and for one signed at the bank', () => {
    for (const status of ['awaiting_second_signer', 'accepted', 'executed']) {
      expect(isSkattekontoPaymentSigned({ ...FOUND, status, signing: null }, NOW)).toBe(true)
    }
  })

  it('counts a payment waiting for its BankID while that signing can still finish, or once it finished', () => {
    expect(isSkattekontoPaymentSigned({ ...FOUND, status: 'awaiting_signature', signing: openSigning(5) }, NOW)).toBe(true)
    // The BankID finalised and the bank is still confirming it, at any age.
    expect(isSkattekontoPaymentSigned({ ...FOUND, status: 'awaiting_signature', signing: finishedSigning(8 * 24 * 60) }, NOW)).toBe(true)
  })

  it('does not count a BankID nobody finished once it can no longer finish, nor one with no signing known', () => {
    // Abandoned, and the status sync could not read the bank to move it on.
    expect(
      isSkattekontoPaymentSigned({ ...FOUND, status: 'awaiting_signature', signing: openSigning(UNANSWERED_SIGNING_MINUTES) }, NOW),
    ).toBe(false)
    expect(isSkattekontoPaymentSigned({ ...FOUND, status: 'awaiting_signature', signing: [openSigning(2 * 24 * 60)] }, NOW)).toBe(false)
    expect(isSkattekontoPaymentSigned({ ...FOUND, status: 'awaiting_signature', signing: null }, NOW)).toBe(false)
  })

  it('is false for every other status, whatever its signing: unsigned at the bank (submitted) never executes', () => {
    const signedOrExecuted: readonly string[] = ['awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed']
    const others = PAYMENT_ORDER_STATUSES.filter((status) => !signedOrExecuted.includes(status))
    expect(others).toEqual(['draft', 'approved', 'submitted', 'rejected', 'cancelled', 'failed'])
    for (const status of others) {
      expect(isSkattekontoPaymentSigned({ ...FOUND, status, signing: null }, NOW)).toBe(false)
      expect(isSkattekontoPaymentSigned({ ...FOUND, status, signing: openSigning(1) }, NOW)).toBe(false)
    }
  })
})

describe('isSkattekontoPaymentSigned: a payment the bank does not find', () => {
  it('counts whatever was heard of its signing: it has probably left', () => {
    for (const status of ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']) {
      expect(isSkattekontoPaymentSigned({ ...LOST, status, signing: openSigning(2 * 24 * 60) }, NOW)).toBe(true)
      expect(isSkattekontoPaymentSigned({ ...LOST, status, signing: null }, NOW)).toBe(true)
    }
    expect(skattekontoPaymentPaysDeclaration({ ...LOST, status: 'submitted', amount: '24568.00', signing: null }, 24568, NOW)).toBe(true)
  })

  it('is read by its signing again once the bank has answered about it', () => {
    const answered = { ...LOST, provider_status_at: minutesBefore(5) }
    expect(isSkattekontoPaymentSigned({ ...answered, status: 'submitted', signing: null }, NOW)).toBe(false)
    expect(isSkattekontoPaymentSigned({ ...answered, status: 'awaiting_signature', signing: openSigning(2 * 24 * 60) }, NOW)).toBe(false)
  })
})

describe('skattekontoPaymentPaysDeclaration', () => {
  const signed = (amount: number | string) => ({ ...FOUND, status: 'accepted', amount, signing: null })

  it('is true for a signed payment of exactly the declared amount, to the öre', () => {
    expect(skattekontoPaymentPaysDeclaration(signed(24568), 12000 + 12568, NOW)).toBe(true)
    expect(skattekontoPaymentPaysDeclaration(signed('1234.56'), 1234.56, NOW)).toBe(true)
  })

  it('is true for every signed or executed status', () => {
    for (const status of ['awaiting_second_signer', 'accepted', 'executed']) {
      expect(skattekontoPaymentPaysDeclaration({ ...FOUND, status, amount: '24568.00', signing: null }, 24568, NOW)).toBe(true)
    }
    expect(skattekontoPaymentPaysDeclaration({ ...FOUND, status: 'awaiting_signature', amount: '24568.00', signing: openSigning(5) }, 24568, NOW)).toBe(
      true,
    )
  })

  it('is false for the exact amount unsigned: at the bank, claimed for signing, or a BankID left unfinished', () => {
    expect(skattekontoPaymentPaysDeclaration({ ...FOUND, status: 'submitted', amount: '24568.00', signing: null }, 24568, NOW)).toBe(false)
    expect(skattekontoPaymentPaysDeclaration({ ...FOUND, status: 'approved', amount: '24568.00', signing: null }, 24568, NOW)).toBe(false)
    expect(
      skattekontoPaymentPaysDeclaration(
        { ...FOUND, status: 'awaiting_signature', amount: '24568.00', signing: openSigning(UNANSWERED_SIGNING_MINUTES + 30) },
        24568,
        NOW,
      ),
    ).toBe(false)
  })

  it('is false for a larger payment: it may be another declaration due the same day', () => {
    expect(skattekontoPaymentPaysDeclaration(signed(60000), 24568, NOW)).toBe(false)
  })

  it('is false for a smaller payment and for a declaration asking for nothing', () => {
    expect(skattekontoPaymentPaysDeclaration(signed(24567.99), 24568, NOW)).toBe(false)
    expect(skattekontoPaymentPaysDeclaration(signed(0), 0, NOW)).toBe(false)
  })
})

describe('skattekontoOrdersDuplicates', () => {
  // An order left approved by a first attempt whose BankID never started,
  // about to be signed from Betalningar while a second payment of the same
  // amount waits signed at the bank.
  const leftover = { id: 'leftover', amount: '30568.00', created_at: '2026-11-23T08:44:29Z' }
  const row = (id: string, status: string, day: string, extra: Record<string, unknown> = {}) => ({
    id,
    status,
    amount: '30568.00',
    requested_execution_date: day,
    executed_at: null,
    created_at: '2026-11-20T09:00:00+00:00',
    signing: null,
    ...extra,
  })

  it('names the other payments of its amount, those the bank pays first, itself left out', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        row('leftover', 'approved', '2026-12-14'),
        // Another leftover for another day: signed in the same BankID, it is the double payment itself.
        row('other-leftover', 'approved', '2026-12-10'),
        row('unsigned', 'draft', '2026-12-09'),
        row('paid', 'executed', '2026-11-11', { executed_at: '2026-11-11T09:00:00Z' }),
        row('signed', 'accepted', '2026-12-11'),
        row('other-amount', 'accepted', '2026-12-11', { amount: '30567.00' }),
      ],
    })

    const named = (await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [leftover])).get('leftover')

    expect(named).toEqual([
      { code: 'possible_duplicate', payment_order_id: 'signed', status: 'accepted', requested_execution_date: '2026-12-11', executed_at: null, pays_declaration: true },
      { code: 'possible_duplicate', payment_order_id: 'paid', status: 'executed', requested_execution_date: '2026-11-11', executed_at: '2026-11-11T09:00:00Z', pays_declaration: true },
      { code: 'possible_duplicate', payment_order_id: 'other-leftover', status: 'approved', requested_execution_date: '2026-12-10', executed_at: null, pays_declaration: false },
      { code: 'possible_duplicate', payment_order_id: 'unsigned', status: 'draft', requested_execution_date: '2026-12-09', executed_at: null, pays_declaration: false },
    ])
    // The read a new payment gets: the company's skattekonto payments, open or executed, made since the first day of the month before.
    expect(findCalls('payment_orders', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['purpose', 'skattekonto'],
    ])
    expect(findCalls('payment_orders', 'in')).toEqual([
      ['status', ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed']],
    ])
    // From midnight in Stockholm on 1 October (summer time).
    expect(findCalls('payment_orders', 'gte')).toEqual([['created_at', '2026-09-30T22:00:00.000Z']])
  })

  it('names one the bank does not find as such, among those the bank pays', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        row('unsigned', 'submitted', '2026-12-11'),
        // Its BankID never finished as far as anyone heard, and the bank has lost it.
        row('lost', 'awaiting_signature', '2026-12-10', { ...LOST, requested_execution_date: '2026-12-10' }),
      ],
    })

    const named = (await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [leftover])).get('leftover')

    expect(named).toEqual([
      { code: 'possible_duplicate', payment_order_id: 'lost', status: 'awaiting_signature', requested_execution_date: '2026-12-10', executed_at: null, pays_declaration: true, not_found_at_bank: true },
      { code: 'possible_duplicate', payment_order_id: 'unsigned', status: 'submitted', requested_execution_date: '2026-12-11', executed_at: null, pays_declaration: false },
    ])
  })

  it('names one that may be signed as such, though the bank says that it is not', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const unsigned = row('unsigned', 'submitted', '2026-12-11', { batch_id: 'batch-1', provider_payment_id: 'pay-1' })
    enqueue({ data: [unsigned] })
    // Signed together with one the bank has paid (maybe-signed.ts).
    enqueue({ data: [] })
    enqueue({ data: [unsigned, { id: 'paid', batch_id: 'batch-1', status: 'executed' }] })

    const named = (await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [leftover])).get('leftover')

    expect(named).toEqual([
      { code: 'possible_duplicate', payment_order_id: 'unsigned', status: 'submitted', requested_execution_date: '2026-12-11', executed_at: null, pays_declaration: true, maybe_signed: true },
    ])
  })

  it('counts the month by the Swedish calendar day the order was made, across a year, from midnight in Stockholm', async () => {
    for (const [createdAt, since] of [
      // 00:30 on 1 December in Stockholm: from 1 November, winter time.
      ['2026-11-30T23:30:00Z', '2026-10-31T23:00:00.000Z'],
      ['2027-01-05T10:00:00Z', '2026-11-30T23:00:00.000Z'],
    ] as const) {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: [] })

      const named = await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [{ ...leftover, created_at: createdAt }])
      expect(named.get('leftover')).toEqual([])
      expect(findCalls('payment_orders', 'gte')).toEqual([['created_at', since]])
    }
  })

  it('reads once for several orders, from the earliest day, and names for each only its amount made from its own day', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        row('leftover', 'approved', '2026-12-14'),
        row('october-paid', 'executed', '2026-10-12', { executed_at: '2026-10-12T09:00:00Z', created_at: '2026-10-05T09:00:00+00:00' }),
        row('other-sum', 'accepted', '2027-01-12', { amount: '12000.00', created_at: '2026-12-20T09:00:00+00:00' }),
        row('august-paid', 'executed', '2026-08-12', { amount: '12000.00', executed_at: '2026-08-12T09:00:00Z', created_at: '2026-08-05T09:00:00+00:00' }),
      ],
    })
    const january = { id: 'january', amount: 12000, created_at: '2027-01-02T10:00:00Z' }

    const named = await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [leftover, january])

    // One read, from the earlier order's month before (October).
    expect(findCalls('payment_orders', 'select')).toHaveLength(1)
    expect(findCalls('payment_orders', 'gte')).toEqual([['created_at', '2026-09-30T22:00:00.000Z']])
    // The November order names October's payment of its sum; January's names December's of its own, not August's.
    expect(named.get('leftover')?.map((w) => w.payment_order_id)).toEqual(['october-paid'])
    expect(named.get('january')?.map((w) => w.payment_order_id)).toEqual(['other-sum'])
  })

  it('names a payment made in the first hour of the month in Stockholm, still the month before in UTC', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // 00:30 on 1 November in Stockholm; the order is December's, so payments from 1 November count.
    enqueue({ data: [row('first-hour', 'accepted', '2026-12-11', { created_at: '2026-10-31T23:30:00+00:00' })] })

    const named = await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [{ ...leftover, created_at: '2026-12-03T10:00:00Z' }])

    expect(named.get('leftover')?.map((w) => w.payment_order_id)).toEqual(['first-hour'])
  })

  it('reads nothing without an order', async () => {
    const { supabase, findCalls } = createQueuedMockSupabase()
    expect((await skattekontoOrdersDuplicates(supabase as unknown as SupabaseClient, 'company-1', [])).size).toBe(0)
    expect(findCalls('payment_orders', 'select')).toEqual([])
  })
})
