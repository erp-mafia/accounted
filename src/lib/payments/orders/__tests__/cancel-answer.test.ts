import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { earliestExecutionDateIso, nextBankDayIso } from '@/lib/payments/bank-days'
import {
  PaymentProviderError,
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentCancelResult,
  type ProviderPaymentState,
} from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import type { PaymentOrderRow } from '../types'
import { batch, COMPANY, fakeProvider, USER, waitingOrder } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: vi.fn().mockResolvedValue('198001019879'),
  storedBatchSigner: vi.fn().mockResolvedValue({ psuId: '198001019879', ipAddress: null }),
}))

import { cancelPaymentOrder, isReleasableUnsigned, RELEASE_UNSIGNED_AFTER_MINUTES, type CancelSigning } from '../lifecycle'

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  resetPaymentInitiationProviders()
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '556677-8899' } },
    bankid_identities: { data: null },
    company_payment_signers: { data: null },
    payment_order_events: { data: null },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never }
})

async function cancelAnswered(
  order: PaymentOrderRow,
  answer: PaymentCancelResult,
  signing?: string | Partial<CancelSigning>,
  options: { releaseUnsigned?: boolean; checkedOnlineBank?: boolean; state?: ProviderPaymentState | Error; signedTogether?: PaymentOrderRow[] } = {},
) {
  const { state, signedTogether = [], ...cancelOptions } = options
  const getPaymentState = state instanceof Error ? vi.fn().mockRejectedValue(state) : state ? vi.fn().mockResolvedValue(state) : undefined
  provider = fakeProvider({ cancelPayment: vi.fn().mockResolvedValue(answer), ...(getPaymentState ? { getPaymentState } : {}) })
  registerPaymentInitiationProvider(provider)
  // A write answers the one row it changed, a read every payment of the signing.
  db.setTable('payment_orders', (chain) => ({ data: chain.some((c) => c.method === 'update') ? [order] : [order, ...signedTogether] }))
  if (signing) db.setTable('payment_order_batches', { data: typeof signing === 'string' ? { status: signing } : signing })
  return cancelPaymentOrder(ctx, { orderId: order.id, ...cancelOptions })
}

let provider: ReturnType<typeof fakeProvider>

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

