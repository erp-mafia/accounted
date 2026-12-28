import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { ResponseMetaSchema, zodToJsonSchema } from '@/lib/api/v1/registry'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { formatCurrency } from '@/lib/utils'
import {
  BANK_PAYMENT_CHECK_FAILED_WARNING,
  bankHeldPaymentWarning,
  checkBankHeldPayments,
  findBankHeldPayments,
  findSignedBankPayment,
  NOT_FOUND_BANK_PAYMENT_WARNING,
  signedBankPaymentDetails,
  SIGNED_BANK_PAYMENT_WARNING,
  UNSIGNED_BANK_PAYMENT_WARNING,
  type BankHeldPayment,
} from '../signed-payment'
import { isOpenPaymentOrder, PAYMENT_ORDER_STATUSES, SIGNED_PAYMENT_ORDER_STATUSES } from '../status'

const { supabase, setTable, reset, findCall, findCalls } = createTableMockSupabase()
const client = supabase as unknown as SupabaseClient

beforeEach(() => reset())

describe('SI_BANK_PAYMENT_UNDER_WAY', () => {
  // A verifikat booked from the order's own bank row is refused on the link, and
  // by then the bank refuses a cancel: the text must name what still works.
  it('names the way out once the money has left, not only the cancel', () => {
    const entry = getErrorEntry('SI_BANK_PAYMENT_UNDER_WAY')
    expect(entry?.message_sv).toContain('koppla bankraden till fakturan')
    expect(entry?.message_en).toContain('match the bank row to the invoice')
    expect(entry?.remediation?.description).toContain('storno_existing')
    // One the bank does not find is not stopped by a cancel.
    expect(entry?.remediation?.description).toContain('details.not_found_at_bank')
  })
})

