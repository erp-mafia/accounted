import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase } from '@/tests/helpers'
import {
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))

import { preparePaymentOrders } from '../prepare'
import { agentMayApprove, approvePaymentOrders, unapprovePaymentOrders } from '../lifecycle'
import { rowsTable } from './fixtures'

const COMPANY = 'company-1'
const ACCOUNT = {
  id: 'acct-1',
  iban: 'SE3550000000054910000003',
  currency: 'SEK',
  name: 'Företagskonto',
  enabled: true,
  bank_connection: { bank_name: 'SEB', affiliated_aspsp_id: null, psu_type: 'business' },
}

function invoice(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    supplier_id: 'sup-1',
    status: 'approved',
    approved_at: '2026-09-29T08:00:00Z',
    due_date: '2026-10-20',
    remaining_amount: 737.5,
    currency: 'SEK',
    is_credit_note: false,
    payment_reference: '4400112233',
    supplier_invoice_number: `F-${id}`,
    payee_bankgiro: null,
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    ...overrides,
  }
}

const SUPPLIER = { id: 'sup-1', name: 'Derome Bygg AB', bankgiro: '5050-1055', plusgiro: null, bank_account: null, clearing_number: null, account_number: null }

const provider = { id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider(provider)
  db = createTableMockSupabase({
    cash_accounts: { data: ACCOUNT },
    suppliers: { data: [SUPPLIER] },
    supplier_payment_batch_items: { data: [] },
    payment_orders: { data: [] },
    payment_order_events: { data: null },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }
})

describe('preparePaymentOrders: a payment abroad', () => {
  const ABROAD_CARD = {
    ...SUPPLIER,
    id: 'sup-2',
    name: 'Beispiel GmbH',
    bankgiro: null,
    iban: 'DE89370400440532013000',
    bic: 'COBADEFFXXX',
    bank_name: 'Commerzbank',
    address_line1: 'Hauptstrasse 1',
    address_line2: null,
    postal_code: '10115',
    city: 'Berlin',
    country: 'DE',
  }
  const eur = invoice('e', { supplier_id: 'sup-2', currency: 'EUR', remaining_amount: 130, exchange_rate: 11.3, payment_reference: 'RF18539007547034' })

  it('drafts an invoice in another currency to the IBAN abroad where the pilot names the company', async () => {
    vi.stubEnv('OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS', COMPANY)
    db.setTable('suppliers', { data: [ABROAD_CARD] })
    db.setTable('supplier_invoices', { data: [eur] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-e', supplier_invoice_id: 'e' }] } })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['e'], cashAccountId: 'acct-1', today: '2026-09-30' })

    expect(result.ok).toBe(true)
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders[0]).toMatchObject({
      supplier_invoice_id: 'e',
      amount: 130,
      currency: 'EUR',
      payee_type: 'iban',
      payee_iban: 'DE89370400440532013000',
      payee_bic: 'COBADEFFXXX',
      payee_bankgiro: null,
      payee_source: 'supplier',
      reference_type: 'message',
      reference: 'RF18539007547034',
    })
    vi.unstubAllEnvs()
  })

  it('states no total in the dry run when a payment abroad sits beside kronor ones, and the total in one currency', async () => {
    vi.stubEnv('OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS', COMPANY)
    db.setTable('suppliers', { data: [SUPPLIER, ABROAD_CARD] })
    const dryRun = async (invoices: Array<ReturnType<typeof invoice>>) => {
      db.setTable('supplier_invoices', { data: invoices })
      const result = await preparePaymentOrders(ctx, {
        supplierInvoiceIds: invoices.map((row) => row.id),
        cashAccountId: 'acct-1',
        today: '2026-09-30',
        dryRun: true,
      })
      if (!result.ok || !result.dryRun) throw new Error(`unexpected: ${JSON.stringify(result)}`)
      return result.preview as { lines: Array<{ supplier_invoice_id: string; amount: number; currency: string }>; total_amount: number | null; currency: string }
    }

    // 737.50 kr and 130 EUR: 867.50 is an amount in neither currency.
    const mixed = await dryRun([invoice('a'), eur])
    expect(mixed.lines.map((line) => [line.supplier_invoice_id, line.amount, line.currency])).toEqual([
      ['a', 737.5, 'SEK'],
      ['e', 130, 'EUR'],
    ])
    expect(mixed.total_amount).toBeNull()

    expect(await dryRun([invoice('a'), invoice('b', { remaining_amount: 1200.25 })])).toMatchObject({ total_amount: 1937.75, currency: 'SEK' })
    const second = invoice('f', { supplier_id: 'sup-2', currency: 'EUR', remaining_amount: 70.1, exchange_rate: 11.3, payment_reference: 'RF18539007547034' })
    expect(await dryRun([eur, second])).toMatchObject({
      total_amount: 200.1,
      currency: 'EUR',
    })
    vi.unstubAllEnvs()
  })

  it('leaves it foreign_currency outside the pilot', async () => {
    vi.stubEnv('OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS', '')
    db.setTable('suppliers', { data: [ABROAD_CARD] })
    db.setTable('supplier_invoices', { data: [eur] })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['e'], cashAccountId: 'acct-1', today: '2026-09-30' })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE', details: { skipped: [{ supplier_invoice_id: 'e', reason: 'foreign_currency' }] } })
    vi.unstubAllEnvs()
  })
})