describe('a cancel the bank refuses as too late', () => {
  it('says the payment is unsigned, not executed, when the bank refused it during an open signing (crm#1282)', async () => {
    // The bank answered 405 to a cancel of a payment it reported RCVD while its
    // BankID (the bank's own page) was open: nothing had been paid.
    const order = waitingOrder('o1', 1, { status: 'awaiting_signature' })
    const outcome = await cancelAnswered(order, { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }, 'awaiting_signature')

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { payment_order_id: 'o1', provider_status: 'RCVD' } })
    expect(db.findCall('payment_order_batches', 'eq')).toBeDefined()
    // The order stays where it is: nothing is cancelled on a refusal.
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('says the same for a payment whose signing was abandoned and that waits unsigned', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: false } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('keeps too late for a payment whose BankID finished while the bank still answers RCVD', async () => {
    const order = waitingOrder('o1', 1, { status: 'awaiting_signature' })
    const outcome = await cancelAnswered(order, { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }, batch({ status: 'signed' }).status)

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_TOO_LATE' })
  })

  it('keeps too late when the signing of an order awaiting signature cannot be read', async () => {
    const order = waitingOrder('o1', 1, { status: 'awaiting_signature' })
    const outcome = await cancelAnswered(order, { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_TOO_LATE' })
  })

  it.each([
    ['an accepted payment the bank executed', 'accepted', { outcome: 'too_late', providerStatus: 'ACSC', unsigned: false }],
    ['a signed payment the bank still reports received', 'accepted', { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }],
    ['an unsigned payment whose status the bank did not give', 'submitted', { outcome: 'too_late', providerStatus: null }],
  ] as const)('keeps too late for %s', async (_name, status, answer) => {
    const order = waitingOrder('o1', 1, { status })
    const outcome = await cancelAnswered(order, answer)

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_TOO_LATE' })
  })

  it('does not read the payment again: the unsigned release has its own path', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    await cancelAnswered(order, { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true })

    expect(provider.getPaymentState).not.toHaveBeenCalled()
  })
})

// crm#1699: SEB did not confirm the cancel of an unsigned payment, answered
// "not cancelled" to three retries, and had cancelled it a minute later,
// which only the 15-minute status sync picked up. Meanwhile the person was
// sent to an online bank that does not show unsigned payments.
describe('a cancel the bank does not confirm', () => {
  const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
  const NOT_CONFIRMED: PaymentCancelResult = { outcome: 'not_cancelled', providerStatus: null }
  const NEEDS_SIGNING: PaymentCancelResult = { outcome: 'needs_authorisation', providerStatus: 'ACTC' }

  it.each([
    ['not cancelled', NOT_CONFIRMED],
    ['wants the cancel signed', NEEDS_SIGNING],
  ])('the bank %s but its status read shows the payment cancelled: the order follows the bank at once', async (_name, answer) => {
    const order = waitingOrder('o1', 1, { status: 'awaiting_signature' })
    const outcome = await cancelAnswered(order, answer, 'awaiting_signature', {
      state: { providerStatus: 'CANC', status: 'cancelled', messages: [] },
    })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled' } })
    expect(provider.getPaymentState).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', provider_status: 'CANC' })
    // Compare-and-set on the status the order had, and who asked is on the event.
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'awaiting_signature'])
    const events = db.findCalls('payment_order_events', 'insert').flatMap((args) => args[0] as Array<Record<string, unknown>>)
    expect(events).toContainEqual(
      expect.objectContaining({ event_type: 'status_changed', from_status: 'awaiting_signature', to_status: 'cancelled', provider_status: 'CANC', actor_user_id: USER }),
    )
  })

  it('a payment the bank rejected closes as rejected, not as cancelled', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, NOT_CONFIRMED, undefined, {
      state: { providerStatus: 'RJCT', status: 'rejected', messages: [] },
    })

    expect(outcome).toEqual({ ok: true, data: { cancelled: false, status: 'rejected' } })
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'rejected', provider_status: 'RJCT' })
  })

  it.each([
    ['submitted (its signing abandoned)', waitingOrder('o1', 1, { status: 'submitted' }), undefined, NOT_CONFIRMED],
    ['awaiting a signature nobody finished', waitingOrder('o1', 1, { status: 'awaiting_signature' }), 'awaiting_signature', NOT_CONFIRMED],
  ] as const)('the bank still reports it unsigned, the order %s: says it is not paid without a signature, and changes nothing', async (_name, order, signing, answer) => {
    const outcome = await cancelAnswered(order, answer, signing, { state: RCVD })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_PENDING_UNSIGNED', details: { payment_order_id: 'o1', provider_status: 'RCVD' } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it.each([
    ['its BankID finished while the bank still answers RCVD', waitingOrder('o1', 1, { status: 'awaiting_signature' }), 'signed'],
    ['it carries a signature', waitingOrder('o1', 1, { status: 'submitted', signed_at: '2026-09-30T08:05:00Z' }), undefined],
    ['its signing cannot be read', waitingOrder('o1', 1, { status: 'awaiting_signature' }), undefined],
  ] as const)('never calls a payment unsigned when %s', async (_name, order, signing) => {
    const outcome = await cancelAnswered(order, NOT_CONFIRMED, signing, { state: RCVD })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_CONFIRMED' })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it.each([
    ['accepted (signed)', { providerStatus: 'ACSP', status: 'accepted', messages: [] } as ProviderPaymentState],
    ['executed', { providerStatus: 'ACSC', status: 'executed', messages: [] } as ProviderPaymentState],
    ['unreadable', new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)],
  ])('keeps the refusal as it was when the status read shows the payment %s', async (_name, state) => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })

    expect(await cancelAnswered(order, NOT_CONFIRMED, undefined, { state })).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_CONFIRMED' })
    expect(await cancelAnswered(order, NEEDS_SIGNING, undefined, { state })).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NEEDS_SIGNING' })
    // Only a payment the bank closed unpaid moves here; the rest is the status sync's.
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })
})