describe('findSignedBankPayment (crm#1243)', () => {
  it('asks for the invoice\'s orders that the bank holds, inside the company', async () => {
    setTable('payment_orders', { data: [] })

    expect(await findSignedBankPayment(client, 'company-1', 'si-1')).toBeNull()

    expect(findCalls('payment_orders', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['supplier_invoice_id', 'si-1'],
    ])
    expect(findCall('payment_orders', 'in')).toEqual(['status', ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']])
  })

  it.each([
    { name: 'unsigned at the bank', over: {}, found: false },
    { name: 'one the bank does not find, unsigned as far as we know', over: { provider_not_found_at: '2026-10-29T10:00:00Z' }, found: true },
    { name: 'one the bank does not find, seen in the online bank since: it is there, and goes out', over: { provider_not_found_at: '2026-10-29T10:00:00Z', seen_at_bank_at: '2026-10-30T08:00:00Z' }, found: true },
    { name: 'one the bank finds again', over: { provider_not_found_at: '2026-10-29T10:00:00Z', provider_status_at: '2026-10-29T11:00:00Z' }, found: false },
  ])('$name: it will pay the invoice, $found', async ({ over, found }) => {
    setTable('payment_orders', {
      data: [{ id: 'order-1', status: 'submitted', requested_execution_date: '2026-10-30', provider_payment_id: 'pay-1', provider_status_at: '2026-10-28T10:00:00Z', provider_not_found_at: null, seen_at_bank_at: null, ...over }],
    })
    expect((await findSignedBankPayment(client, 'company-1', 'si-1'))?.id ?? null).toBe(found ? 'order-1' : null)
  })

  it('takes an unsigned one for signed when another payment of its signing was signed, or is one the bank does not find', async () => {
    const own = { id: 'order-1', status: 'submitted', batch_id: 'batch-1', requested_execution_date: '2026-10-30', provider_payment_id: 'pay-1', provider_status_at: '2026-10-29T12:00:00Z', provider_not_found_at: null }
    const lost = { id: 'order-2', batch_id: 'batch-1', status: 'accepted', provider_payment_id: 'pay-2', provider_status_at: '2026-10-28T10:00:00Z', provider_not_found_at: '2026-10-29T10:00:00Z' }
    const found = async (others: TableMockResult) => {
      setTable('payment_orders', [{ data: [own] }, others])
      return findSignedBankPayment(client, 'company-1', 'si-1')
    }

    // The bank still finds this one, so a cancel stops it.
    expect(await found({ data: [lost] })).toEqual({ id: 'order-1', status: 'submitted', requested_execution_date: '2026-10-30', not_found_at_bank: false })
    expect(await found({ data: [{ ...lost, batch_id: 'batch-2' }] })).toBeNull()
    expect(await found({ data: [{ ...lost, provider_status_at: '2026-10-29T11:00:00Z' }] })).toBeNull()
    expect(await found({ data: [{ ...lost, provider_not_found_at: null, signed_at: '2026-10-28T09:00:00Z' }] })).toMatchObject({ id: 'order-1' })
    await expect(found({ data: null, error: { message: 'boom' } })).rejects.toMatchObject({ message: 'boom' })
  })

  it('answers the newest such order', async () => {
    setTable('payment_orders', { data: [{ id: 'order-1', status: 'accepted', requested_execution_date: '2026-10-30' }] })

    const found = await findSignedBankPayment(client, 'company-1', 'si-1')

    expect(found).toEqual({ id: 'order-1', status: 'accepted', requested_execution_date: '2026-10-30', not_found_at_bank: false })
    expect(findCall('payment_orders', 'order')).toEqual(['created_at', { ascending: false }])
    expect(signedBankPaymentDetails(found!)).toEqual({
      payment_order_id: 'order-1',
      payment_order_status: 'accepted',
      requested_execution_date: '2026-10-30',
      not_found_at_bank: false,
    })
  })

  it('throws when the orders cannot be read: a guard never passes on a failed read', async () => {
    setTable('payment_orders', { data: null, error: { message: 'boom' } })
    await expect(findSignedBankPayment(client, 'company-1', 'si-1')).rejects.toEqual({ message: 'boom' })
  })
})

describe('SIGNED_PAYMENT_ORDER_STATUSES', () => {
  it('is the open states the bank pays without anyone acting again', () => {
    for (const status of PAYMENT_ORDER_STATUSES) {
      const expected = status === 'awaiting_signature' || status === 'awaiting_second_signer' || status === 'accepted'
      expect(SIGNED_PAYMENT_ORDER_STATUSES.has(status)).toBe(expected)
    }
  })

  it('is a subset of the open orders: a failed, rejected or cancelled order never refuses a payment', () => {
    for (const status of SIGNED_PAYMENT_ORDER_STATUSES) {
      expect(isOpenPaymentOrder({ status, supplier_invoice_payment_id: null })).toBe(true)
    }
    for (const status of ['failed', 'rejected', 'cancelled', 'executed', 'draft', 'approved', 'submitted'] as const) {
      expect(SIGNED_PAYMENT_ORDER_STATUSES.has(status)).toBe(false)
    }
  })
})

/**
 * The statuses cancel_open_payment_orders_for_closed_invoice leaves to the
 * bank when an invoice closes: it records invoice_closed on them and cancels
 * none (migration 20261010090000, section 7).
 */
function statusesTheTriggerLeavesToTheBank(): string[] {
  const sql = readFileSync(join(process.cwd(), 'supabase/migrations/20261010090000_payment_orders.sql'), 'utf8')
  const fn = sql.slice(
    sql.indexOf('FUNCTION public.cancel_open_payment_orders_for_closed_invoice()'),
    sql.indexOf('CREATE TRIGGER cancel_open_payment_orders_for_closed_invoice'),
  )
  const recorded = fn.slice(fn.indexOf("'invoice_closed'")).match(/po\.status IN \(([^)]*)\)/)
  expect(recorded).not.toBeNull()
  return [...recorded![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]!)
}

const ORDER_ROW = {
  id: 'order-1',
  supplier_invoice_id: 'si-1',
  status: 'accepted',
  requested_execution_date: '2026-12-01',
  amount: 12500,
  currency: 'SEK',
  payee_name: 'Leverantören AB',
  supplier_invoice: { supplier_invoice_number: 'F-1001' },
}

const SIGNED: BankHeldPayment = {
  supplier_invoice_id: 'si-1',
  supplier_invoice_number: 'F-1001',
  payment_order_id: 'order-1',
  status: 'accepted',
  signed: true,
  bank_confirming: false,
  not_found_at_bank: false,
  requested_execution_date: '2026-12-01',
  amount: 12500,
  currency: 'SEK',
  payee_name: 'Leverantören AB',
}
const UNSIGNED: BankHeldPayment = { ...SIGNED, status: 'submitted', signed: false }
const LOST: BankHeldPayment = { ...SIGNED, not_found_at_bank: true }
const LOST_UNSIGNED: BankHeldPayment = { ...UNSIGNED, not_found_at_bank: true }

describe('findBankHeldPayments', () => {
  it('asks for the orders the bank holds, inside the company: the statuses the closed-invoice trigger leaves to the bank', async () => {
    setTable('payment_orders', { data: [] })

    expect(await findBankHeldPayments(client, 'company-1', ['si-1', 'si-2', 'si-1'])).toEqual(new Map())

    expect(findCalls('payment_orders', 'eq')).toEqual([['company_id', 'company-1']])
    expect(findCalls('payment_orders', 'in')).toEqual([
      ['supplier_invoice_id', ['si-1', 'si-2']],
      ['status', statusesTheTriggerLeavesToTheBank()],
    ])
    // Unsigned at the bank, or signed (or being signed): never a draft, an approved or a closed order.
    expect(statusesTheTriggerLeavesToTheBank()).toEqual(['submitted', ...SIGNED_PAYMENT_ORDER_STATUSES])
  })

  it('reads nothing for no invoices', async () => {
    expect(await findBankHeldPayments(client, 'company-1', [])).toEqual(new Map())
    expect(findCall('payment_orders', 'select')).toBeUndefined()
  })

  it('answers each order by its invoice: signed or not, its day, amount and payee', async () => {
    setTable('payment_orders', {
      data: [
        ORDER_ROW,
        { ...ORDER_ROW, id: 'order-2', supplier_invoice_id: 'si-2', status: 'submitted', amount: '400.50', supplier_invoice: [{ supplier_invoice_number: null }] },
      ],
    })

    const held = await findBankHeldPayments(client, 'company-1', ['si-1', 'si-2'])

    expect(held.get('si-1')).toEqual(SIGNED)
    expect(held.get('si-2')).toEqual({
      ...UNSIGNED,
      supplier_invoice_id: 'si-2',
      supplier_invoice_number: null,
      payment_order_id: 'order-2',
      amount: 400.5,
    })
  })

  it('answers whether the bank finds it: its 404 is newer than its last answer', async () => {
    const lost = { provider_payment_id: 'pay-1', provider_status_at: '2026-11-28T08:00:00Z', provider_not_found_at: '2026-11-28T09:00:00Z' }
    setTable('payment_orders', {
      data: [
        { ...ORDER_ROW, ...lost },
        { ...ORDER_ROW, ...lost, id: 'order-2', supplier_invoice_id: 'si-2', provider_status_at: '2026-11-28T10:00:00Z' },
      ],
    })

    const held = await findBankHeldPayments(client, 'company-1', ['si-1', 'si-2'])

    expect(held.get('si-1')).toEqual(LOST)
    expect(held.get('si-2')?.not_found_at_bank).toBe(false)
    const [columns] = findCall('payment_orders', 'select') as [string]
    for (const column of ['provider_payment_id', 'provider_status_at', 'provider_not_found_at']) expect(columns).toContain(column)
  })

  it('answers whether its BankID finished while the bank still has to confirm it: it has every signature', async () => {
    const row = { ...ORDER_ROW, status: 'awaiting_signature', outcome_unknown_at: null }
    setTable('payment_orders', {
      data: [
        { ...row, signing: { status: 'signed' } },
        { ...row, id: 'order-2', supplier_invoice_id: 'si-2', signing: { status: 'awaiting_signature' } },
      ],
    })

    const held = await findBankHeldPayments(client, 'company-1', ['si-1', 'si-2'])

    expect([held.get('si-1')?.bank_confirming, held.get('si-2')?.bank_confirming]).toEqual([true, false])
    const [columns] = findCall('payment_orders', 'select') as [string]
    for (const column of ['outcome_unknown_at', 'signing:payment_order_batches!fk_payment_orders_batch(status)']) expect(columns).toContain(column)
  })

  it('answers an unsigned one as signed while the bank does not find another payment of its signing', async () => {
    const row = { ...ORDER_ROW, status: 'submitted', batch_id: 'batch-1', provider_payment_id: 'pay-1', provider_status_at: '2026-11-28T10:00:00Z', provider_not_found_at: null }
    setTable('payment_orders', [
      { data: [row, { ...row, id: 'order-2', supplier_invoice_id: 'si-2', batch_id: 'batch-2' }] },
      { data: [{ batch_id: 'batch-1', status: 'accepted', provider_payment_id: 'pay-2', provider_status_at: '2026-11-28T08:00:00Z', provider_not_found_at: '2026-11-28T09:00:00Z' }] },
    ])

    const held = await findBankHeldPayments(client, 'company-1', ['si-1', 'si-2'])

    expect([held.get('si-1')?.signed, held.get('si-1')?.not_found_at_bank]).toEqual([true, false])
    expect(held.get('si-2')?.signed).toBe(false)
  })

  it('answers the signed order when an invoice has two: it is the one that still executes', async () => {
    setTable('payment_orders', {
      data: [{ ...ORDER_ROW, id: 'order-new', status: 'submitted' }, ORDER_ROW, { ...ORDER_ROW, id: 'order-old', status: 'awaiting_second_signer' }],
    })

    expect((await findBankHeldPayments(client, 'company-1', ['si-1'])).get('si-1')?.payment_order_id).toBe('order-1')
  })

  it('reads in slices of ID_READ_CHUNK ids: a long id list overruns the gateway', async () => {
    setTable('payment_orders', { data: [] })
    const ids = Array.from({ length: ID_READ_CHUNK + 1 }, (_, i) => `si-${i}`)

    await findBankHeldPayments(client, 'company-1', ids)

    const slices = findCalls('payment_orders', 'in').filter(([column]) => column === 'supplier_invoice_id')
    expect(slices.map(([, slice]) => (slice as string[]).length)).toEqual([ID_READ_CHUNK, 1])
  })

  it('throws when the orders cannot be read: a read that did not run never answers none', async () => {
    setTable('payment_orders', { data: null, error: { message: 'boom' } })
    await expect(findBankHeldPayments(client, 'company-1', ['si-1'])).rejects.toEqual({ message: 'boom' })
  })
})

describe('bankHeldPaymentWarning', () => {
  it('a signed payment beside a bank row: its amount and day, and both ways out', () => {
    const warning = bankHeldPaymentWarning(SIGNED, 'bank_row')

    expect(warning.code).toBe(SIGNED_BANK_PAYMENT_WARNING)
    // Is or may be signed, in the refusal's words (SI_BANK_PAYMENT_UNDER_WAY):
    // one in a BankID, or one the bank says is not signed, is not known to be.
    expect(warning.message_sv).toBe(
      `Leverantörsfaktura F-1001 har en betalning på ${formatCurrency(12500, 'SEK')} via banken som är eller kan vara signerad, med betalningsdag 2026-12-01. ` +
        'Är den här bankraden inte den betalningen betalar banken ändå: avbryt betalningen under Betalningar eller i banken, eller välj en annan rad.',
    )
    expect(warning.message_en).toBe(
      `Supplier invoice F-1001 has a bank payment of ${formatCurrency(12500, 'SEK')} that is or may be signed, with payment date 2026-12-01. ` +
        'If this bank row is not that payment, the bank pays anyway: cancel the payment under Payments or in the bank, or pick another row.',
    )
    expect(getErrorEntry('SI_BANK_PAYMENT_UNDER_WAY')?.message_sv).toContain('är eller kan vara signerad')
    expect(getErrorEntry('SI_BANK_PAYMENT_UNDER_WAY')?.message_en).toContain('is or may be signed')
  })

  it('names the order and its invoice, so a client can cancel it (POST /payment-orders/{id}/cancel)', () => {
    for (const payment of [SIGNED, UNSIGNED, LOST, LOST_UNSIGNED]) {
      for (const via of ['bank_row', 'other'] as const) {
        expect(bankHeldPaymentWarning(payment, via)).toMatchObject({ payment_order_id: 'order-1', supplier_invoice_id: 'si-1' })
      }
    }
  })

  it('carries only fields the published warning schema declares, so a client validating against openapi.json accepts it', () => {
    const meta = zodToJsonSchema(ResponseMetaSchema) as { properties: { warnings: { items: { properties: Record<string, unknown> } } } }
    const declared = Object.keys(meta.properties.warnings.items.properties)
    for (const payment of [SIGNED, UNSIGNED, LOST, LOST_UNSIGNED]) {
      for (const via of ['bank_row', 'other'] as const) {
        for (const field of Object.keys(bankHeldPaymentWarning(payment, via))) expect(declared).toContain(field)
      }
    }
  })

  it('a signed payment beside a payment registered by hand, a verifikat or a credit: cancel it first, or match its debit', () => {
    const warning = bankHeldPaymentWarning(SIGNED, 'other')

    expect(warning.code).toBe(SIGNED_BANK_PAYMENT_WARNING)
    expect(warning.message_sv).toContain('med betalningsdag 2026-12-01. Banken genomför den ändå: avbryt den under Betalningar först')
    expect(warning.message_en).toContain('with payment date 2026-12-01. The bank makes it anyway: cancel it under Payments first')
  })

  it('an unsigned payment: no money leaves, and the bank is asked to cancel it, whatever the way', () => {
    for (const via of ['bank_row', 'other'] as const) {
      const warning = bankHeldPaymentWarning(UNSIGNED, via)
      expect(warning.code).toBe(UNSIGNED_BANK_PAYMENT_WARNING)
      expect(warning.message_sv).toBe(
        `Leverantörsfaktura F-1001 har en osignerad betalning på ${formatCurrency(12500, 'SEK')} hos banken. ` +
          'Utan signering går inga pengar, och banken ombeds sedan att avbryta den.',
      )
      expect(warning.message_en).toContain('No money leaves without a signature, and the bank is then asked to cancel it.')
      expect(warning.message_sv).not.toContain('betalningsdag')
    }
  })

  it('a payment the bank does not find: it probably goes out anyway, and a person looks in the online bank', () => {
    const beside = bankHeldPaymentWarning(LOST, 'bank_row')
    expect(beside.code).toBe(NOT_FOUND_BANK_PAYMENT_WARNING)
    expect(beside.message_sv).toBe(
      `Leverantörsfaktura F-1001 har en betalning på ${formatCurrency(12500, 'SEK')} som banken inte hittar, med betalningsdag 2026-12-01. Den går troligen ut ändå. ` +
        'Är den här bankraden inte den betalningen: kolla i internetbanken och svara under Betalningar, Hantera.',
    )
    expect(beside.message_en).toBe(
      `Supplier invoice F-1001 has a payment of ${formatCurrency(12500, 'SEK')} that the bank cannot find, with payment date 2026-12-01. It will probably go out anyway. ` +
        'If this bank row is not that payment, look in the online bank and answer under Payments, Settle.',
    )
    // Never told to cancel it: the bank does not find it to cancel.
    for (const payment of [LOST, LOST_UNSIGNED]) {
      const other = bankHeldPaymentWarning(payment, 'other')
      expect(other.code).toBe(NOT_FOUND_BANK_PAYMENT_WARNING)
      expect(other.message_sv).not.toContain('avbryt')
      expect(other.message_en).not.toContain('cancel it')
      expect(other.message_sv).toContain('Kolla i internetbanken och svara under Betalningar, Hantera.')
    }
    // Nobody knows that one of these has every signature.
    for (const payment of [LOST_UNSIGNED, { ...LOST, status: 'awaiting_second_signer' as const }, { ...LOST, status: 'awaiting_signature' as const }]) {
      expect(bankHeldPaymentWarning(payment, 'other').message_sv).toContain('Är den signerad går den troligen ut ändå.')
      expect(bankHeldPaymentWarning(payment, 'other').message_en).toContain('If it was signed, it will probably go out anyway.')
    }
    // Its BankID finished, so it does have them.
    const confirming = { ...LOST, status: 'awaiting_signature' as const, bank_confirming: true }
    expect(bankHeldPaymentWarning(confirming, 'other').message_sv).toContain('med betalningsdag 2026-12-01. Den går troligen ut ändå.')
    expect(bankHeldPaymentWarning(confirming, 'other').message_en).toContain('with payment date 2026-12-01. It will probably go out anyway.')
  })

  it('names an invoice without a number as the invoice', () => {
    const warning = bankHeldPaymentWarning({ ...SIGNED, supplier_invoice_number: '  ' }, 'bank_row')
    expect(warning.message_sv.startsWith('Fakturan har en betalning på')).toBe(true)
    expect(warning.message_en.startsWith('The invoice has a bank payment of')).toBe(true)
  })

  it('writes no en or em dash in either language', () => {
    for (const payment of [SIGNED, UNSIGNED, LOST, LOST_UNSIGNED]) {
      for (const via of ['bank_row', 'other'] as const) {
        const { message_sv, message_en } = bankHeldPaymentWarning(payment, via)
        expect(`${message_sv} ${message_en}`).not.toMatch(/[\u2013\u2014]/)
      }
    }
  })
})

describe('checkBankHeldPayments', () => {
  it('says nothing when the bank holds no payment for the invoices', async () => {
    setTable('payment_orders', { data: [] })

    expect(await checkBankHeldPayments(client, 'company-1', ['si-1'], 'bank_row')).toEqual({
      payments: [],
      warnings: [],
      failed: false,
    })
  })

  it('one warning per payment, in the order the invoices were given', async () => {
    setTable('payment_orders', {
      data: [ORDER_ROW, { ...ORDER_ROW, id: 'order-2', supplier_invoice_id: 'si-2', status: 'submitted' }],
    })

    const check = await checkBankHeldPayments(client, 'company-1', ['si-2', 'si-3', 'si-1'], 'bank_row')

    expect(check.failed).toBe(false)
    expect(check.payments.map((p) => p.payment_order_id)).toEqual(['order-2', 'order-1'])
    expect(check.warnings).toEqual([bankHeldPaymentWarning(check.payments[0]!, 'bank_row'), bankHeldPaymentWarning(SIGNED, 'bank_row')])
    expect(check.warnings.map((w) => w.code)).toEqual([UNSIGNED_BANK_PAYMENT_WARNING, SIGNED_BANK_PAYMENT_WARNING])
  })

  it('a failed read is a warning of its own, never a clean check, and nothing is refused', async () => {
    setTable('payment_orders', { data: null, error: { message: 'boom' } })

    const check = await checkBankHeldPayments(client, 'company-1', ['si-1'], 'other')

    expect(check.failed).toBe(true)
    expect(check.error).toEqual({ message: 'boom' })
    expect(check.payments).toEqual([])
    expect(check.warnings).toHaveLength(1)
    expect(check.warnings[0]).toMatchObject({ code: BANK_PAYMENT_CHECK_FAILED_WARNING })
    expect(check.warnings[0]!.message_sv).toContain('Betalningar')
    expect(check.warnings[0]!.message_en).toContain('Payments')
    // About no order and no invoice in particular.
    expect(check.warnings[0]).not.toHaveProperty('payment_order_id')
    expect(check.warnings[0]).not.toHaveProperty('supplier_invoice_id')
  })

})
