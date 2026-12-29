import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { earliestExecutionDateIso } from '@/lib/payments/bank-days'
import {
  PaymentProviderError,
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
} from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { PaymentOrderRow } from '../types'
import { batch, COMPANY, EXECUTION_DAY, fakeProvider, USER, waitingOrder } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: vi.fn().mockResolvedValue('198001019870'),
  storedBatchSigner: vi.fn().mockResolvedValue({ psuId: '198001019870', ipAddress: null }),
}))

import { resolvePaymentOrder } from '../lifecycle'
import { UNANSWERED_READ_STOP_DAYS } from '../status'

const SIGNED_AT = '2026-10-01T08:05:00Z'
const NOT_FOUND = new PaymentProviderError('gone', 'PAYMENT_NOT_FOUND', false, 404)
const rpc = vi.fn()
let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  resetPaymentInitiationProviders()
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '556677-8899' } },
    bankid_identities: { data: null },
    company_payment_signers: { data: null },
    payment_order_batches: { data: batch({ status: 'signed', signing_started_at: '2026-09-30T08:00:00Z' }) },
  })
  rpc.mockReset().mockResolvedValue({ data: { ok: true, status: 'cancelled' }, error: null })
  mock.supabase = { ...db.supabase, rpc }
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never }
})

const bankDoesNotFindIt = () => registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockRejectedValue(NOT_FOUND) }))
/** No provider is registered (beforeEach). */
const noBankToAsk = () => {}
/** The first day one with a sign of life today may be let go, by what the bank answers: it can have gone out the next bank day, and shows the one after. */
const RELEASABLE_AFTER_TODAY = {
  not_found: () => earliestExecutionDateIso(earliestExecutionDateIso(todayIsoStockholm())),
  no_provider: () => addDaysIso(todayIsoStockholm(), UNANSWERED_READ_STOP_DAYS + 1),
}