// Danske Bank takes neither a cancel nor a new signing of a started payment
// through its API: an unsigned payment it holds stays RCVD for good, and the
// order with it, until a person releases it here (crm#1282).
describe('an unsigned payment the bank will not cancel (crm#1282)', () => {
  const RCVD: PaymentCancelResult = { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }
  const abandoned = (minutes: number): Partial<CancelSigning> => ({ status: 'failed', signing_started_at: minutesAgo(minutes), signed_at: null })

  it('says the order may be released once its signing is long over, and changes nothing yet', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, RCVD, abandoned(60 * 24 * 10))

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { payment_order_id: 'o1', releasable: true } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('releases it on request: cancelled here with the bank\'s word, its payment id kept, and says why', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, RCVD, abandoned(60 * 24 * 10), { releaseUnsigned: true })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled', released_unsigned: true } })
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', cancelled_by: USER, provider_status: 'RCVD' })
    // Only while the order is still that payment, and never clearing its id.
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'submitted'])
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['provider_payment_id', 'pay-1'])
    expect(db.findCall('payment_orders', 'update')?.[0]).not.toHaveProperty('provider_payment_id')
    const events = db.findCalls('payment_order_events', 'insert').flatMap((args) => args[0] as Array<Record<string, unknown>>)
    expect(events).toContainEqual(
      expect.objectContaining({
        event_type: 'cancelled',
        from_status: 'submitted',
        to_status: 'cancelled',
        actor_user_id: USER,
        detail: { provider_payment_id: 'pay-1', reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE', released_unsigned: true },
      }),
    )
  })

  // One BankID signs every payment of a signing, so what became of the others tells what may have become of this one.
  describe('signed together with one that was signed, or that the bank does not find', () => {
    const today = todayIsoStockholm()
    const tenDays = 60 * 24 * 10
    const unsigned = (paymentDay: string) => waitingOrder('o1', 1, { status: 'submitted', requested_execution_date: paymentDay })
    const lost: Partial<PaymentOrderRow> = { status: 'submitted', provider_status_at: null, provider_not_found_at: minutesAgo(tenDays) }

    it.each([
      ['is not found by the bank', lost],
      ['was accepted by the bank', { status: 'accepted', signed_at: minutesAgo(tenDays) }],
      ['was paid by the bank', { status: 'executed', signed_at: minutesAgo(tenDays) }],
    ] as Array<[string, Partial<PaymentOrderRow>]>)('is kept until the bank day after its payment day when the other %s, and the refusal names that day', async (_name, other) => {
      const paymentDay = nextBankDayIso(today)
      const outcome = await cancelAnswered(unsigned(paymentDay), RCVD, abandoned(tenDays), { signedTogether: [waitingOrder('o2', 2, other)], releaseUnsigned: true })

      const from = earliestExecutionDateIso(paymentDay)
      expect(outcome).toMatchObject({
        ok: false,
        code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
        details: { releasable: false, may_be_signed: true, releasable_from: from },
        messageSv: expect.stringContaining(from),
        messageEn: expect.stringContaining(from),
      })
      expect(db.findCall('payment_orders', 'update')).toBeUndefined()
    })

    it('may be let go from that day by a person who has looked in the online bank, and it is on the order that they did', async () => {
      const together = { signedTogether: [waitingOrder('o2', 2, lost)] }
      const order = unsigned(addDaysIso(today, -10))
      for (const release of [{}, { releaseUnsigned: true }]) {
        expect(await cancelAnswered(order, RCVD, abandoned(tenDays * 2), { ...together, ...release })).toMatchObject({
          code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
          details: { releasable: true, may_be_signed: true },
          // Never that an unsigned payment is not paid, on any day.
          messageSv: expect.stringContaining('då är den här det också'),
          messageEn: expect.stringContaining('then so was this one'),
        })
      }
      expect(db.findCall('payment_orders', 'update')).toBeUndefined()
      expect(await cancelAnswered(order, RCVD, abandoned(tenDays * 2), { ...together, releaseUnsigned: true, checkedOnlineBank: true })).toMatchObject({ ok: true, data: { released_unsigned: true } })

      const events = db.findCalls('payment_order_events', 'insert').flatMap((args) => args[0] as Array<Record<string, unknown>>)
      expect(events).toContainEqual(
        expect.objectContaining({ event_type: 'cancelled', actor_user_id: USER, detail: expect.objectContaining({ released_unsigned: true, may_be_signed: true, checked_online_bank: true }) }),
      )
    })

    it('is kept and let go by the same days while the bank has yet to confirm its cancel, never only waited for', async () => {
      const notConfirmed = (paymentDay: string, release: { releaseUnsigned?: boolean; checkedOnlineBank?: boolean } = {}) =>
        cancelAnswered(unsigned(paymentDay), { outcome: 'not_cancelled', providerStatus: null }, abandoned(tenDays * 2), {
          signedTogether: [waitingOrder('o2', 2, lost)],
          state: { providerStatus: 'RCVD', status: 'submitted', messages: [] },
          ...release,
        })
      const paymentDay = nextBankDayIso(today)
      const from = earliestExecutionDateIso(paymentDay)
      expect(await notConfirmed(paymentDay)).toMatchObject({
        code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
        details: { releasable: false, may_be_signed: true, releasable_from: from },
        messageSv: expect.stringContaining(`den ${from} eller senare`),
        messageEn: expect.stringContaining(`on ${from} or later`),
      })
      const past = addDaysIso(today, -10)
      expect(await notConfirmed(past, { releaseUnsigned: true })).toMatchObject({ ok: false, details: { releasable: true } })
      expect(await notConfirmed(past, { releaseUnsigned: true, checkedOnlineBank: true })).toMatchObject({ ok: true, data: { released_unsigned: true } })
    })

    it('has no day to be let go while another waits for its second signature, which would sign this one too', async () => {
      const waits = waitingOrder('o2', 2, { status: 'awaiting_second_signer', signed_at: minutesAgo(tenDays) })
      const outcome = await cancelAnswered(unsigned(addDaysIso(today, -10)), RCVD, abandoned(tenDays), { signedTogether: [waits], releaseUnsigned: true, checkedOnlineBank: true })

      expect(outcome).toMatchObject({
        ok: false,
        code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
        details: { releasable: false, may_be_signed: true, releasable_from: null },
        messageSv: expect.stringContaining('Avbryt eller hantera den andra först, och avbryt sedan den här igen.'),
        messageEn: expect.stringContaining('Cancel or settle the other one first, then cancel this one again.'),
      })
      expect(db.findCall('payment_orders', 'update')).toBeUndefined()
    })

    it('also when they were signed together in a signing it has left since', async () => {
      db.setTable('payment_order_events', { data: [{ payment_order_id: 'o1', detail: { from_batch_id: 'batch-0' } }] })
      expect(await cancelAnswered(unsigned(nextBankDayIso(today)), RCVD, abandoned(tenDays), { signedTogether: [waitingOrder('o2', 2, { ...lost, batch_id: 'batch-0' })] })).toMatchObject({
        details: { may_be_signed: true },
      })
      expect(db.findCalls('payment_orders', 'in')).toContainEqual(['batch_id', ['batch-1', 'batch-0']])
    })

    it.each([
      ['was signed', { status: 'accepted', signed_at: minutesAgo(0) }],
      ['stopped waiting for its second signature', { status: 'cancelled', provider_status: 'CANC', signed_at: minutesAgo(tenDays), second_signature_wait_ended_at: minutesAgo(0) }],
    ] as Array<[string, Partial<PaymentOrderRow>]>)('waits from when the other %s, when that came after the payment day', async (_name, other) => {
      const outcome = await cancelAnswered(unsigned(addDaysIso(today, -10)), RCVD, abandoned(tenDays * 2), { signedTogether: [waitingOrder('o2', 2, other)] })
      expect(outcome).toMatchObject({ details: { releasable: false, releasable_from: earliestExecutionDateIso(earliestExecutionDateIso(today)) } })
    })

    it('is let go as before once a person has said that the other is not at the bank', async () => {
      const gone = waitingOrder('o2', 2, { ...lost, status: 'cancelled' })
      const outcome = await cancelAnswered(unsigned(nextBankDayIso(today)), RCVD, abandoned(tenDays), { signedTogether: [gone] })
      expect(outcome).toMatchObject({ code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: true } })
      expect(outcome).not.toHaveProperty('details.releasable_from')
    })
  })

  describe('that the bank does not find', () => {
    const lost = (overrides: Partial<PaymentOrderRow> = {}) =>
      waitingOrder('o1', 1, { status: 'submitted', requested_execution_date: addDaysIso(todayIsoStockholm(), -10), provider_status_at: minutesAgo(60 * 24 * 12), provider_not_found_at: minutesAgo(60 * 24 * 11), ...overrides })
    const onTheirWord = { releaseUnsigned: true, checkedOnlineBank: true }

    it.each([
      ['refuses its cancel and calls it unsigned', RCVD, undefined],
      ['does not confirm its cancel and has only received it', { outcome: 'not_cancelled', providerStatus: null }, { providerStatus: 'RCVD', status: 'submitted', messages: [] }],
    ] as Array<[string, PaymentCancelResult, ProviderPaymentState | undefined]>)('is never let go by a cancel, on any day or word, when the bank %s: Hantera asks and records what the person saw', async (_name, answer, state) => {
      const outcome = await cancelAnswered(lost(), answer, abandoned(60 * 24 * 12), { ...onTheirWord, state })
      expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_FOUND_AT_BANK' })
      expect(db.findCall('payment_orders', 'update')).toBeUndefined()
    })

    it('is cancelled when the bank confirms that: found there after all, and stopped', async () => {
      expect(await cancelAnswered(lost(), { outcome: 'cancelled', providerStatus: 'CANC' }, abandoned(60 * 24 * 12))).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled' } })
    })

    it('is not let go either when another door hears that while the bank answers the cancel: the release writes over no "not found"', async () => {
      const order = lost({ provider_not_found_at: null })
      expect(await cancelAnswered(order, RCVD, abandoned(60 * 24 * 12), onTheirWord)).toMatchObject({ ok: true })
      expect(db.findCalls('payment_orders', 'is')).toContainEqual(['provider_not_found_at', null])
    })
  })

  it('says the order changed when a new signing got there first', async () => {
    registerPaymentInitiationProvider(fakeProvider({ cancelPayment: vi.fn().mockResolvedValue(RCVD) }))
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    db.setTable('payment_orders', (chain) => ({ data: chain.some((c) => c.method === 'update') ? [] : [order] }))
    db.setTable('payment_order_batches', { data: abandoned(120) })

    expect(await cancelPaymentOrder(ctx, { orderId: 'o1', releaseUnsigned: true })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
  })

  it('asks the bank again first and cancels as usual when it confirms this time', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, { outcome: 'cancelled', providerStatus: 'CANC' }, abandoned(120), { releaseUnsigned: true })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled' } })
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', provider_status: 'CANC' })
  })

  it.each([null, ''])('writes a cancel the bank confirmed without a code (%j) as cancelled at the bank: the database ends a signed payment on that alone', async (providerStatus) => {
    const order = waitingOrder('o1', 1, { status: 'accepted' })
    const outcome = await cancelAnswered(order, { outcome: 'cancelled', providerStatus })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled' } })
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', provider_status: 'CANC' })
  })

  it.each([
    ['a signing started minutes ago', waitingOrder('o1', 1, { status: 'submitted' }), RCVD, abandoned(5)],
    ['a signing still open', waitingOrder('o1', 1, { status: 'awaiting_signature' }), RCVD, { status: 'awaiting_signature', signing_started_at: minutesAgo(120), signed_at: null }],
    ['a signed payment the bank still reports received', waitingOrder('o1', 1, { status: 'awaiting_signature' }), RCVD, { status: 'signed', signing_started_at: minutesAgo(120), signed_at: minutesAgo(119) }],
    ['an accepted payment', waitingOrder('o1', 1, { status: 'accepted' }), RCVD, abandoned(120)],
    ['a payment the bank no longer reports unsigned', waitingOrder('o1', 1, { status: 'submitted' }), { outcome: 'too_late', providerStatus: 'ACSC', unsigned: false }, abandoned(120)],
    ['a signing that cannot be read', waitingOrder('o1', 1, { status: 'submitted' }), RCVD, undefined],
  ] as const)('never releases %s', async (_name, order, answer, signing) => {
    const outcome = await cancelAnswered(order, answer, signing as Partial<CancelSigning> | string | undefined, { releaseUnsigned: true })

    expect(outcome.ok).toBe(false)
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })
})

