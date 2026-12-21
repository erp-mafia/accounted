import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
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

describe('a person saying that a payment the bank was given is not at the bank', () => {
  it.each([
    ['the bank accepted', { status: 'accepted', signed_at: SIGNED_AT }],
    ['that waits for a second signatory', { status: 'awaiting_second_signer', signed_at: SIGNED_AT }],
  ] as Array<[string, Partial<PaymentOrderRow>]>)('keeps the order of one %s when the bank only does not find it', async (_name, overrides) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [waitingOrder('o1', 1, overrides)] })

    const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank' })

    const from = addDaysIso(EXECUTION_DAY, 15)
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
    ['checked in the online bank two weeks after the payment day, to the day', 14, true],
  ])('keeps it when it is %s', async (_name, daysAgo, checkedOnlineBank) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [accepted(daysAgo)] })

    const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank })

    expect(outcome).toMatchObject({ ok: false, code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('lets it go once the payment day is more than two weeks past and the person has looked in the online bank', async () => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [accepted(15)] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
    expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_bank_answer: 'not_found' }))
  })

  const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000)
  it.each([
    ['the last answer of the bank', threeDaysAgo.toISOString(), { data: batch({ status: 'signed' }) }, threeDaysAgo],
    ['the last BankID start', null, { data: batch({ status: 'created', signing_started_at: threeDaysAgo.toISOString() }) }, threeDaysAgo],
    ['the making of a new signing, which does not carry the start before it', null, { data: batch({ status: 'created', created_at: threeDaysAgo.toISOString() }) }, threeDaysAgo],
    ['today when its signing cannot be read', null, { data: null }, new Date()],
  ])('counts from %s when that is after the payment day', async (_name, providerStatusAt, signing, from) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [{ ...accepted(60), provider_status_at: providerStatusAt }] })
    db.setTable('payment_order_batches', signing)

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({
      ok: false,
      code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
      details: { releasable_from: addDaysIso(todayIsoStockholm(from), 15) },
    })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('shows the day in both languages', () => {
    const error = { code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK', message: 'den 2027-01-04 eller senare', message_en: 'on 2027-01-04 or later' }
    expect(getErrorMessage({ error }, { locale: 'sv' })).toContain('2027-01-04')
    expect(getErrorMessage({ error }, { locale: 'en' })).toContain('2027-01-04')
  })

  describe('an order left awaiting its signature after its BankID finished', () => {
    const left = (daysAgo: number) =>
      waitingOrder('o1', 1, { status: 'awaiting_signature', requested_execution_date: paymentDay(daysAgo), provider_status_at: null })
    // The BankID finished: the signing reads signed, the bank never reported on the payment.
    const finishedBankId = (daysAgo: number) => batch({ status: 'signed', signing_started_at: new Date(Date.now() - daysAgo * 86_400_000).toISOString() })

    it('keeps it, naming the day, before two weeks have passed since its BankID', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60)] })
      db.setTable('payment_order_batches', { data: finishedBankId(3) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({
        ok: false,
        code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
        details: { bank_answer: 'not_found', releasable_from: addDaysIso(todayIsoStockholm(new Date(Date.now() - 3 * 86_400_000)), 15) },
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

    it('never lets it go while its signing awaits a second signer, who may still sign it with the rest of the basket', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(60)] })
      db.setTable('payment_order_batches', { data: batch({ status: 'awaiting_second_signer', signing_started_at: new Date(Date.now() - 60 * 86_400_000).toISOString() }) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_RESOLVABLE' })
      expect(rpc).not.toHaveBeenCalled()
    })

    it('lets it go once the payment day and its BankID are more than two weeks past and the person has looked in the online bank', async () => {
      bankDoesNotFindIt()
      db.setTable('payment_orders', { data: [left(20)] })
      db.setTable('payment_order_batches', { data: finishedBankId(20) })

      expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })).toEqual({ ok: true, data: { status: 'cancelled' } })
      expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_bank_answer: 'not_found' }))
    })
  })

  it.each(['signing_recent', 'bank_answer_recent'])('keeps it and names the day when the function saw %s after the days were counted', async (code) => {
    bankDoesNotFindIt()
    db.setTable('payment_orders', { data: [accepted(60)] })
    const at = new Date()
    rpc.mockResolvedValue({ data: { ok: false, code, details: { status: 'accepted', at: at.toISOString() } }, error: null })

    const outcome = await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })
    const day = addDaysIso(todayIsoStockholm(at), UNANSWERED_READ_STOP_DAYS + 1)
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

  it('asks the same of one no provider can be asked about', async () => {
    db.setTable('payment_orders', { data: [accepted(60)] })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank' })).toMatchObject({
      ok: false,
      code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK',
      details: { bank_answer: 'no_provider' },
    })
    expect(rpc).not.toHaveBeenCalled()
  })
})