describe('preparePaymentOrders', () => {
  it('builds one draft per payable invoice with the payment-file rules and skips the rest', async () => {
    db.setTable('supplier_invoices', {
      data: [invoice('a'), invoice('b', { is_credit_note: true, status: 'credited' }), invoice('c', { currency: 'EUR' })],
    })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a' }] } })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b', 'c', 'missing'], cashAccountId: 'acct-1', today: '2026-09-30' })

    expect(result.ok).toBe(true)
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([
      { supplier_invoice_id: 'b', reason: 'credit_note' },
      { supplier_invoice_id: 'c', reason: 'foreign_currency' },
      { supplier_invoice_id: 'missing', reason: 'not_found' },
    ])
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>>; p_user_id: string }]
    expect(args.p_user_id).toBe('user-1')
    expect(args.p_orders).toHaveLength(1)
    expect(args.p_orders[0]).toMatchObject({
      supplier_invoice_id: 'a',
      amount: 737.5,
      requested_execution_date: '2026-10-20',
      debtor_snapshot: { iban: 'SE3550000000054910000003', bic: 'ESSESESS', bank_name: 'SEB', affiliated_aspsp_id: null, psu_type: 'business' },
      payee_type: 'bankgiro',
      payee_bankgiro: '50501055',
      payee_source: 'supplier',
      reference_type: 'ocr',
      reference: '4400112233',
    })
    // The database derives the check; the caller never sends one.
    expect(args.p_orders[0]).not.toHaveProperty('payee_check')
  })

  it('leaves out an invoice due further ahead than the bank takes, and refuses such a day asked for all of them', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a'), invoice('far', { due_date: '2027-10-15' })] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a' }] } })
    const ask = (executionDate?: string) => preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'far'], cashAccountId: 'acct-1', today: '2026-09-30', executionDate })

    expect(await ask('2027-10-15')).toEqual({
      ok: false,
      code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
      details: { execution_date: '2027-10-15', latest_execution_date: '2027-09-30' },
    })
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()

    const result = await ask()
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([{ supplier_invoice_id: 'far', reason: 'payment_date_too_far_ahead' }])
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders.map((o) => o.supplier_invoice_id)).toEqual(['a'])
  })

  it('leaves out an invoice the attest policy still waits on, and keeps the attested one (attest_required)', async () => {
    db.setTable('company_attest_policies', { data: { company_id: COMPANY, enabled: true, threshold_amount: 500, mode: 'any', attesters: ['anna'], preparer_may_attest: false, updated_by: null, updated_at: null } })
    db.setTable('company_settings', { data: { accounting_method: 'accrual' } })
    db.setTable('supplier_invoices', {
      data: [
        invoice('a', { status: 'registered', approved_at: null, user_id: 'user-1', total: 737.5 }),
        invoice('b', { user_id: 'user-1', total: 737.5 }),
        invoice('c', { status: 'registered', approved_at: null, user_id: 'user-1', total: 100, remaining_amount: 100 }),
      ],
    })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-b', supplier_invoice_id: 'b' }] } })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b', 'c'], cashAccountId: 'acct-1', today: '2026-09-30' })

    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([{ supplier_invoice_id: 'a', reason: 'attest_required' }])
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders.map((o) => o.supplier_invoice_id)).toEqual(['b', 'c'])
    // Below the threshold attest is not required: today's warning stays.
    expect(result.data.warnings).toContainEqual({ supplier_invoice_id: 'c', code: 'unattested' })
  })

  it('leaves out an invoice whose payment the books already hold, and stops when they cannot be read', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { paid_amount: 0, payment_journal_entry_id: null }), invoice('b')] })
    db.setTable('journal_entries', { data: [{ id: 'je-1', source_id: 'a', source_type: 'supplier_invoice_paid', voucher_series: 'A', voucher_number: 7 }] })
    db.setTable('supplier_invoice_payments', { data: [] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-b', supplier_invoice_id: 'b' }] } })
    const ask = () => preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b'], cashAccountId: 'acct-1', today: '2026-09-30' })

    const result = await ask()
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([{ supplier_invoice_id: 'a', reason: 'payment_already_booked' }])
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders.map((o) => o.supplier_invoice_id)).toEqual(['b'])

    db.setTable('journal_entries', { data: null, error: { message: 'timeout' } })
    await expect(ask()).rejects.toThrow()
  })

  it('stops when the attest policy cannot be read: it never reads as no policy', async () => {
    const failed = { message: 'policy read failed' }
    db.setTable('company_attest_policies', { data: null, error: failed })
    db.setTable('supplier_invoices', { data: [invoice('a', { status: 'registered', approved_at: null, user_id: 'user-1', total: 737.5 })] })

    await expect(preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })).rejects.toBe(failed)
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
  })

  it('with the policy off, an unattested invoice is paid, and nothing warns: there is no attest step', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { status: 'registered', approved_at: null, user_id: 'user-1', total: 737.5 })] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a' }] } })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })

    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([])
    expect(result.data.warnings.filter((w) => w.code === 'unattested')).toEqual([])
  })

  // crm#1141: kontantmetoden has no attest step, so Betala via banken warned
  // "Ej attesterad" on every one of its invoices.
  it('kontantmetoden: an unattested invoice is paid without the unattested warning, in the drafts and the dry run', async () => {
    db.setTable('company_settings', { data: { accounting_method: 'cash' } })
    db.setTable('supplier_invoices', { data: [invoice('a', { status: 'registered', approved_at: null, user_id: 'user-1', total: 737.5 })] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a' }] } })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([])
    expect(result.data.warnings.filter((w) => w.code === 'unattested')).toEqual([])

    const dry = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30', dryRun: true })
    if (!dry.ok || !dry.dryRun) throw new Error('unexpected')
    const lines = (dry.preview as { lines: Array<{ supplier_invoice_id: string; warnings: string[] }> }).lines
    expect(lines.map((l) => [l.supplier_invoice_id, l.warnings])).toEqual([['a', []]])
  })

  // Below the policy's threshold the invoice is paid, but the company attests.
  it('faktureringsmetoden with the attest policy on: the dry run line still says unattested', async () => {
    db.setTable('company_settings', { data: { accounting_method: 'accrual' } })
    db.setTable('company_attest_policies', { data: { company_id: COMPANY, enabled: true, threshold_amount: 5000, mode: 'any', attesters: ['anna'], preparer_may_attest: false, updated_by: null, updated_at: null } })
    db.setTable('supplier_invoices', { data: [invoice('a', { status: 'registered', approved_at: null, user_id: 'user-1', total: 737.5 })] })

    const dry = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30', dryRun: true })
    if (!dry.ok || !dry.dryRun) throw new Error('unexpected')
    const lines = (dry.preview as { lines: Array<{ supplier_invoice_id: string; warnings: string[] }> }).lines
    expect(lines.map((l) => [l.supplier_invoice_id, l.warnings])).toEqual([['a', ['unattested']]])
  })

  it('warns from what the database decided: a changed account names the other one, a new one asks for a check', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { payee_bankgiro: '5402-0102' }), invoice('b')] })
    // A person confirmed the invoice's account for the supplier; the card still pays the old one.
    db.setTable('supplier_payee_confirmations', {
      data: [{ supplier_id: 'sup-1', payee_key: 'bankgiro:54020102', decision: 'confirmed', decided_at: '2026-09-29T10:00:00Z' }],
    })
    db.setTable('rpc:create_payment_orders', {
      data: {
        ok: true,
        orders: [
          { id: 'order-a', supplier_invoice_id: 'a', payee_check: 'changed' },
          { id: 'order-b', supplier_invoice_id: 'b', payee_check: 'new' },
        ],
      },
    })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b'], cashAccountId: 'acct-1', today: '2026-09-30' })

    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.warnings).toContainEqual({ supplier_invoice_id: 'a', code: 'payee_changed', alternative_payee: 'BG 5402-0102' })
    expect(result.data.warnings).toContainEqual({ supplier_invoice_id: 'b', code: 'payee_new' })
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    // The card is paid unless a person chose the invoice's account.
    expect(args.p_orders[0]).toMatchObject({ payee_bankgiro: '50501055', payee_source: 'supplier' })
  })

  it('holds an invoice whose stated account nobody confirmed, or a person rejected, and pays the rest', async () => {
    db.setTable('supplier_invoices', {
      data: [invoice('a', { payee_bankgiro: '5402-0102' }), invoice('b', { payee_bankgiro: '9020-0001' }), invoice('c')],
    })
    db.setTable('supplier_payee_confirmations', {
      data: [
        // The latest decision wins: rejected after an earlier confirmation.
        { supplier_id: 'sup-1', payee_key: 'bankgiro:90200001', decision: 'rejected', decided_at: '2026-09-29T12:00:00Z' },
        { supplier_id: 'sup-1', payee_key: 'bankgiro:90200001', decision: 'confirmed', decided_at: '2026-09-28T12:00:00Z' },
      ],
    })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-c', supplier_invoice_id: 'c', payee_check: 'known' }] } })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b', 'c'], cashAccountId: 'acct-1', today: '2026-09-30' })

    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skipped).toEqual([
      { supplier_invoice_id: 'a', reason: 'payee_unconfirmed' },
      { supplier_invoice_id: 'b', reason: 'payee_rejected' },
    ])
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders.map((o) => o.supplier_invoice_id)).toEqual(['c'])
    // Only the supplier's own decisions are read, under the company.
    expect(db.findCall('supplier_payee_confirmations', 'eq')).toEqual(['company_id', COMPANY])
    expect(db.findCall('supplier_payee_confirmations', 'in')).toEqual(['supplier_id', ['sup-1']])
  })

  it('reads no decisions when no invoice states an account the card lacks', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { payee_bankgiro: '5050-1055' }), invoice('b')] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [] } })
    await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b'], cashAccountId: 'acct-1', today: '2026-09-30' })
    expect(db.tables()).not.toContain('supplier_payee_confirmations')
  })

  it('skips invoices in an open payment file or an open order before calling the database', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a'), invoice('b')] })
    db.setTable('supplier_payment_batch_items', { data: [{ supplier_invoice_id: 'a', batch: { status: 'created' } }] })
    db.setTable('payment_orders', { data: [{ supplier_invoice_id: 'b', status: 'executed', supplier_invoice_payment_id: null }] })

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b'], cashAccountId: 'acct-1', today: '2026-09-30' })

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_INELIGIBLE' })
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
  })

  it.each(['supplier_payment_batch_items', 'payment_orders'])(
    'proposes nothing when %s cannot be read: the dry run never meets the check the database makes',
    async (table) => {
      db.setTable('supplier_invoices', { data: [invoice('a')] })
      db.setTable(table, { error: { message: 'canceling statement due to statement timeout' } })
      await expect(
        preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30', dryRun: true }),
      ).rejects.toMatchObject({ message: 'canceling statement due to statement timeout' })
    },
  )

  it('replaces a draft nobody approved instead of refusing the invoice', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a')] })
    db.setTable('payment_orders', { data: [{ id: 'old-draft', supplier_invoice_id: 'a', status: 'draft', supplier_invoice_payment_id: null }] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a', payee_check: 'ok' }] } })

    const preview = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30', dryRun: true })
    if (!preview.ok || !preview.dryRun) throw new Error('unexpected')
    expect(preview.preview).toMatchObject({ replaces_drafts: 1 })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()

    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.replaced_draft_ids).toEqual(['old-draft'])
    expect(result.data.orders.map((o) => o.id)).toEqual(['order-a'])
    const [patch] = db.findCall('payment_orders', 'update') as [Record<string, unknown>]
    expect(patch).toMatchObject({ status: 'cancelled', cancelled_by: ctx.userId })
    expect(db.findCall('payment_order_events', 'insert')).toBeDefined()
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeDefined()
  })

  it('still skips an invoice whose order a person approved or the bank may hold', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a')] })
    db.setTable('payment_orders', { data: [{ id: 'live', supplier_invoice_id: 'a', status: 'approved', supplier_invoice_payment_id: null }] })
    expect(await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_INELIGIBLE',
      details: { skipped: [{ supplier_invoice_id: 'a', reason: 'already_in_payment' }] },
    })
    expect(db.findCall('payment_orders', 'update')).toBeUndefined()
  })

  it('refuses an account that cannot pay and a company without a provider', async () => {
    db.setTable('cash_accounts', { data: { ...ACCOUNT, currency: 'EUR' } })
    expect(await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE',
      details: { reason: 'not_sek' },
    })
    resetPaymentInitiationProviders()
    expect(await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })).toMatchObject({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
    })
  })

  it.each([
    ['already_in_payment', 'PAYMENT_ORDERS_ALREADY_IN_PAYMENT'],
    ['payee_mismatch', 'PAYMENT_ORDERS_PAYEE_MISMATCH'],
    ['idempotency_mismatch', 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH'],
    ['invalid_payload', 'VALIDATION_ERROR'],
    ['sandbox', 'PAYMENTS_UNAVAILABLE'],
  ])('maps the database refusal %s to %s', async (rpcCode, code) => {
    db.setTable('supplier_invoices', { data: [invoice('a')] })
    db.setTable('rpc:create_payment_orders', { data: { ok: false, code: rpcCode, details: [{ id: 'a' }] } })
    expect(await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })).toMatchObject({
      ok: false,
      code,
    })
  })

  it('never prepares a bank payment from the sandbox', async () => {
    db.setTable('company_settings', { data: { is_sandbox: true } })
    db.setTable('supplier_invoices', { data: [invoice('a')] })
    expect(await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })).toMatchObject({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'sandbox' },
    })
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
  })

  it('pays a Saturday due date on the Friday before, not the Monday after (crm#1595)', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { due_date: '2026-11-07' })] }) // a Saturday
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a', payee_check: 'known' }] } })
    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-11-02' })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders[0]).toMatchObject({ requested_execution_date: '2026-11-06' })
    expect(result.data.warnings.filter((w) => w.code === 'date_moved')).toEqual([])
  })

  it('moves a weekend or holiday date to the next banking day and says so', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { due_date: '2026-10-10' })] }) // a Saturday, already passed on the 11th
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a', payee_check: 'known' }] } })
    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-10-11' })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders[0]).toMatchObject({ requested_execution_date: '2026-10-12' })
    expect(result.data.warnings).toContainEqual({ supplier_invoice_id: 'a', code: 'date_moved', from: '2026-10-11', to: '2026-10-12' })

    const preview = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', executionDate: '2027-01-01', today: '2026-10-11', dryRun: true })
    if (!preview.ok || !preview.dryRun) throw new Error('unexpected')
    expect((preview.preview as { lines: Array<Record<string, unknown>> }).lines[0]).toMatchObject({ requested_execution_date: '2027-01-04', date_moved_from: '2027-01-01' })
  })

  it('never dates a payment today: an invoice due today goes to the next banking day', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a', { due_date: '2026-10-12' })] }) // a Monday, due today
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a', payee_check: 'known' }] } })
    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-10-12' })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: Array<Record<string, unknown>> }]
    expect(args.p_orders[0]).toMatchObject({ requested_execution_date: '2026-10-13' })
    expect(result.data.warnings).toContainEqual({ supplier_invoice_id: 'a', code: 'date_moved', from: '2026-10-12', to: '2026-10-13' })
  })

  it('refuses an execution date in the past', async () => {
    expect(
      await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', executionDate: '2026-09-01', today: '2026-09-30' }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('answers each dry-run line with its invoice document beside the payment', async () => {
    const DOC = '5b1f4b8e-8f0e-4d3a-9b7c-2a1e6f0c9d11'
    const documentFacts = { document_id: DOC, total: 737.5, document: { mime_type: 'application/pdf', file_name: 'derome.pdf' } }
    db.setTable('supplier_invoices', {
      data: [
        // The document states another account than the card (the card is paid) and an OCR that fails its check.
        invoice('a', { ...documentFacts, payee_bankgiro: '5402-0102', payment_reference: '4400112234' }),
        // The document states the card's account and the OCR that is paid.
        invoice('b', { ...documentFacts, payee_bankgiro: '5050-1055' }),
        // No document, nothing stated beyond the OCR.
        invoice('c', { document_id: null, total: 737.5, document: null }),
      ],
    })
    // A person confirmed the invoice's account for the supplier, so it is not held back.
    db.setTable('supplier_payee_confirmations', {
      data: [{ supplier_id: 'sup-1', payee_key: 'bankgiro:54020102', decision: 'confirmed', decided_at: '2026-09-29T10:00:00Z' }],
    })

    const preview = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a', 'b', 'c'], cashAccountId: 'acct-1', today: '2026-09-30', dryRun: true })

    if (!preview.ok || !preview.dryRun) throw new Error('unexpected')
    const lines = (preview.preview as { lines: Array<Record<string, unknown>> }).lines
    expect(lines.map((l) => l.supplier_invoice_id)).toEqual(['a', 'b', 'c'])
    expect(lines[0]).toMatchObject({
      payee: { label: 'BG 5050-1055' },
      // The reference that fails the OCR check is paid as the message, so it is the one the document states.
      reference: { type: 'message', value: '4400112234' },
      document: {
        document_id: DOC,
        mime_type: 'application/pdf',
        file_name: 'derome.pdf',
        payee: 'BG 5402-0102',
        reference: '4400112234',
        amount: 737.5,
        currency: 'SEK',
        due_date: '2026-10-20',
        checks: { payee: 'differs', reference: 'same' },
      },
    })
    expect(lines[1]).toMatchObject({ document: { payee: 'BG 5050-1055', checks: { payee: 'same', reference: 'same' } } })
    expect(lines[2]).toMatchObject({ document: { document_id: null, payee: null, checks: { payee: 'missing', reference: 'same' } } })
    // Read under the company, and nothing is written.
    expect(db.findCalls('supplier_invoices', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
  })

  it('reads no documents when it creates the drafts: the document is for the preview', async () => {
    db.setTable('supplier_invoices', { data: [invoice('a')] })
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [{ id: 'order-a', supplier_invoice_id: 'a', payee_check: 'known' }] } })
    await preparePaymentOrders(ctx, { supplierInvoiceIds: ['a'], cashAccountId: 'acct-1', today: '2026-09-30' })
    const selects = db.findCalls('supplier_invoices', 'select').map(([columns]) => String(columns))
    expect(selects.some((columns) => columns.includes('document_attachments'))).toBe(false)
  })
})