// crm#1757: the bank refused the cancel of a payment nobody signed with an
// error instead of an answer (Connect's CONNECTOR_PAYMENTS_REFUSED). The order
// went straight to "the bank did not accept the payment", the release of
// crm#1282 was never offered, and the payment, RCVD at the bank, stayed for good.
describe('a cancel the bank refuses with an error', () => {
  const REFUSED = new PaymentProviderError('refused', 'PAYMENT_REFUSED', false, 400)
  const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
  const abandoned = (minutes: number): Partial<CancelSigning> => ({ status: 'created', signing_started_at: minutesAgo(minutes), signed_at: null })

  async function cancelRefused(
    order: PaymentOrderRow,
    error: unknown,
    signing?: string | Partial<CancelSigning>,
    options: { releaseUnsigned?: boolean; state?: ProviderPaymentState | Error } = {},
  ) {
    const { state = RCVD, ...cancelOptions } = options
    provider = fakeProvider({
      cancelPayment: vi.fn().mockRejectedValue(error),
      getPaymentState: state instanceof Error ? vi.fn().mockRejectedValue(state) : vi.fn().mockResolvedValue(state),
    })
    registerPaymentInitiationProvider(provider)
    db.setTable('payment_orders', { data: [order] })
    if (signing) db.setTable('payment_order_batches', { data: typeof signing === 'string' ? { status: signing } : signing })
    return cancelPaymentOrder(ctx, { orderId: order.id, ...cancelOptions })
  }

  const events = () => db.findCalls('payment_order_events', 'insert').flatMap((args) => args[0] as Array<Record<string, unknown>>)

  it('reads the payment, and one the bank holds unsigned long after its signing is the unsigned refusal, releasable', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelRefused(order, REFUSED, abandoned(60 * 24 * 2))

    expect(outcome).toMatchObject({
      ok: false,
      code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
      details: { payment_order_id: 'o1', provider_status: 'RCVD', releasable: true, provider_code: 'PAYMENT_REFUSED' },
    })
    expect(provider.getPaymentState).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    // Nothing changes on the refusal itself; the attempt is on the order's history.
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
    expect(events()).toContainEqual(
      expect.objectContaining({
        event_type: 'error',
        from_status: 'submitted',
        actor_user_id: USER,
        detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'refused', provider_code: 'PAYMENT_REFUSED', provider_payment_id: 'pay-1' },
      }),
    )
  })

  it('releases it on request: the bank asked again, cancelled here with its status, the payment id kept, the refusal on the event', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelRefused(order, REFUSED, abandoned(60 * 24 * 2), { releaseUnsigned: true })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled', released_unsigned: true } })
    expect(provider.cancelPayment).toHaveBeenCalledTimes(1)
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', cancelled_by: USER, provider_status: 'RCVD' })
    expect(db.findCall('payment_orders', 'update')?.[0]).not.toHaveProperty('provider_payment_id')
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'submitted'])
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['provider_payment_id', 'pay-1'])
    expect(events()).toContainEqual(
      expect.objectContaining({
        event_type: 'cancelled',
        from_status: 'submitted',
        to_status: 'cancelled',
        detail: { provider_payment_id: 'pay-1', reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE', released_unsigned: true, provider_code: 'PAYMENT_REFUSED' },
      }),
    )
  })

  it('says try again, not releasable, while its last BankID started minutes ago', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelRefused(order, REFUSED, abandoned(5), { releaseUnsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: false } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('says the same for an order whose BankID is still open, and never releases it', async () => {
    const order = waitingOrder('o1', 1, { status: 'awaiting_signature' })
    const outcome = await cancelRefused(
      order,
      REFUSED,
      { status: 'awaiting_signature', signing_started_at: minutesAgo(120), signed_at: null },
      { releaseUnsigned: true },
    )

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: false } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it.each([
    ['the bank reports it signed', waitingOrder('o1', 1, { status: 'submitted' }), abandoned(120), { providerStatus: 'ACSP', status: 'accepted', messages: [] } as ProviderPaymentState],
    ['the bank reports it executed', waitingOrder('o1', 1, { status: 'accepted' }), undefined, { providerStatus: 'ACSC', status: 'executed', messages: [] } as ProviderPaymentState],
    ['its BankID finished here while the bank still answers RCVD', waitingOrder('o1', 1, { status: 'awaiting_signature' }), { status: 'signed', signing_started_at: minutesAgo(120), signed_at: minutesAgo(119) }, RCVD],
    ['it carries a signature', waitingOrder('o1', 1, { status: 'submitted', signed_at: minutesAgo(119) }), abandoned(120), RCVD],
    ['its signing cannot be read', waitingOrder('o1', 1, { status: 'awaiting_signature' }), undefined, RCVD],
    ['its status cannot be read', waitingOrder('o1', 1, { status: 'submitted' }), abandoned(120), new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)],
  ] as const)('keeps the order and points to the online bank when %s', async (_name, order, signing, state) => {
    const outcome = await cancelRefused(order, REFUSED, signing as Partial<CancelSigning> | undefined, { releaseUnsigned: true, state })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_CONFIRMED', details: { payment_order_id: 'o1', provider_code: 'PAYMENT_REFUSED' } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('closes the order on the bank\'s word when the read shows the payment closed unpaid', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelRefused(order, REFUSED, undefined, { state: { providerStatus: 'CANC', status: 'cancelled', messages: [] } })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled' } })
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', provider_status: 'CANC' })
  })

  it.each([
    ['a refusal', REFUSED],
    ['missing rights', new PaymentProviderError('psu', 'PSU_RIGHTS_MISSING', false, 403)],
    ['an unexpected error', new Error('unexpected')],
  ])('never answers that the bank did not accept the payment on %s', async (_name, error) => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelRefused(order, error, abandoned(120))

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: true } })
  })

  it.each([
    ['cannot be reached', new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)],
    ['may have had the cancel', new PaymentProviderError('timeout', 'CONNECTOR_PAYMENTS_OUTCOME_UNKNOWN', false, 504, true)],
  ])('says the bank is not answering, and reads nothing, when it %s', async (_name, error) => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelRefused(order, error, abandoned(120), { releaseUnsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    expect(provider.getPaymentState).not.toHaveBeenCalled()
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })
})

