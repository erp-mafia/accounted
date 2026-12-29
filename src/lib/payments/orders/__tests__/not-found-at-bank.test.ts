import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase } from '@/tests/helpers'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { earliestExecutionDateIso, nextBankDayIso } from '@/lib/payments/bank-days'
import {
  PaymentProviderError,
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import type { PaymentOrderBatchRow, PaymentOrderRow } from '../types'
import { batch, claimedOrder, COMPANY, fakeProvider, holdSigning, invoiceFor, order, SIGNER, USER, waitingOrder } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: vi.fn().mockResolvedValue('198001019870'),
  storedBatchSigner: vi.fn().mockResolvedValue({ psuId: '198001019870', ipAddress: null }),
  rememberBatchPsu: vi.fn().mockResolvedValue(undefined),
}))
// The debit sweeps of the status sync are pinned in sync.test.ts; here only what the bank is asked.
vi.mock('../day-debit', () => ({ suggestDayDebits: vi.fn().mockResolvedValue({ suggested: 0, deferred: 0, errors: 0 }) }))
vi.mock('@/lib/payments/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/usage')>()),
  readBankPaymentsMonth: vi.fn().mockResolvedValue({ period: '2026-12', sent: [], included_payments: 10, cap_payments: 10, extra_offered: false, billed_above_included: false }),
}))

import { rememberNotFoundAtBank } from '../apply-state'
import { cancelPaymentOrder, resolvePaymentOrder } from '../lifecycle'
import { pollPaymentSigning, restartPaymentSigning, startPaymentSigning, startSecondSignature } from '../signing'
import { syncPaymentOrderStatuses } from '../sync'

const NOT_FOUND = new PaymentProviderError('unknown payment', 'PAYMENT_NOT_FOUND', false, 404)
const DOWN = new PaymentProviderError('down', 'SERVICE_UNAVAILABLE', true, 503)
const notFound = () => vi.fn().mockRejectedValue(NOT_FOUND)
const answers = (providerStatus: string, status: string) => vi.fn().mockResolvedValue({ providerStatus, status, messages: [] })

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
const rpc = vi.fn()
let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

beforeEach(() => {
  vi.clearAllMocks()
  resetPaymentInitiationProviders()
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '556677-8899' } },
    bankid_identities: { data: null },
    company_payment_signers: { data: null },
    payment_batch_psus: { data: [] },
    payment_order_events: { data: [] },
    transactions: { data: [] },
    supplier_invoices: { data: ['o1', 'o2'].map((id) => invoiceFor(id)) },
    'rpc:sweep_stale_payment_order_claims': { data: { marked_unknown: 0, released: 0 } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: log as never }
})

/** The payments of one signing, held as rows, at a bank that answers as given. */
function atBank(orders: PaymentOrderRow[], signing: Partial<PaymentOrderBatchRow>, provider: Partial<PaymentInitiationProvider>) {
  const held = batch({ provider_batch_id: 'basket-at-bank', provider_authorisation_id: 'auth-1', signing_method: 'qr', order_count: orders.length, ...signing })
  holdSigning(db, held, orders)
  const bank = fakeProvider(provider)
  registerPaymentInitiationProvider(bank)
  return bank
}
const events = () => db.findCalls('payment_order_events', 'insert').flatMap(([rows]) => rows as Array<Record<string, unknown>>)
const saidNotFound = () => events().filter((e) => e.event_type === 'not_found_at_bank').map((e) => e.payment_order_id)

/** The other signatory, and a signing that waits for them where the bank takes that signature through the API. */
const SECOND = { personalNumber: '19850716-2389', ipAddress: '203.0.113.20', userAgent: 'UA2' }
const WAITS_FOR_SECOND: Partial<PaymentOrderBatchRow> = { status: 'awaiting_second_signer', signing_started_at: minutesAgo(61), signed_at: minutesAgo(60) }
const secondSignatureHere = (...ids: string[]) => ({ data: ids.map((id) => ({ payment_order_id: id, detail: { messages: ['AUTHORISATION_PENDING_API'], second_signature_via_api: true } })) })

