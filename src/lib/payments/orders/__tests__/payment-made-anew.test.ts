/**
 * A bank answer about a payment the order no longer has.
 *
 * The bank takes seconds to answer, and the status sync reads its rows minutes
 * before it asks about them. Meanwhile the BankID can run out and Signera igen
 * cancel the payment and make a new one. The late answer is about the old one:
 * applied to the order it would end it as cancelled, and free what it pays to
 * be paid again, while the new one can still be signed and paid.
 *
 * Run through the real signing, cancel and status sync, against rows and a
 * bank held here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentCancelResult,
  type ProviderPaymentState,
} from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import { batch, COMPANY, fakeProvider, holdSigning, invoiceFor, rowsTable, SIGNER, USER, waitingOrder } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: async () => true,
}))
vi.mock('@/lib/payments/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/usage')>()),
  readBankPaymentsMonth: async () => ({ period: '2026-10', sent: [], included_payments: 10, cap_payments: 10, extra_offered: false, billed_above_included: false }),
}))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: async () => null,
  storedBatchSigner: async () => ({ psuId: null, ipAddress: null }),
  rememberBatchPsu: async () => {},
}))

import { cancelPaymentOrder } from '../lifecycle'
import { pollPaymentSigning, startPaymentSigning } from '../signing'
import { syncPaymentOrderStatuses } from '../sync'

const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
const CANC: ProviderPaymentState = { providerStatus: 'CANC', status: 'cancelled', messages: [] }
const ACSP: ProviderPaymentState = { providerStatus: 'ACSP', status: 'accepted', messages: [] }

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  vi.clearAllMocks()
  resetPaymentInitiationProviders()
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '556677-8899' } },
    payment_order_events: { data: [] },
    supplier_invoices: { data: [invoiceFor('o1')] },
    'rpc:sweep_stale_payment_order_claims': { data: { marked_unknown: 0, released: 0 } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: log as never }
})

/** One payment whose BankID (auth-1) has run out unnoticed. `during` is the call whose answer comes late: Signera igen is done before it. */
function lateAnswer(during: 'cancelPayment' | 'getPaymentState', cancelAnswer: PaymentCancelResult = { outcome: 'cancelled', providerStatus: 'CANC' }) {
  const held = waitingOrder('o1', 1, { status: 'awaiting_signature' })
  const signings = [batch({ signing_target: 'payment', order_count: 1, status: 'awaiting_signature', provider_authorisation_id: 'auth-1', signing_started_at: '2026-09-30T08:00:00Z' })]
  holdSigning(db, signings[0]!, [held])
  db.setTable('payment_order_batches', rowsTable(signings))
  db.setTable('rpc:claim_payment_orders_for_signing', () => {
    const next = batch({ id: 'batch-2', signing_target: 'payment', order_count: 1, created_at: new Date().toISOString() })
    signings.push(next)
    Object.assign(held, { status: 'submitted', batch_id: next.id })
    return { data: { ok: true, batch: { ...next }, orders: [{ ...held }] } }
  })

  const atTheBank: Record<string, ProviderPaymentState> = { 'pay-1': RCVD }
  let answered = false
  /** The first answer to `call` is the late one. */
  const late = async (call: typeof during): Promise<boolean> => {
    if (answered || call !== during) return false
    answered = true
    await pollPaymentSigning(ctx, { batchId: 'batch-1', signer: SIGNER })
    expect(await startPaymentSigning(ctx, { orderIds: ['o1'], method: 'qr', signer: SIGNER })).toMatchObject({ ok: true, data: { batch_id: 'batch-2' } })
    return true
  }
  let asked = false
  registerPaymentInitiationProvider(
    fakeProvider({
      createPayment: vi.fn().mockImplementation(async () => {
        atTheBank['pay-2'] = RCVD
        return { ...RCVD, providerPaymentId: 'pay-2', product: 'swedish-giro' }
      }),
      cancelPayment: vi.fn().mockImplementation(async (_, id: string) => {
        const first = !asked
        asked = true
        if (first && cancelAnswer.outcome !== 'cancelled') return cancelAnswer
        atTheBank[id] = CANC
        await late('cancelPayment')
        return { outcome: 'cancelled', providerStatus: 'CANC' }
      }),
      getPaymentState: vi.fn().mockImplementation(async (_, id: string) => {
        await late('getPaymentState')
        return atTheBank[id]
      }),
      startSigning: vi.fn().mockResolvedValue({
        providerAuthorisationId: 'auth-2',
        method: 'qr',
        state: 'pending',
        challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.2', qrImage: null, redirectUrl: null },
        failureCode: null,
      }),
      pollSigning: vi.fn().mockImplementation(async (_party, _target, authorisation: string) =>
        authorisation === 'auth-1' ? { state: 'failed', challenge: null, failureCode: 'SIGNING_SESSION_EXPIRED' } : { state: 'finalised', challenge: null, failureCode: null },
      ),
    }),
  )
  return { held, atTheBank }
}

describe('a bank answer about a payment that was made anew meanwhile', () => {
  it.each([
    ['the bank confirms Avbryt', 'cancelPayment', undefined, () => cancelPaymentOrder(ctx, { orderId: 'o1' })],
    ['the bank does not confirm Avbryt, and reads cancelled', 'getPaymentState', { outcome: 'not_cancelled', providerStatus: null }, () => cancelPaymentOrder(ctx, { orderId: 'o1' })],
    ['the status sync reads cancelled', 'getPaymentState', undefined, () => syncPaymentOrderStatuses(db.supabase as never, log as never)],
  ] as const)('leaves the new payment alone, to be signed: %s', async (_, during, cancelAnswer, ask) => {
    const { held, atTheBank } = lateAnswer(during, cancelAnswer)

    await ask()

    expect(atTheBank).toEqual({ 'pay-1': CANC, 'pay-2': RCVD })
    expect(held).toMatchObject({ status: 'awaiting_signature', batch_id: 'batch-2', provider_payment_id: 'pay-2', cancelled_at: null })

    atTheBank['pay-2'] = ACSP
    expect(await pollPaymentSigning(ctx, { batchId: 'batch-2', signer: SIGNER })).toMatchObject({ ok: true, data: { status: 'signed' } })
    expect(held).toMatchObject({ status: 'accepted', provider_status: 'ACSP' })
  })
})