describe('a cancel of a payment the bank says it does not find', () => {
  const NOT_FOUND = new PaymentProviderError('unknown payment', 'PAYMENT_NOT_FOUND', false, 404)
  const ask = (order: PaymentOrderRow, signing: string | null, state: ProviderPaymentState | Error, releaseUnsigned = false) => {
    const getPaymentState = state instanceof Error ? vi.fn().mockRejectedValue(state) : vi.fn().mockResolvedValue(state)
    registerPaymentInitiationProvider(fakeProvider({ cancelPayment: vi.fn().mockRejectedValue(NOT_FOUND), getPaymentState }))
    db.setTable('payment_orders', { data: [order] })
    if (signing) db.setTable('payment_order_batches', { data: { status: signing, signing_started_at: minutesAgo(240), signed_at: signing === 'signed' ? minutesAgo(239) : null } })
    return cancelPaymentOrder(ctx, { orderId: order.id, releaseUnsigned })
  }

  // The bank has answered "not found", to the cancel and to the read, about payments of a
  // signing whose BankID had finished, and RCVD about another payment of the same signing.
  it.each([
    ['whose BankID finished', waitingOrder('o1', 1, { status: 'awaiting_signature' }), 'signed', false],
    ['whose BankID finished, asked to release it', waitingOrder('o1', 1, { status: 'awaiting_signature' }), 'signed', true],
    ['nobody signed here, asked to release it', waitingOrder('o1', 1, { status: 'submitted' }), 'created', true],
    ['that waits for a second signatory', waitingOrder('o1', 1, { status: 'awaiting_second_signer', signed_at: minutesAgo(239) }), 'signed', false],
    ['the bank accepted', waitingOrder('o1', 1, { status: 'accepted', signed_at: minutesAgo(239) }), 'signed', false],
  ])('keeps the order of one %s: not found is no proof that it is not paid', async (_name, order, signing, releaseUnsigned) => {
    const outcome = await ask(order, signing, NOT_FOUND, releaseUnsigned)

    expect(outcome).toEqual({
      ok: false,
      code: 'PAYMENT_CANCEL_NOT_FOUND_AT_BANK',
      details: { payment_order_id: 'o1', provider_status: null, provider_code: 'PAYMENT_NOT_FOUND' },
    })
    // Marked as one the bank does not find, and nothing else of it is touched: never its status.
    expect(db.findCalls('payment_orders', 'update')).toEqual([[{ provider_not_found_at: expect.any(String) }]])
  })

  it('says the same when the read after it fails for another reason', async () => {
    const outcome = await ask(waitingOrder('o1', 1, { status: 'accepted', signed_at: minutesAgo(239) }), 'signed', new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503))

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_FOUND_AT_BANK' })
    expect(db.findCalls('payment_orders', 'update')).toEqual([[{ provider_not_found_at: expect.any(String) }]])
  })

  it('answers as before when the read does find the payment, signed', async () => {
    const order = waitingOrder('o1', 1, { status: 'accepted', signed_at: minutesAgo(239) })
    const outcome = await ask(order, 'signed', { providerStatus: 'ACSP', status: 'accepted', messages: [] })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_CONFIRMED', details: { provider_status: 'ACSP' } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })
})

// A bank that wants the cancel of a payment nobody signed signed first
// answers needs_authorisation (Swedbank: ACTC with a link to authorise the
// cancel). That signing is not offered here, the online bank does not show the
// unsigned payment, and the bank cancels nothing by itself: the order was told
// to wait for the status sync and cancel again, for weeks, with no way out.
describe('an unsigned payment whose cancel the bank wants signed', () => {
  const NEEDS_SIGNING: PaymentCancelResult = { outcome: 'needs_authorisation', providerStatus: 'ACTC' }
  const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
  const stopped = (minutes: number): Partial<CancelSigning> => ({ status: 'created', signing_started_at: minutesAgo(minutes), signed_at: null })
  const events = () => db.findCalls('payment_order_events', 'insert').flatMap((args) => args[0] as Array<Record<string, unknown>>)

  it('is the unsigned refusal, releasable once its last BankID is long over, and changes nothing yet', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, NEEDS_SIGNING, stopped(60 * 24 * 4), { state: RCVD })

    expect(outcome).toMatchObject({
      ok: false,
      code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED',
      details: { payment_order_id: 'o1', provider_status: 'RCVD', releasable: true, answer: 'needs_authorisation' },
    })
    expect(provider.getPaymentState).toHaveBeenCalledWith(expect.anything(), 'pay-1', 'swedish-giro')
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('is releasable on the claim time alone for an order never put in a signing', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted', batch_id: null })
    const outcome = await cancelAnswered(order, NEEDS_SIGNING, undefined, { state: RCVD })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: true } })
  })

  it('releases it on request: the bank asked again, cancelled here with its status, the payment id kept, the answer on the event', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, NEEDS_SIGNING, stopped(60 * 24 * 4), { state: RCVD, releaseUnsigned: true })

    expect(outcome).toEqual({ ok: true, data: { cancelled: true, status: 'cancelled', released_unsigned: true } })
    expect(provider.cancelPayment).toHaveBeenCalledTimes(1)
    expect(db.findCall('payment_orders', 'update')?.[0]).toMatchObject({ status: 'cancelled', cancelled_by: USER, provider_status: 'RCVD' })
    expect(db.findCall('payment_orders', 'update')?.[0]).not.toHaveProperty('provider_payment_id')
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'submitted'])
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['provider_payment_id', 'pay-1'])
    expect(events()).toContainEqual(
      expect.objectContaining({
        event_type: 'cancelled',
        from_status: 'submitted',
        to_status: 'cancelled',
        detail: { provider_payment_id: 'pay-1', reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE', released_unsigned: true, answer: 'needs_authorisation' },
      }),
    )
  })

  it('is releasable for a payment the bank reports pending (PDNG) as well', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, NEEDS_SIGNING, stopped(120), { state: { providerStatus: 'PDNG', status: 'submitted', messages: [] } })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { provider_status: 'PDNG', releasable: true } })
  })

  it.each([
    ['its last BankID started minutes ago', waitingOrder('o1', 1, { status: 'submitted' }), stopped(5)],
    ['its BankID is still open', waitingOrder('o1', 1, { status: 'awaiting_signature' }), { status: 'awaiting_signature', signing_started_at: minutesAgo(120), signed_at: null }],
    ['its signing is open although the order says submitted', waitingOrder('o1', 1, { status: 'submitted' }), { status: 'awaiting_signature', signing_started_at: minutesAgo(120), signed_at: null }],
    ['its signing cannot be read', waitingOrder('o1', 1, { status: 'submitted' }), undefined],
  ] as const)('says try again, not releasable, and never releases when %s', async (_name, order, signing) => {
    const outcome = await cancelAnswered(order, NEEDS_SIGNING, signing as Partial<CancelSigning>, { state: RCVD, releaseUnsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_UNSIGNED_REFUSED', details: { releasable: false } })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it.each([
    ['its BankID finished here while the bank still answers RCVD', waitingOrder('o1', 1, { status: 'awaiting_signature' }), { status: 'signed', signing_started_at: minutesAgo(120), signed_at: minutesAgo(119) }],
    ['it carries a signature', waitingOrder('o1', 1, { status: 'submitted', signed_at: minutesAgo(119) }), stopped(120)],
    ['its signing cannot be read', waitingOrder('o1', 1, { status: 'awaiting_signature' }), undefined],
    ['it is accepted', waitingOrder('o1', 1, { status: 'accepted' }), stopped(120)],
    ['it waits for a second signer', waitingOrder('o1', 1, { status: 'awaiting_second_signer' }), { status: 'awaiting_second_signer', signing_started_at: minutesAgo(120), signed_at: minutesAgo(119) }],
  ] as const)('keeps the bank\'s answer, and never releases, when %s', async (_name, order, signing) => {
    const outcome = await cancelAnswered(order, NEEDS_SIGNING, signing as Partial<CancelSigning> | undefined, { state: RCVD, releaseUnsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NEEDS_SIGNING' })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('leaves "not cancelled" as it was: the status sync\'s, never released', async () => {
    const order = waitingOrder('o1', 1, { status: 'submitted' })
    const outcome = await cancelAnswered(order, { outcome: 'not_cancelled', providerStatus: null }, stopped(60 * 24 * 4), { state: RCVD, releaseUnsigned: true })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_PENDING_UNSIGNED' })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })
})

describe('isReleasableUnsigned', () => {
  const NOW = Date.parse('2026-10-30T12:00:00Z')
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
  const RCVD: PaymentCancelResult = { outcome: 'too_late', providerStatus: 'RCVD', unsigned: true }
  const order = (overrides: Partial<PaymentOrderRow> = {}) => waitingOrder('o1', 1, { status: 'submitted', submitted_at: ago(60 * 24), ...overrides })
  const signing = (overrides: Partial<CancelSigning> = {}): CancelSigning => ({ status: 'failed', signing_started_at: ago(60 * 24), signed_at: null, ...overrides })

  it('allows an unsigned payment whose signing ended long ago, in an abandoned or a stopped signing', () => {
    expect(isReleasableUnsigned(order(), signing(), RCVD, NOW)).toBe(true)
    expect(isReleasableUnsigned(order(), signing({ status: 'created' }), RCVD, NOW)).toBe(true)
    expect(isReleasableUnsigned(order(), signing(), { outcome: 'too_late', providerStatus: 'PDNG', unsigned: true }, NOW)).toBe(true)
  })

  it('counts from the last BankID start, a restart included', () => {
    const at = (minutes: number) => isReleasableUnsigned(order(), signing({ signing_started_at: ago(minutes) }), RCVD, NOW)
    expect(at(RELEASE_UNSIGNED_AFTER_MINUTES)).toBe(true)
    expect(at(RELEASE_UNSIGNED_AFTER_MINUTES - 1)).toBe(false)
    expect(isReleasableUnsigned(order({ submitted_at: ago(5) }), signing(), RCVD, NOW)).toBe(false)
  })

  it.each([
    ['awaiting a signature', { status: 'awaiting_signature' }],
    ['accepted', { status: 'accepted' }],
    ['executed', { status: 'executed' }],
    ['signed', { signed_at: ago(60) }],
    ['without a payment id', { provider_payment_id: null }],
    ['with a create in doubt', { outcome_unknown_at: ago(60) }],
  ] as const)('refuses an order %s', (_name, overrides) => {
    expect(isReleasableUnsigned(order(overrides as Partial<PaymentOrderRow>), signing(), RCVD, NOW)).toBe(false)
  })

  it.each([
    ['open', signing({ status: 'awaiting_signature' })],
    ['signed', signing({ status: 'signed' })],
    ['waiting for a second signer', signing({ status: 'awaiting_second_signer' })],
    ['with a signature on it', signing({ signed_at: ago(60) })],
    ['unread', null],
  ] as const)('refuses an order whose signing is %s', (_name, s) => {
    expect(isReleasableUnsigned(order(), s, RCVD, NOW)).toBe(false)
  })

  it('refuses any other bank answer', () => {
    expect(isReleasableUnsigned(order(), signing(), { outcome: 'too_late', providerStatus: 'ACSC', unsigned: false }, NOW)).toBe(false)
    expect(isReleasableUnsigned(order(), signing(), { outcome: 'not_cancelled', providerStatus: 'RCVD', unsigned: true }, NOW)).toBe(false)
    expect(isReleasableUnsigned(order(), signing(), { outcome: 'needs_authorisation', providerStatus: 'RCVD', unsigned: true }, NOW)).toBe(false)
    expect(isReleasableUnsigned(order(), signing(), { outcome: 'too_late', providerStatus: null }, NOW)).toBe(false)
  })

  it('allows an order without a signing on its claim time alone', () => {
    expect(isReleasableUnsigned(order({ batch_id: null }), null, RCVD, NOW)).toBe(true)
    expect(isReleasableUnsigned(order({ batch_id: null, submitted_at: ago(5) }), null, RCVD, NOW)).toBe(false)
  })
})