describe('agentMayApprove', () => {
  it('lets an agent approve an account paid before, which a skattekonto order is from the start, and nothing a person has not checked', () => {
    expect(agentMayApprove({ payee_check: 'known' })).toBe(true)
    expect(agentMayApprove({ payee_check: 'new' })).toBe(false)
    expect(agentMayApprove({ payee_check: 'changed' })).toBe(false)
    // An employee account no salary has gone to yet: an agent may stage a change of the employee card.
    expect(agentMayApprove({ payee_check: 'unchecked' })).toBe(false)
  })
})

describe('approvePaymentOrders', () => {
  it('requires each invoice with a changed or new account to be confirmed, one by one', async () => {
    db.setTable('payment_orders', {
      data: [
        { id: 'o1', status: 'draft', payee_check: 'changed', supplier_invoice_id: 'a' },
        { id: 'o2', status: 'draft', payee_check: 'new', supplier_invoice_id: 'b' },
        { id: 'o3', status: 'draft', payee_check: 'known', supplier_invoice_id: 'c' },
      ],
    })
    // Confirming one invoice does not confirm the other.
    expect(await approvePaymentOrders(ctx, { orderIds: ['o1', 'o2', 'o3'], confirmedPayeeInvoiceIds: ['a'] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
      details: { orders: [{ id: 'o2', supplier_invoice_id: 'b', payee_check: 'new' }] },
    })
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)
  })

  it('confirms the new account of a payment without an invoice by its own id, never by an invoice id', async () => {
    db.setTable('payment_orders', { data: [{ id: 'm1', status: 'draft', payee_check: 'new', supplier_invoice_id: null, purpose: 'manual' }] })
    for (const confirmation of [{}, { confirmedPayeeInvoiceIds: ['m1'] }, { confirmedPayeeOrderIds: ['other'] }]) {
      expect(await approvePaymentOrders(ctx, { orderIds: ['m1'], ...confirmation })).toMatchObject({
        ok: false,
        code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
        details: { orders: [{ id: 'm1', supplier_invoice_id: null, payee_check: 'new' }] },
      })
    }
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)

    db.setTable('payment_orders', [
      { data: [{ id: 'm1', status: 'draft', payee_check: 'new', supplier_invoice_id: null, purpose: 'manual' }] },
      { data: [{ id: 'm1' }] },
    ])
    expect(await approvePaymentOrders(ctx, { orderIds: ['m1'], confirmedPayeeOrderIds: ['m1'] })).toMatchObject({ ok: true, data: { approved: ['m1'] } })
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events[0]).toMatchObject({ event_type: 'approved', detail: { confirmed_payee: 'new' } })
  })

  it('approves drafts with a compare-and-set and records which account was confirmed', async () => {
    db.setTable('payment_orders', [{ data: [{ id: 'o1', status: 'draft', payee_check: 'changed', supplier_invoice_id: 'a' }] }, { data: [{ id: 'o1' }] }])
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1'], confirmedPayeeInvoiceIds: ['a'] })
    expect(result).toMatchObject({ ok: true, data: { approved: ['o1'] } })
    const [patch] = db.findCall('payment_orders', 'update') as [Record<string, unknown>]
    expect(patch).toMatchObject({ status: 'approved', approved_by: 'user-1' })
    expect(db.findCalls('payment_orders', 'eq')).toContainEqual(['status', 'draft'])
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events[0]).toMatchObject({ event_type: 'approved', detail: { confirmed_payee: 'changed' } })
  })

  it('keeps whose approval in the caller\'s own system it relays in each order\'s history, and nothing when none is named', async () => {
    db.setTable('payment_orders', [{ data: [{ id: 'o1', status: 'draft', payee_check: 'known', supplier_invoice_id: 'a' }] }, { data: [{ id: 'o1' }] }])
    await approvePaymentOrders(ctx, { orderIds: ['o1'], approvalNote: 'Anna Berg, kundportalen' })
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events[0]).toMatchObject({ event_type: 'approved', actor_user_id: 'user-1', detail: { approval_note: 'Anna Berg, kundportalen' } })
    // The key's user stays the approver on record.
    const [patch] = db.findCall('payment_orders', 'update') as [Record<string, unknown>]
    expect(patch).toMatchObject({ status: 'approved', approved_by: 'user-1' })
  })

  it('refuses a staged approval whose order changed after it was pinned, before anything is written, and approves one that did not', async () => {
    const row = {
      id: 'k1', status: 'draft', payee_check: 'known', payee_source: 'skatteverket', supplier_invoice_id: null, purpose: 'skattekonto',
      amount: 52000, currency: 'SEK', cash_account_id: 'acc-1', requested_execution_date: '2099-01-12',
    }
    // Staged at 10 000 kr; the AGI due the same day was added to the draft before the approval.
    const pin = { payment_order_id: 'k1', amount: 10000, currency: 'SEK', cash_account_id: 'acc-1', requested_execution_date: '2099-01-12' }
    db.setTable('payment_orders', { data: [row] })
    expect(await approvePaymentOrders(ctx, { orderIds: ['k1'], byAgent: true, expected: [pin] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
      details: { orders: [{ id: 'k1', amount: 52000, currency: 'SEK', cash_account_id: 'acc-1', requested_execution_date: '2099-01-12' }] },
    })
    // An order the pins leave out is refused too.
    expect(await approvePaymentOrders(ctx, { orderIds: ['k1'], byAgent: true, expected: [] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED' })
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)
    expect(db.findCalls('payment_order_events', 'insert')).toHaveLength(0)

    db.setTable('payment_orders', [{ data: [row] }, { data: [{ id: 'k1' }] }])
    expect(await approvePaymentOrders(ctx, { orderIds: ['k1'], byAgent: true, expected: [{ ...pin, amount: 52000 }] })).toMatchObject({
      ok: true,
      data: { approved: ['k1'] },
    })
  })

  it('refuses a person\'s staged approval when the invoice, the payee or the account the pin names changed, and approves one that did not', async () => {
    const row = {
      id: 'p1', status: 'draft', payee_check: 'new', payee_source: 'invoice', supplier_invoice_id: 'a', purpose: 'supplier',
      amount: 4200, currency: 'SEK', cash_account_id: 'acc-1', requested_execution_date: '2099-01-12', payee_name: 'Northwind Traders',
      payee_type: 'bankgiro', payee_bankgiro: '5050-1055', payee_plusgiro: null, payee_clearing: null, payee_account: null, payee_iban: null,
    }
    const pin = {
      payment_order_id: 'p1', amount: 4200, currency: 'SEK', cash_account_id: 'acc-1', requested_execution_date: '2099-01-12',
      supplier_invoice_id: 'a', payee_name: 'Northwind Traders', payee_account: 'BG 5050-1055',
    }
    for (const changed of [
      { supplier_invoice_id: 'b' },
      { payee_name: 'Northwind Trading' },
      { payee_bankgiro: '9020-0007' },
      { payee_type: 'bank_account', payee_clearing: '3300', payee_account: '1234567' },
    ]) {
      db.setTable('payment_orders', { data: [{ ...row, ...changed }] })
      expect(await approvePaymentOrders(ctx, { orderIds: ['p1'], confirmedPayeeInvoiceIds: ['a', 'b'], expected: [pin] })).toMatchObject({
        ok: false,
        code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
      })
    }
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)

    db.setTable('payment_orders', [{ data: [row] }, { data: [{ id: 'p1' }] }])
    expect(await approvePaymentOrders(ctx, { orderIds: ['p1'], confirmedPayeeInvoiceIds: ['a'], expected: [pin] })).toMatchObject({
      ok: true,
      data: { approved: ['p1'] },
    })
  })

  it('refuses an agent\'s approval of any order a person has not checked, confirmation or not, and writes nothing', async () => {
    db.setTable('payment_orders', {
      data: [
        { id: 'o1', status: 'draft', payee_check: 'known', payee_source: 'supplier', supplier_invoice_id: 'a' },
        { id: 'o2', status: 'draft', payee_check: 'new', payee_source: 'invoice', supplier_invoice_id: 'b' },
        { id: 's1', status: 'draft', payee_check: 'unchecked', payee_source: 'employee', supplier_invoice_id: null },
      ],
    })
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1', 'o2', 's1'], confirmedPayeeInvoiceIds: ['b'], confirmedPayeeOrderIds: ['s1'], byAgent: true })
    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
      details: {
        orders: [
          { id: 'o2', supplier_invoice_id: 'b', payee_check: 'new' },
          { id: 's1', supplier_invoice_id: null, payee_check: 'unchecked' },
        ],
      },
    })
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)
    expect(db.findCalls('payment_order_events', 'insert')).toHaveLength(0)
  })

  it('approves an agent\'s known orders, a skattekonto order among them, and links each history row to the proposal it approved', async () => {
    db.setTable('payment_orders', [
      {
        data: [
          { id: 'o1', status: 'draft', payee_check: 'known', payee_source: 'supplier', supplier_invoice_id: 'a' },
          { id: 'k1', status: 'draft', payee_check: 'known', payee_source: 'skatteverket', supplier_invoice_id: null },
        ],
      },
      { data: [{ id: 'o1' }, { id: 'k1' }] },
    ])
    const result = await approvePaymentOrders({ ...ctx, pendingOperationId: 'pending-9' }, { orderIds: ['o1', 'k1'], byAgent: true })
    expect(result).toMatchObject({ ok: true, data: { approved: ['o1', 'k1'] } })
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events).toHaveLength(2)
    for (const event of events) {
      expect(event).toMatchObject({ event_type: 'approved', actor_user_id: 'user-1', detail: { pending_operation_id: 'pending-9' } })
      expect(event.detail).not.toHaveProperty('confirmed_payee')
    }
  })

  it('moves a draft dated on a weekend to the next banking day as it approves, and says so', async () => {
    db.setTable('payment_orders', [
      { data: [{ id: 'o1', status: 'draft', payee_check: 'known', supplier_invoice_id: 'a', requested_execution_date: '2026-10-10' }] },
      { data: [{ id: 'o1' }] }, // the date
      { data: [{ id: 'o1' }] }, // the approval
    ])
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1'], today: '2026-10-11' })
    expect(result).toMatchObject({ ok: true, data: { approved: ['o1'] } })
    const patches = db.findCalls('payment_orders', 'update').map(([p]) => p as Record<string, unknown>)
    expect(patches[0]).toEqual({ requested_execution_date: '2026-10-12' })
    expect(patches[1]).toMatchObject({ status: 'approved' })
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events[0]).toMatchObject({ event_type: 'approved', detail: { date_moved_from: '2026-10-10', date_moved_to: '2026-10-12' } })
  })

  it('moves a draft dated today to the next banking day as it approves: the bank never takes today', async () => {
    db.setTable('payment_orders', [
      { data: [{ id: 'o1', status: 'draft', payee_check: 'known', supplier_invoice_id: 'a', requested_execution_date: '2026-10-12' }] },
      { data: [{ id: 'o1' }] }, // the date
      { data: [{ id: 'o1' }] }, // the approval
    ])
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1'], today: '2026-10-12' })
    expect(result).toMatchObject({ ok: true, data: { approved: ['o1'] } })
    const patches = db.findCalls('payment_orders', 'update').map(([p]) => p as Record<string, unknown>)
    expect(patches[0]).toEqual({ requested_execution_date: '2026-10-13' })
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events[0]).toMatchObject({ event_type: 'approved', detail: { date_moved_from: '2026-10-12', date_moved_to: '2026-10-13' } })
  })

  it('refuses orders that are no longer drafts', async () => {
    db.setTable('payment_orders', { data: [{ id: 'o1', status: 'submitted', payee_check: 'known' }] })
    expect(await approvePaymentOrders(ctx, { orderIds: ['o1'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
  })

  // crm#1485: one open skattekonto order per execution day. A stale draft
  // whose new day already has one is refused with a 409, never a 500.
  const staleSkattekonto = { id: 'o1', status: 'draft', purpose: 'skattekonto', payee_check: 'known', supplier_invoice_id: null, requested_execution_date: '2026-10-09' }

  it('refuses a stale skattekonto draft whose next banking day already has an open skattekonto payment, writing nothing', async () => {
    db.setTable('payment_orders', [
      { data: [staleSkattekonto] },
      { data: [{ id: 'o2', status: 'approved', requested_execution_date: '2026-10-12' }] }, // the day's open order
    ])
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1'], today: '2026-10-11' })
    expect(result).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_DAY_TAKEN',
      details: { payment_order_id: 'o1', requested_execution_date: '2026-10-12', existing_payment_order_id: 'o2', existing_status: 'approved' },
    })
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(0)
    expect(db.findCalls('payment_orders', 'in')).toContainEqual(['requested_execution_date', ['2026-10-12']])
  })

  it('refuses, not throws, when another order takes the day between the check and the move', async () => {
    db.setTable('payment_orders', [
      { data: [staleSkattekonto] },
      { data: [] }, // the day is free when read
      { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_payment_orders_open_skattekonto_per_date"' } },
    ])
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1'], today: '2026-10-11' })
    expect(result).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_DAY_TAKEN',
      details: { payment_order_id: 'o1', requested_execution_date: '2026-10-12' },
    })
    expect(db.findCalls('payment_orders', 'update')).toHaveLength(1) // the date only, never the approval
  })

  it('moves a stale skattekonto draft onto a free banking day and approves it', async () => {
    db.setTable('payment_orders', [
      { data: [staleSkattekonto] },
      { data: [] }, // the day is free
      { data: [{ id: 'o1' }] }, // the date
      { data: [{ id: 'o1' }] }, // the approval
    ])
    const result = await approvePaymentOrders(ctx, { orderIds: ['o1'], today: '2026-10-11' })
    expect(result).toMatchObject({ ok: true, data: { approved: ['o1'] } })
    const patches = db.findCalls('payment_orders', 'update').map(([p]) => p as Record<string, unknown>)
    expect(patches[0]).toEqual({ requested_execution_date: '2026-10-12' })
  })
})