describe('a person saying that a payment the bank was given is not at the bank', () => {
  it.each([
    ['the bank accepted', { status: 'accepted', signed_at: SIGNED_AT }],
    ['that waits for a second signatory', { status: 'awaiting_second_signer', signed_at: SIGNED_AT }],
  ] as Array<[string, Partial<PaymentOrderRow>]>)('keeps the order of one %s when the bank only does not find it', async (_name, overrides) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1, overrides)] })

    const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank' })

    // The bank day after its payment day, which is one.
    const from = earliestExecutionDateIso(EXECUTION_DAY)
    expect(outcome).toEqual({
      ok: false,
      code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
      details: { payment_order_id: 'o1', bank_answer: 'not_found', releasable_from: from },
      messageSv: expect.stringContaining(`den ${from} eller senare`),
      messageEn: expect.stringContaining(`on ${from} or later`),
    })
    expect(rpc).not.toHaveBeenCalled()
  })

  const paymentDay = (daysAgo: number) => addDaysIso(todayIsoStockholm(), -daysAgo)
  const accepted = (daysAgo: number) => waitingOrder('o1', 1, { status: 'accepted', signed_at: SIGNED_AT, requested_execution_date: paymentDay(daysAgo) })

  it.each([
    ['only said, after the payment day', 60, false],
    ['checked in the online bank before the payment day', -5, true],
    ['checked in the online bank on the payment day', 0, true],
  ])('keeps it when it is %s', async (_name, daysAgo, checkedOnlineBank) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [accepted(daysAgo)] })

    const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('lets it go once the payment day has passed and the person has looked in the online bank', async () => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [accepted(15)] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
    expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_bank_answer: 'not_found' }))
  })

  const now = new Date().toISOString()
  describe.each([
    ['the bank does not find it', bankDoesNotFindIt, 'not_found' as const],
    ['no bank can be asked', noBankToAsk, 'no_provider' as const],
  ])('%s: the day it may be let go', (_answer, bank, bankAnswer) => {
    it.each([
      ['the last answer of the bank', now, { data: batch({ status: 'signed' }) }],
      ['the last BankID start', null, { data: batch({ status: 'created', signing_started_at: now }) }],
      ['the making of a new signing, which does not carry the start before it', null, { data: batch({ status: 'created', created_at: now }) }],
      ['today when its signing cannot be read', null, { data: null }],
    ])('counts from %s when that is after the payment day', async (_name, providerStatusAt, signing) => {
      bank()
      db.setTable('payment_orders', { data: [{ ...accepted(60), provider_status_at: providerStatusAt }] })
      db.setTable('payment_order_batches', signing)

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({
        ok: false,
        code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
        details: { bank_answer: bankAnswer, releasable_from: RELEASABLE_AFTER_TODAY[bankAnswer]() },
      })
      expect(rpc).not.toHaveBeenCalled()
    })
  })

  it.each([
    'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
    'PAYMENT_CANCEL_UNSIGNED_REFUSED',
    'PAYMENT_CANCEL_PENDING_UNSIGNED',
    'PAYMENT_ORDER_NOT_RESOLVABLE',
    'PAYMENT_NOT_FOUND_AT_BANK',
  ])('shows its own words in both languages: %s', (code) => {
    const error = { code, message: 'den 2027-01-04 eller senare', message_en: 'on 2027-01-04 or later' }
    expect(getErrorMessage({ error }, { locale: 'sv' })).toContain('den 2027-01-04')
    expect(getErrorMessage({ error }, { locale: 'en' })).toContain('on 2027-01-04')
  })

  describe('an order left awaiting its signature after its BankID finished', () => {
    const left = (daysAgo: number) =>
      waitingOrder('o1', 1, { status: 'awaiting_signature', requested_execution_date: paymentDay(daysAgo), provider_status_at: null })
    // The BankID finished: the signing reads signed, the bank never reported on the payment.
    const finishedBankId = (daysAgo: number) => batch({ status: 'signed', signing_started_at: new Date(Date.now() - daysAgo * 86_400_000).toISOString() })

    it('keeps it, naming the day, while the money of its BankID cannot have shown yet', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60)] })
      db.setTable('payment_order_batches', { data: finishedBankId(0) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({
        ok: false,
        code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
        details: { bank_answer: 'not_found', releasable_from: RELEASABLE_AFTER_TODAY.not_found() },
      })
      expect(rpc).not.toHaveBeenCalled()
    })

    it('keeps it on the person\'s word alone, whatever the time', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60)] })
      db.setTable('payment_order_batches', { data: finishedBankId(30) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank' })).toMatchObject({ ok: false, code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK' })
      expect(rpc).not.toHaveBeenCalled()
    })

    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
    const awaitsSecondSigner = () => batch({ status: 'awaiting_second_signer', signing_started_at: daysAgo(60), signed_at: daysAgo(60) })

    it('never lets it go while another payment of its signing awaits a second signer, who may still sign it with the rest of the basket', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60), waitingOrder('o2', 2, { status: 'awaiting_second_signer', signed_at: daysAgo(60) })] })
      db.setTable('payment_order_batches', { data: awaitsSecondSigner() })

      const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })
      expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE', messageSv: expect.stringContaining('Avbryt eller hantera den andra först, och svara sedan här igen.') })
      expect(rpc).not.toHaveBeenCalled()
    })

    it.each([
      ['a second signature of its own', { status: 'awaiting_second_signer', signed_at: daysAgo(60) }],
      ['nothing here: its BankID was never heard of', { status: 'submitted' }],
    ] as Array<[string, Partial<PaymentOrderRow>]>)('holds one that awaits %s the same way, for the second signature signs the whole basket', async (_name, overrides) => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [{ ...left(60), ...overrides }, waitingOrder('o2', 2, { status: 'awaiting_second_signer', signed_at: daysAgo(60) })] })
      db.setTable('payment_order_batches', { data: awaitsSecondSigner() })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE' })
      expect(rpc).not.toHaveBeenCalled()
    })

    it.each([
      ['the bank does not find the other one either, so neither waits for the other', bankDoesNotFindIt, { status: 'awaiting_second_signer' }, { provider_not_found_at: daysAgo(50) }],
      ['it has both its signatures', bankDoesNotFindIt, { status: 'accepted' }, {}],
      ['no bank can be asked about any of them', noBankToAsk, { status: 'awaiting_second_signer' }, {}],
    ] as Array<[string, () => void, Partial<PaymentOrderRow>, Partial<PaymentOrderRow>]>)('lets it go beside one that awaits a second signer when %s', async (_name, bank, own, others) => {
      bank()
      db.setTable('payment_orders', {
        data: [{ ...left(60), ...own, signed_at: daysAgo(60) }, waitingOrder('o2', 2, { status: 'awaiting_second_signer', signed_at: daysAgo(60), ...others })],
      })
      db.setTable('payment_order_batches', { data: awaitsSecondSigner() })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
    })

    it('lets it go when no other payment of the signing waits: the signing reads as awaiting a second signer for this one alone', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60), waitingOrder('o2', 2, { status: 'executed', signed_at: daysAgo(50) })] })
      db.setTable('payment_order_batches', { data: awaitsSecondSigner() })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
    })

    it('counts from when the others were signed: a second signature given in the online bank shows only on them', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60), waitingOrder('o2', 2, { status: 'accepted', signed_at: daysAgo(0) })] })
      db.setTable('payment_order_batches', { data: awaitsSecondSigner() })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({
        ok: false,
        code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
        details: { releasable_from: RELEASABLE_AFTER_TODAY.not_found() },
      })
      expect(rpc).not.toHaveBeenCalled()
    })

    it.each([
      ['another was ended by the bank', {}, { status: 'cancelled', provider_status: 'CANC', second_signature_wait_ended_at: daysAgo(0) }],
      ['the bank stopped finding another', { status: 'submitted' }, { status: 'awaiting_second_signer', provider_not_found_at: daysAgo(0), second_signature_wait_ended_at: daysAgo(0) }],
      ['the bank stopped finding this one', { status: 'awaiting_second_signer', second_signature_wait_ended_at: daysAgo(0) }, { status: 'accepted' }],
    ] as Array<[string, Partial<PaymentOrderRow>, Partial<PaymentOrderRow>]>)('counts from when %s while it waited for the second signature, which may have been given right before', async (_name, own, others) => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [{ ...left(60), ...own }, waitingOrder('o2', 2, { signed_at: daysAgo(60), ...others })] })
      db.setTable('payment_order_batches', { data: awaitsSecondSigner() })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({
        ok: false,
        code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
        details: { releasable_from: RELEASABLE_AFTER_TODAY.not_found() },
      })
      expect(rpc).not.toHaveBeenCalled()
    })

    it('keeps the day it named when the others are paid, each on its own payment day', async () => {
      bankDoesNotFindIt()
      const paid = (id: string, n: number, daysSince: number) => waitingOrder(id, n, { status: 'executed', signed_at: daysAgo(60), executed_at: daysAgo(daysSince) })
      db.setTable('payment_orders', { data: [left(20), paid('o2', 2, 20), paid('o3', 3, 0)] })
      db.setTable('payment_order_batches', { data: finishedBankId(60) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
    })

    it('lets it go once the payment day and its BankID are past and the person has looked in the online bank', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(20)] })
      db.setTable('payment_order_batches', { data: finishedBankId(20) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
      expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_bank_answer: 'not_found' }))
    })
  })

  it.each([
    ['signing_recent', bankDoesNotFindIt, 'not_found' as const],
    ['bank_answer_recent', bankDoesNotFindIt, 'not_found' as const],
    ['signing_recent', noBankToAsk, 'no_provider' as const],
  ])('keeps it and names the day when the function saw %s after the days were counted', async (code, bank, bankAnswer) => {
    bank()
    db.setTable('payment_orders', { data: [accepted(60)] })
    rpc.mockResolvedValue({ data: { ok: false, code, details: { status: 'accepted', at: new Date().toISOString() } }, error: null })

    const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })
    const day = RELEASABLE_AFTER_TODAY[bankAnswer]()
    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK', details: { releasable_from: day } })
    expect(outcome).toMatchObject({ messageSv: expect.stringContaining(day), messageEn: expect.stringContaining(day) })
  })

  it.each(['executed', 'cancelled'] as const)('names no day for one that is %s: it is never let go this way', async (status) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1, { status })] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank' })).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('never lets go one the bank knows, whatever the person has checked', async () => {
    registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'ACSP', status: 'accepted', messages: [] }) }))
    db.setTable('payment_orders', { data: [accepted(60)] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_AT_BANK' })
    expect(rpc).not.toHaveBeenCalled()
  })

  describe('one the bank did not find, about which it gives no answer any more', () => {
    const DOWN = new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)
    const lost = (daysAgo: number, overrides: Partial<PaymentOrderRow> = {}) => ({ ...accepted(daysAgo), provider_not_found_at: now, ...overrides })
    const notThere = (checkedOnlineBank = true) => resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank })
    beforeEach(() => registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockRejectedValue(DOWN) })))

    it.each([
      ['two weeks after its payment day, to the day', lost(14), true],
      ['on the person\'s word alone, whatever the time', lost(60), false],
      ['when the bank never said that it does not find it, whatever the time', accepted(60), true],
    ])('is kept %s, and the bank asked again soon', async (_name, order, checkedOnlineBank) => {
      db.setTable('payment_orders', { data: [order] })

      expect(await notThere(checkedOnlineBank)).toEqual({ ok: false, code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: 'SERVICE_UNAVAILABLE' } })
      expect(rpc).not.toHaveBeenCalled()
    })

    it('names the day when the bank refuses to say, which asking again does not help', async () => {
      registerPaymentInitiationProvider(fakeProvider({ getPaymentState: vi.fn().mockRejectedValue(new PaymentProviderError('no', 'SERVICE_BLOCKED', false, 403)) }))
      db.setTable('payment_orders', { data: [lost(14)] })

      const from = addDaysIso(paymentDay(14), UNANSWERED_READ_STOP_DAYS + 1)
      expect(await notThere()).toMatchObject({
        ok: false,
        code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
        details: { bank_answer: 'no_answer', releasable_from: from },
        messageSv: expect.stringContaining(`den ${from} eller senare`),
      })
      expect(rpc).not.toHaveBeenCalled()
    })

    it('is let go once the payment day is more than two weeks past and the person has looked in the online bank', async () => {
      db.setTable('payment_orders', { data: [lost(15)] })

      expect(await notThere()).toEqual({ ok: true, data: { status: 'cancelled' } })
      expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_bank_answer: 'no_answer' }))
    })

    it('is held by another of its signing that awaits a second signer, as when the bank answers', async () => {
      db.setTable('payment_orders', { data: [lost(60, { status: 'submitted' }), waitingOrder('o2', 2, { status: 'awaiting_second_signer', signed_at: SIGNED_AT })] })

      expect(await notThere()).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE' })
      expect(rpc).not.toHaveBeenCalled()
    })
  })

  // Nothing says what became of it, so it is asked of the person two weeks after its payment day at the earliest.
  it.each([
    ['only said, after the payment day', 60, false],
    ['checked in the online bank two weeks after the payment day, to the day', 14, true],
  ])('keeps one no provider can be asked about when it is %s', async (_name, daysAgo, checkedOnlineBank) => {
    db.setTable('payment_orders', { data: [accepted(daysAgo)] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank })).toMatchObject({
      ok: false,
      code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
      details: { bank_answer: 'no_provider', releasable_from: addDaysIso(paymentDay(daysAgo), 15) },
    })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('lets one no provider can be asked about go once the payment day is more than two weeks past and the person has looked in the online bank', async () => {
    db.setTable('payment_orders', { data: [accepted(15)] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
    expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_bank_answer: 'no_provider' }))
  })
})