const PURPOSES: Array<[string, Partial<PaymentOrderRow>]> = [
  ['a supplier invoice', {}],
  ['a salary', { purpose: 'salary', supplier_invoice_id: null, salary_run_id: 'run-1', employee_id: 'emp-1', payee_name: 'Anna' }],
  ['a payment to Skatteverket', { purpose: 'skattekonto', supplier_invoice_id: null }],
  ['an expense payout', { purpose: 'expense_payout', supplier_invoice_id: null, employee_id: 'emp-1' }],
  ['a payment entered by hand', { purpose: 'manual', supplier_invoice_id: null, counter_account: '2893' }],
]

describe('a payment the bank answers "not found" about is remembered as one it does not find', () => {
  it.each(PURPOSES)('right after its BankID, for %s: the signing says it at once', async (_name, purpose) => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature', ...purpose }), waitingOrder('o2', 2, { status: 'awaiting_signature' })]
    const getPaymentState = vi.fn(async (_party: unknown, id: string) => {
      if (id === 'pay-1') throw NOT_FOUND
      return { providerStatus: 'ACSP', status: 'accepted' as const, messages: [] }
    })
    atBank(orders, { status: 'awaiting_signature', signing_started_at: minutesAgo(1) }, {
      pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
      getPaymentState,
    })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({
      ok: true,
      data: { status: 'signed', orders: [expect.objectContaining({ id: 'o1', not_found_at_bank: true }), expect.objectContaining({ id: 'o2', not_found_at_bank: false })] },
    })
    // Still in payment: nothing is cancelled and what it pays stays covered.
    expect(orders.map((o) => o.status)).toEqual(['awaiting_signature', 'accepted'])
    expect(orders[0]!.provider_not_found_at).toEqual(expect.any(String))
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('while the poll follows a payment the bank had not confirmed', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' })]
    atBank(orders, { status: 'signed', signed_at: minutesAgo(1), order_count: 1 }, { getPaymentState: notFound() })

    const result = await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(result).toMatchObject({ ok: true, data: { orders: [{ id: 'o1', not_found_at_bank: true }] } })
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('in the status sync, once: the next run that hears the same writes nothing', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', requested_execution_date: todayIsoStockholm(), signed_at: minutesAgo(60), provider_status_at: minutesAgo(60) })]
    atBank(orders, { status: 'signed' }, { getPaymentState: notFound() })

    await syncPaymentOrderStatuses(db.supabase as never, log as never)
    const first = orders[0]!.provider_not_found_at
    await syncPaymentOrderStatuses(db.supabase as never, log as never)

    expect(first).toEqual(expect.any(String))
    expect(orders[0]).toMatchObject({ status: 'accepted', provider_not_found_at: first })
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('and asked about again when the bank lost it, found it, and lost it once more', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', requested_execution_date: todayIsoStockholm(), signed_at: minutesAgo(90), provider_not_found_at: minutesAgo(80), seen_at_bank_at: minutesAgo(70), provider_status_at: minutesAgo(60) })]
    atBank(orders, { status: 'signed' }, { getPaymentState: notFound() })

    await syncPaymentOrderStatuses(db.supabase as never, log as never)

    expect(Date.parse(orders[0]!.provider_not_found_at!)).toBeGreaterThan(Date.parse(orders[0]!.provider_status_at!))
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('in the status sync of a signing nobody saw end', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' })]
    atBank(orders, { status: 'awaiting_signature', signing_started_at: minutesAgo(30), order_count: 1 }, {
      getPaymentState: notFound(),
      pollSigning: vi.fn().mockResolvedValue({ state: 'finalised', challenge: null, failureCode: null }),
    })

    await syncPaymentOrderStatuses(db.supabase as never, log as never)

    expect(orders[0]!.provider_not_found_at).toEqual(expect.any(String))
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('when the bank does not find one it is asked to cancel after a BankID that ended unsigned', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' })]
    atBank(orders, { status: 'awaiting_signature', signing_started_at: minutesAgo(1), order_count: 1 }, {
      pollSigning: vi.fn().mockResolvedValue({ state: 'failed', challenge: null, failureCode: 'USER_CANCEL' }),
      cancelPayment: notFound(),
    })

    await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(orders[0]).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1', provider_not_found_at: expect.any(String) })
    expect(saidNotFound()).toEqual(['o1'])
  })

  it.each([
    ['the read after it does not find it either', notFound()],
    ['the read after it gets no answer', vi.fn().mockRejectedValue(DOWN)],
    ['the read after it says only that the bank has received it', answers('RCVD', 'submitted')],
  ])('when a person cancels one: %s', async (_name, getPaymentState) => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', signed_at: minutesAgo(239) })]
    atBank(orders, { status: 'signed', signed_at: minutesAgo(239) }, { cancelPayment: notFound(), getPaymentState })

    expect(await cancelPaymentOrder(ctx, { orderId: 'o1' })).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_FOUND_AT_BANK' })

    expect(orders[0]).toMatchObject({ status: 'accepted', provider_not_found_at: expect.any(String) })
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('but not one the read after the cancel finds', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', signed_at: minutesAgo(239) })]
    atBank(orders, { status: 'signed', signed_at: minutesAgo(239) }, { cancelPayment: notFound(), getPaymentState: answers('ACSP', 'accepted') })

    expect(await cancelPaymentOrder(ctx, { orderId: 'o1' })).toMatchObject({ ok: false, code: 'PAYMENT_CANCEL_NOT_CONFIRMED' })

    expect(orders[0]!.provider_not_found_at).toBeNull()
    expect(saidNotFound()).toEqual([])
  })

  it('and Signera igen says so, instead of that the bank did not accept the payment', async () => {
    const orders = [waitingOrder('o1', 1)]
    const bank = atBank(orders, { status: 'created', order_count: 1, signing_target: 'payment', provider_batch_id: null, provider_authorisation_id: null }, { getPaymentState: notFound() })

    expect(await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENT_NOT_FOUND_AT_BANK', details: { payment_order_id: 'o1' } })

    expect(bank.startSigning).not.toHaveBeenCalled()
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('nor does it say that the bank pays nothing, and to pay again, when the bank does not find one it is asked to cancel for a new BankID', async () => {
    const orders = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    const signing: Partial<PaymentOrderBatchRow> = { status: 'created', provider_batch_id: 'basket-1', provider_authorisation_id: 'auth-old' }
    const bank = atBank(orders, signing, {
      startSigning: vi.fn().mockRejectedValue(new PaymentProviderError('format', 'FORMAT_ERROR', false, 400)),
      cancelPayment: notFound(),
    })
    db.setTable('rpc:rebatch_payment_orders_for_signing', () => ({ data: { ok: true, same: true, batch: batch(signing), orders: orders.map((o) => ({ ...o })) } }))

    expect(await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code: 'PAYMENT_NOT_FOUND_AT_BANK' })

    expect(bank.createPayment).not.toHaveBeenCalled()
    expect(orders.map((o) => o.status)).toEqual(['submitted', 'submitted'])
    expect(saidNotFound()).toContain('o1')
  })

  it('and so does the second signature', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_second_signer', provider_status: 'PATC' })]
    const bank = atBank(orders, WAITS_FOR_SECOND, { getPaymentState: notFound() })
    db.setTable('payment_order_events', secondSignatureHere('o1'))

    expect(await startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: SECOND })).toMatchObject({
      ok: false,
      code: 'PAYMENT_NOT_FOUND_AT_BANK',
      details: { payment_order_id: 'o1' },
      messageSv: expect.stringContaining('signerar i internetbanken i stället'),
    })

    expect(bank.startSigning).not.toHaveBeenCalled()
    expect(saidNotFound()).toEqual(['o1'])
  })

  it('and the second signature of the others never signs one a person has let go: it signs the whole basket', async () => {
    const letGo = waitingOrder('o1', 1, { status: 'cancelled', provider_status: 'PATC', provider_not_found_at: minutesAgo(9), cancelled_by: USER })
    const orders = [letGo, waitingOrder('o2', 2, { status: 'awaiting_second_signer', provider_status: 'PATC' })]
    const bank = atBank(orders, WAITS_FOR_SECOND, { getPaymentState: answers('PATC', 'awaiting_second_signer') })
    db.setTable('payment_order_events', secondSignatureHere('o2'))
    const sign = () => startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: SECOND })

    // Nor is anyone sent to the online bank for it: that signature covers the whole basket too.
    expect(await sign()).toMatchObject({ ok: false, code: 'PAYMENT_SIGNING_NOT_REPEATABLE', messageSv: expect.stringContaining('heller inte i internetbanken'), messageEn: expect.stringContaining('not in the online bank either') })
    expect(bank.getPaymentState).not.toHaveBeenCalled()
    expect(bank.startSigning).not.toHaveBeenCalled()

    // One the bank ended itself is in no basket any more.
    orders[0] = { ...letGo, provider_status: 'CANC' }
    await sign()
    expect(bank.startSigning).toHaveBeenCalledTimes(1)
  })

  it('when it does not find the signing it is asked about while the BankID is open: the payment is read, once', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })]
    const bank = atBank(orders, { status: 'awaiting_signature', signing_started_at: minutesAgo(1) }, { pollSigning: notFound(), getPaymentState: notFound() })
    const poll = () => pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })
    const said = { ok: false, code: 'PAYMENT_NOT_FOUND_AT_BANK', details: { provider_code: 'PAYMENT_NOT_FOUND' } }

    expect(await poll()).toEqual(said)
    expect(saidNotFound()).toEqual(['o1'])
    expect(await poll()).toEqual(said)
    expect(bank.getPaymentState).toHaveBeenCalledTimes(1)
  })

  it('and reads the others in turn while the first is still there: any of them can be the lost one', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' }), waitingOrder('o2', 2, { status: 'awaiting_signature' })]
    const getPaymentState = vi.fn(async (_party: unknown, id: string) => {
      if (id === 'pay-2') throw NOT_FOUND
      return { providerStatus: 'RCVD', status: 'submitted' as const, messages: [] }
    })
    atBank(orders, { status: 'awaiting_signature', signing_started_at: minutesAgo(1) }, { pollSigning: notFound(), getPaymentState })
    const poll = () => pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })

    expect(await poll()).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED' })
    expect(await poll()).toMatchObject({ ok: false, code: 'PAYMENT_NOT_FOUND_AT_BANK' })
    expect(getPaymentState.mock.calls.map(([, id]) => id)).toEqual(['pay-1', 'pay-2'])
    expect(saidNotFound()).toEqual(['o2'])
  })

  it('and the same during the second signature, where the payment is read with the number it was made with', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', provider_status: 'ACTC' }), waitingOrder('o2', 2, { status: 'awaiting_second_signer', provider_status: 'PATC' })]
    const bank = atBank(orders, { ...WAITS_FOR_SECOND, provider_authorisation_id: 'auth-2', signing_started_at: minutesAgo(1) }, { pollSigning: notFound(), getPaymentState: notFound() })

    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SECOND })).toEqual({ ok: false, code: 'PAYMENT_NOT_FOUND_AT_BANK', details: { provider_code: 'PAYMENT_NOT_FOUND' } })

    expect(bank.getPaymentState).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signerPersonalNumber: '198001019870' }), 'pay-2', 'swedish-giro')
    // The one signed to the end was not asked about.
    expect(saidNotFound()).toEqual(['o2'])
  })

  it.each([
    ['still finds the payment', answers('RCVD', 'submitted')],
    ['does not answer about the payment', vi.fn().mockRejectedValue(DOWN)],
  ])('but a bank that does not find the signing and %s has not lost the payment', async (_name, getPaymentState) => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' })]
    atBank(orders, { status: 'awaiting_signature', signing_started_at: minutesAgo(1), order_count: 1 }, { pollSigning: notFound(), getPaymentState })

    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toEqual({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'PAYMENT_NOT_FOUND' } })
    expect(saidNotFound()).toEqual([])
  })

  describe('until the bank says where it stands', () => {
    const LOST = { provider_status_at: minutesAgo(90), provider_not_found_at: minutesAgo(80) }
    const signed = (overrides: Partial<PaymentOrderRow> = {}) => waitingOrder('o1', 1, { status: 'accepted', requested_execution_date: todayIsoStockholm(), signed_at: minutesAgo(90), ...LOST, ...overrides })
    const sync = () => syncPaymentOrderStatuses(db.supabase as never, log as never)
    const isLost = ({ provider_status_at: answered, provider_not_found_at: lost }: PaymentOrderRow) => lost !== null && Date.parse(lost) > Date.parse(answered!)

    it('which "received" does not: a bank has said that of a payment it then carried out', async () => {
      const orders = [signed()]
      const getPaymentState = answers('RCVD', 'submitted')
      atBank(orders, { status: 'signed' }, { getPaymentState })

      await sync()
      expect(getPaymentState).toHaveBeenCalledTimes(1)
      expect(orders[0]).toMatchObject({ status: 'accepted', ...LOST })

      getPaymentState.mockResolvedValue({ providerStatus: 'ACTC', status: 'accepted', messages: [] })
      await sync()
      expect(isLost(orders[0]!)).toBe(false)
    })

    it('not even "received" to a door that had read the order before another heard "not found"', async () => {
      const orders = [signed({ provider_not_found_at: null })]
      const getPaymentState = vi.fn(async () => {
        orders[0]!.provider_not_found_at = minutesAgo(0)
        return { providerStatus: 'RCVD', status: 'submitted' as const, messages: [] }
      })
      atBank(orders, { status: 'signed' }, { getPaymentState })

      await sync()

      expect(orders[0]!.provider_status_at).toBe(LOST.provider_status_at)
      expect(isLost(orders[0]!)).toBe(true)
    })

    it('and it is lost again when a door hears so that had read the order before another heard the bank find it', async () => {
      const orders = [signed({ seen_at_bank_at: minutesAgo(70) })]
      const read = { ...orders[0]! }
      atBank(orders, { status: 'signed' }, {})
      const heard = () => rememberNotFoundAtBank(db.supabase as never, read, log as never)

      // Still the one it read: a person has looked, and is not asked again.
      await heard()
      expect(orders[0]).toMatchObject(LOST)
      expect(saidNotFound()).toEqual([])

      orders[0]!.provider_status_at = minutesAgo(1)
      await heard()
      expect(isLost(orders[0]!)).toBe(true)
      expect(saidNotFound()).toEqual(['o1'])
    })

    it.each([
      ['received', answers('RCVD', 'submitted'), 'PAYMENT_NOT_FOUND_AT_BANK', true],
      ['accepted', answers('ACTC', 'accepted'), expect.any(String), false],
    ])('whichever door asks, here Signera igen: %s', async (_answer, getPaymentState, code, lost) => {
      const orders = [waitingOrder('o1', 1, LOST), waitingOrder('o2', 2, { provider_status_at: minutesAgo(90) })]
      const bank = atBank(orders, { status: 'created', provider_batch_id: 'basket-old', provider_authorisation_id: null }, { getPaymentState })

      expect(await restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })).toMatchObject({ ok: false, code })

      expect(bank.startSigning).not.toHaveBeenCalled()
      expect(isLost(orders[0]!)).toBe(lost)
      // One that was never lost is only read.
      expect(orders[1]!.provider_not_found_at).toBeNull()
    })
  })

  it.each([
    ['is not answering', DOWN],
    ['refuses the read', new PaymentProviderError('refused', 'RESOURCE_BLOCKED', false, 422)],
  ])('but a bank that %s has said nothing of the payment', async (_name, error) => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', signed_at: minutesAgo(60) })]
    atBank(orders, { status: 'signed' }, { getPaymentState: vi.fn().mockRejectedValue(error) })

    await syncPaymentOrderStatuses(db.supabase as never, log as never)

    expect(orders[0]!.provider_not_found_at).toBeNull()
    expect(saidNotFound()).toEqual([])
  })
})