describe('unapprovePaymentOrders', () => {
  const orders = (...statuses: string[]) => {
    const rows = statuses.map((status, i) => ({ id: `o${i + 1}`, company_id: COMPANY, status, approved_by: 'user-1' }))
    db.setTable('payment_orders', rowsTable(rows))
    return rows
  }
  const unapprovedEvents = () => db.findCalls('payment_order_events', 'insert').flatMap(([events]) => events as Array<{ payment_order_id: string }>).map((e) => e.payment_order_id)

  it('takes a repeat for done: the answer to the first may have been lost', async () => {
    const rows = orders('approved', 'approved')
    const both = { ok: true, data: { unapproved: ['o1', 'o2'] } }
    expect(await unapprovePaymentOrders(ctx, { orderIds: ['o1', 'o2', 'o1'] })).toEqual(both)
    expect(rows).toEqual([expect.objectContaining({ status: 'draft', approved_by: null }), expect.objectContaining({ status: 'draft', approved_by: null })])
    expect(await unapprovePaymentOrders(ctx, { orderIds: ['o1', 'o2'] })).toEqual(both)
    // One came back approved in between, as when the first call only reached one of them.
    rows[1]!.status = 'approved'
    expect(await unapprovePaymentOrders(ctx, { orderIds: ['o1', 'o2'] })).toEqual(both)
    expect(unapprovedEvents()).toEqual(['o1', 'o2', 'o2'])
  })

  it.each(['submitted', 'awaiting_signature', 'accepted', 'executed', 'cancelled'])('refuses when one of them is %s, and names what moved', async (status) => {
    const rows = orders('approved', 'draft', status)
    expect(await unapprovePaymentOrders(ctx, { orderIds: ['o1', 'o2', 'o3'] })).toEqual({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS', details: { unapproved: ['o1'] } })
    expect(rows[2]!.status).toBe(status)
  })

  it("never counts another company's draft", async () => {
    orders('draft')[0]!.company_id = 'company-2'
    expect(await unapprovePaymentOrders(ctx, { orderIds: ['o1'] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_WRONG_STATUS' })
  })
})