describe('no BankID is given over a payment like one the bank does not find, also when it was made before that one was lost', () => {
  const REFUSED = { ok: false, code: 'SAME_PAYMENT_NOT_FOUND_AT_BANK' }
  const QUESTION = 'rpc:payment_orders_like_one_not_found_at_bank'
  /** The database's answer about the payments to sign (the rule itself is tested against it, in tests/pg). */
  const oneIsLost = () => db.setTable(QUESTION, { data: true })
  const askedAbout = () => db.findCalls(QUESTION, 'rpc').map(([args]) => args)
  const restart = () => restartPaymentSigning(ctx, { batchId: 'batch-1', method: 'qr', signer: SIGNER })

  it('Signera igen: refused before anything is read, moved or cancelled', async () => {
    const orders = [waitingOrder('o1', 1), waitingOrder('o2', 2)]
    const bank = atBank(orders, { status: 'failed' }, {})
    oneIsLost()

    expect(await restart()).toEqual(REFUSED)

    expect(askedAbout()).toEqual([{ p_company_id: COMPANY, p_order_ids: ['o1', 'o2'] }])
    for (const call of [bank.getPaymentState, bank.cancelPayment, bank.createPayment, bank.startSigning]) expect(call).not.toHaveBeenCalled()
    expect(orders.map((o) => [o.status, o.provider_payment_id])).toEqual([['submitted', 'pay-1'], ['submitted', 'pay-2']])
  })

  it('a first BankID, when the other was lost while these were sent: they wait unsigned at the bank', async () => {
    const orders = [order('o1')]
    const bank = atBank(orders, { status: 'created', order_count: 1, signing_target: 'payment', provider_batch_id: null, provider_authorisation_id: null }, {})
    db.setTable('rpc:claim_payment_orders_for_signing', () => {
      Object.assign(orders[0]!, claimedOrder('o1'))
      return { data: { ok: true, batch: batch({ order_count: 1, signing_target: 'payment' }), orders: orders.map((o) => ({ ...o })) } }
    })
    oneIsLost()

    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject(REFUSED)

    expect(bank.createPayment).toHaveBeenCalledTimes(1)
    expect(bank.startSigning).not.toHaveBeenCalled()
    expect(orders[0]).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1' })
  })

  it('the second signature, asked about the payments that wait for it', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'accepted', provider_status: 'ACTC' }), waitingOrder('o2', 2, { status: 'awaiting_second_signer', provider_status: 'PATC' })]
    const bank = atBank(orders, WAITS_FOR_SECOND, {
      getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'PATC', status: 'awaiting_second_signer', messages: ['AUTHORISATION_PENDING_API'], secondSignatureViaApi: true }),
    })
    db.setTable('payment_order_events', secondSignatureHere('o1', 'o2'))
    oneIsLost()

    expect(await startSecondSignature(ctx, { batchId: 'batch-1', method: 'qr', signer: SECOND })).toEqual(REFUSED)

    expect(askedAbout()).toEqual([{ p_company_id: COMPANY, p_order_ids: ['o2'] }])
    expect(bank.startSigning).not.toHaveBeenCalled()
  })

  it('and one already open, when a press picks it up again; a screen that shows it follows it to its end', async () => {
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature' })]
    atBank(orders, { status: 'awaiting_signature', order_count: 1, signing_started_at: minutesAgo(1) }, {
      pollSigning: vi.fn().mockResolvedValue({ state: 'pending', challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.2', qrImage: null, redirectUrl: null }, failureCode: null }),
    })
    oneIsLost()

    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER, pickedUp: true })).toEqual(REFUSED)
    expect(await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })).toMatchObject({ ok: true, data: { challenge: { qrData: 'bankid.qr.2' } } })
    expect(askedAbout()).toHaveLength(1)
  })

  it('nor when the question gets no answer', async () => {
    const orders = [waitingOrder('o1', 1)]
    const bank = atBank(orders, { status: 'failed', order_count: 1, signing_target: 'payment' }, {})
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    db.setTable(QUESTION, { data: null, error: timeout })

    await expect(restart()).rejects.toMatchObject(timeout)
    expect(bank.startSigning).not.toHaveBeenCalled()
  })
})

describe('a person who has looked in the online bank answers for a payment the bank does not find', () => {
  const today = todayIsoStockholm()
  /** Signed some days ago for a payment day the given days ago. */
  const lost = (paymentDay: string, signedDaysAgo: number, overrides: Partial<PaymentOrderRow> = {}) => {
    const signedAt = minutesAgo(signedDaysAgo * 24 * 60)
    const orders = [waitingOrder('o1', 1, { status: 'awaiting_signature', requested_execution_date: paymentDay, provider_status_at: signedAt, provider_not_found_at: minutesAgo(signedDaysAgo * 24 * 60 - 1), ...overrides })]
    atBank(orders, { status: 'signed', created_at: signedAt, signing_started_at: signedAt, signed_at: signedAt }, { getPaymentState: notFound() })
    rpc.mockReset().mockResolvedValue({ data: { ok: true, status: 'cancelled' }, error: null })
    mock.supabase = { ...db.supabase, rpc }
    return orders
  }
  const notThere = () => resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'not_at_bank', checkedOnlineBank: true })

  // Signed on a bank day well before its payment day, so only the payment day counts.
  const paymentDay = (() => {
    let day = nextBankDayIso(addDaysIso(today, -10))
    while (earliestExecutionDateIso(day) < today) day = earliestExecutionDateIso(day)
    return day
  })()

  // The last payment day whose next bank day is today or earlier.
  const passedDay = (() => {
    let day = paymentDay
    while (earliestExecutionDateIso(day) > today) day = nextBankDayIso(addDaysIso(day, -7))
    return day
  })()

  it('not there: let go once the bank day after its payment day has come, not two weeks later', async () => {
    lost(passedDay, 20)

    expect(await notThere()).toEqual({ ok: true, data: { status: 'cancelled' } })
    expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'not_at_bank', p_user_id: USER, p_bank_answer: 'not_found' }))
  })

  it('not there, and the bank says only that it has received it: no more than it said before it did not find it, so the same day counts', async () => {
    const received = (day: string) => {
      lost(day, 20)
      resetPaymentInitiationProviders()
      registerPaymentInitiationProvider(fakeProvider({ getPaymentState: answers('RCVD', 'submitted') }))
      return notThere()
    }
    expect(await received(nextBankDayIso(today))).toMatchObject({ ok: false, code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK' })
    expect(rpc).not.toHaveBeenCalled()
    expect(await received(passedDay)).toMatchObject({ ok: true })
    expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_bank_answer: 'not_found' }))
  })

  it('not there, before the money can have shown: kept, with the day to look again', async () => {
    const day = nextBankDayIso(today)
    lost(day, 5)

    const from = earliestExecutionDateIso(day)
    expect(await notThere()).toMatchObject({ ok: false, code: 'PAYMENT_RELEASE_NEEDS_BANK_CHECK', details: { releasable_from: from }, messageSv: expect.stringContaining(from), messageEn: expect.stringContaining(from) })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('there: recorded without asking the bank, on any day, and nothing about the payment changes', async () => {
    const orders = lost(nextBankDayIso(addDaysIso(today, 7)), 1)
    rpc.mockResolvedValue({ data: { ok: true, status: 'awaiting_signature' }, error: null })

    expect(await resolvePaymentOrder(ctx, { orderId: 'o1', resolution: 'at_bank' })).toEqual({ ok: true, data: { status: 'awaiting_signature' } })
    expect(rpc).toHaveBeenCalledWith('resolve_payment_order', expect.objectContaining({ p_resolution: 'at_bank', p_user_id: USER, p_bank_answer: null }))
    expect(orders[0]!.status).toBe('awaiting_signature')
  })

  it('never lets one go that the bank finds after all: what it says is on the order at once', async () => {
    const orders = lost(paymentDay, 20)
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider(fakeProvider({ getPaymentState: answers('ACSP', 'accepted') }))

    expect(await notThere()).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_AT_BANK' })
    expect(rpc).not.toHaveBeenCalled()
    expect(orders[0]).toMatchObject({ status: 'accepted', provider_status: 'ACSP' })
  })
})
