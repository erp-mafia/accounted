import { afterEach, describe, expect, it, vi } from 'vitest'
import { roundOre } from '@/lib/money'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Invoice, InvoiceItem } from '@/types'
import {
  batchCashInstallmentRefusal,
  buildBatchCashLines,
  planBatchCashLines,
  type BatchCashLine,
  type BatchCashPlan,
} from '../batch-cash-method-guard'

/**
 * One deposit that pays several unbooked kontantmetoden invoices, one of them
 * only in part. The figures are worked out by hand: each installment takes
 * its share of every row of the invoice, rounded to the öre on the amount
 * paid so far, the odd öre goes to the largest försäljning row, and the last
 * installment takes what is left.
 */

const A = 'a0000000-0000-4000-8000-000000000001'
const B = 'b0000000-0000-4000-8000-000000000002'
const ON = { installments: true }

type Row = [net: number, rate: number, vat: number, extra?: Partial<InvoiceItem>]

function invoice(id: string, rows: Row[], overrides: Partial<Invoice> = {}): Invoice {
  const subtotal = roundOre(rows.reduce((sum, [net]) => sum + net, 0))
  const vat = roundOre(rows.reduce((sum, [, , rowVat]) => sum + rowVat, 0))
  const total = roundOre(subtotal + vat)
  const paid = overrides.paid_amount ?? 0
  return {
    id,
    invoice_number: id === A ? '101' : '102',
    currency: 'SEK',
    exchange_rate: null,
    vat_treatment: 'standard_25',
    subtotal,
    subtotal_sek: subtotal,
    vat_amount: vat,
    vat_amount_sek: vat,
    total,
    total_sek: total,
    deduction_total: 0,
    paid_amount: paid,
    remaining_amount: roundOre(total - paid),
    items: rows.map(([net, rate, rowVat, extra], i) => ({
      id: `${id}-${i}`,
      invoice_id: id,
      sort_order: i,
      line_type: 'product',
      description: 'Arbete',
      quantity: 1,
      unit: 'st',
      unit_price: net,
      line_total: net,
      vat_rate: rate,
      vat_amount: rowVat,
      created_at: '2026-10-01T00:00:00Z',
      ...extra,
    })),
    ...overrides,
  } as Invoice
}

/** 1 000 kr: 800 + 25 % moms 200. */
const plain = (id: string, overrides: Partial<Invoice> = {}) => invoice(id, [[800, 25, 200]], overrides)

function pay(invoices: Invoice[], amounts: number[], options = ON): BatchCashPlan {
  return buildBatchCashLines(
    invoices.map((inv, i) => ({ kind: 'customer_invoice' as const, invoice_id: inv.id, amount: amounts[i]! })),
    new Map(invoices.map((inv) => [inv.id, inv])),
    'SEK',
    'aktiebolag',
    options,
  )
}

function planned(plan: BatchCashPlan) {
  if (!plan.ok) throw new Error(JSON.stringify(plan))
  return plan
}

/** Credit less debit per account. */
function net(lines: BatchCashLine[]): Record<string, number> {
  const sums: Record<string, number> = {}
  for (const line of lines) {
    sums[line.account_number] = roundOre((sums[line.account_number] ?? 0) + line.credit_amount - line.debit_amount)
  }
  return sums
}

describe('buildBatchCashLines: a part payment of an unbooked invoice', () => {
  it('books a whole invoice beside 400 kr of another: 320 + 80', () => {
    const plan = planned(pay([plain(A), plain(B)], [1000, 400]))
    expect(net(plan.cashLines[A]!)).toEqual({ '3001': 800, '2611': 200 })
    expect(net(plan.cashLines[B]!)).toEqual({ '3001': 320, '2611': 80 })
    // Only the part payment is planned on what was paid before it.
    expect(plan.installments).toEqual({ [B]: { paidBefore: 0, recognisedBefore: { '3001': 0, '2611': 0 } } })
    // The RPC books the bank leg.
    expect(plan.cashLines[B]!.some((line) => line.account_number === 'BANK')).toBe(false)
    expect(plan.cashLines[B]!.every((line) => line.line_description?.endsWith('aktura 102'))).toBe(true)
  })

  it('books the rest, 600 kr, as 480 + 120', () => {
    const plan = planned(pay([plain(B, { paid_amount: 400 })], [600]))
    expect(net(plan.cashLines[B]!)).toEqual({ '3001': 480, '2611': 120 })
    expect(plan.installments).toEqual({ [B]: { paidBefore: 400, recognisedBefore: { '3001': 320, '2611': 80 } } })
  })

  it('splits three VAT rates, the odd öre on the largest sale', () => {
    // 1 000 + 250, 500 + 60 and 199,99 + 12 = 2 021,99. 400 of it.
    const rows: Row[] = [[1000, 25, 250], [500, 12, 60], [199.99, 6, 12]]
    const first = planned(pay([invoice(A, rows)], [400]))
    expect(net(first.cashLines[A]!)).toEqual({
      '3001': 197.83, '2611': 49.46, '3002': 98.91, '2621': 11.87, '3003': 39.56, '2631': 2.37,
    })
    const rest = planned(pay([invoice(A, rows, { paid_amount: 400 })], [1621.99]))
    expect(net(rest.cashLines[A]!)).toEqual({
      '3001': 802.17, '2611': 200.54, '3002': 401.09, '2621': 48.13, '3003': 160.43, '2631': 9.63,
    })
  })

  it('loses no öre over three thirds of 100 kr', () => {
    const third = (paid: number, amount: number) =>
      net(planned(pay([invoice(A, [[80, 25, 20]], { paid_amount: paid })], [amount])).cashLines[A]!)
    expect(third(0, 33.33)).toEqual({ '3001': 26.66, '2611': 6.67 })
    expect(third(33.33, 33.33)).toEqual({ '3001': 26.67, '2611': 6.66 })
    expect(third(66.66, 33.34)).toEqual({ '3001': 26.67, '2611': 6.67 })
  })

  it('keeps the öre with the invoice until the last payment, then books them once on 3740 without moms', () => {
    // 799,80 + 199,95 = 999,75.
    const ore = (paid: number, amount: number) =>
      planned(pay([invoice(A, [[799.8, 25, 199.95]], { paid_amount: paid })], [amount])).cashLines[A]!
    expect(net(ore(0, 400))).toEqual({ '3001': 320, '2611': 80 })
    expect(net(ore(400, 600))).toEqual({ '3001': 479.8, '2611': 119.95, '3740': 0.25 })
    expect(net(ore(400, 599))).toEqual({ '3001': 479.8, '2611': 119.95, '3740': -0.75 })
    // Last of the invoice's rows: that is how a shared verifikat tells whose öre they are.
    expect(ore(400, 600).at(-1)).toMatchObject({ account_number: '3740', line_description: 'Öresavrundning' })
  })

  it('credits, net, exactly the allocation', () => {
    for (const [paid, amount] of [[0, 400], [0, 1.01], [400, 600], [400, 599], [123.45, 700]] as const) {
      const lines = planned(pay([invoice(A, [[799.8, 25, 199.95]], { paid_amount: paid })], [amount])).cashLines[A]!
      expect(roundOre(Object.values(net(lines)).reduce((sum, v) => sum + v, 0))).toBe(amount)
    }
  })

  it('refuses what no rule splits, with the reason', () => {
    const accrual = { accrual_period_start: '2026-10-01', accrual_period_end: '2027-03-31' } as Partial<InvoiceItem>
    const refused = (inv: Invoice, amount = 400) => pay([inv], [amount])
    expect(refused(invoice(A, [[800, 25, 200, { deduction_type: 'rot', deduction_amount: 300 } as Partial<InvoiceItem>]], { deduction_total: 300, remaining_amount: 700 })))
      .toEqual({ ok: false, unsupported: 'tax_deduction', invoiceId: A })
    expect(refused(plain(A, { currency: 'EUR', exchange_rate: 11 }))).toEqual({ ok: false, unsupported: 'foreign_currency', invoiceId: A })
    expect(refused(invoice(A, [[800, 25, 200, accrual]]))).toEqual({ ok: false, unsupported: 'accrual', invoiceId: A })
    expect(refused(plain(A, { total: 1100, remaining_amount: 1100 }))).toEqual({ ok: false, unsupported: 'lines_do_not_match_total', invoiceId: A })
    expect(refused(plain(A, { paid_amount: 400, remaining_amount: 500 }))).toEqual({ ok: false, unsupported: 'remaining_mismatch', invoiceId: A })
    // A krona above what is left.
    expect(refused(plain(A, { paid_amount: 400 }), 601)).toEqual({ ok: false, unsupported: 'invalid_amount', invoiceId: A })
  })

  it('refuses every part payment while the rule is off', () => {
    const off = { installments: false }
    expect(pay([plain(A)], [400], off)).toEqual({ ok: false, unsupported: 'partial_payment', invoiceId: A })
    expect(pay([plain(A, { paid_amount: 400 })], [600], off)).toEqual({ ok: false, unsupported: 'partial_payment', invoiceId: A })
  })
})

describe('planBatchCashLines: the switch and the earlier installments', () => {
  afterEach(() => vi.unstubAllEnvs())

  const plan = (tables: Parameters<typeof createTableMockSupabase>[0], amount: number) =>
    planBatchCashLines(
      createTableMockSupabase({
        transactions: { data: { currency: 'SEK' } },
        companies: { data: { entity_type: 'aktiebolag' } },
        ...tables,
      }).supabase as never,
      'company-1',
      'tx-1',
      [{ kind: 'customer_invoice', invoice_id: A, amount }],
      [{ kind: 'customer_invoice', id: A, invoice_number: '101' }],
    )

  /** 400 kr of the invoice, paid in an earlier deposit. */
  const deposit = (record: Record<string, unknown> | null) => ({
    invoices: { data: [plain(A, { paid_amount: 400 })] },
    invoice_payments: { data: [{ amount: 400, journal_entry_id: 'je-1', cash_installment: record }] },
    journal_entries: { data: [{ id: 'je-1', status: 'posted' }] },
    journal_entry_rattelse_log: { data: [] },
    // The deposit's verifikat holds another invoice's sale on the same accounts.
    journal_entry_lines: {
      data: [
        { journal_entry_id: 'je-1', account_number: '3001', debit_amount: 0, credit_amount: 1120 },
        { journal_entry_id: 'je-1', account_number: '2611', debit_amount: 0, credit_amount: 280 },
      ],
    },
  })
  const RECORD = { journal_entry_id: 'je-1', net_credit: { '3001': 320, '2611': 80 } }

  it('is off until CASH_PARTIAL_PAYMENTS_ENABLED is set', async () => {
    vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '')
    expect(await plan({ invoices: { data: [plain(A)] } }, 400)).toEqual({ ok: false, unsupported: 'partial_payment', invoiceId: A })
    vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1')
    expect(net(planned(await plan({ invoices: { data: [plain(A)] } }, 400)).cashLines[A]!)).toEqual({ '3001': 320, '2611': 80 })
  })

  it('takes the rest after an installment in a deposit, by the record on its payment row', async () => {
    vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1')
    expect(net(planned(await plan(deposit(RECORD), 600)).cashLines[A]!)).toEqual({ '3001': 480, '2611': 120 })
  })

  it('refuses the rest when the ledger does not hold the earlier payment as an installment', async () => {
    vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1')
    expect(await plan(deposit(null), 600)).toEqual({ ok: false, unsupported: 'prior_payments_not_pro_rata', invoiceId: A })
    expect(await plan({ ...deposit(RECORD), invoice_payments: { data: [] } }, 600)).toEqual({
      ok: false,
      unsupported: 'prior_payments_untraceable',
      invoiceId: A,
    })
  })

  it('answers with an error, not a reason, when the earlier payments cannot be read', async () => {
    vi.stubEnv('CASH_PARTIAL_PAYMENTS_ENABLED', '1')
    const failed = await plan({ ...deposit(RECORD), invoice_payments: { data: null, error: { message: 'down' } } }, 600)
    expect(failed).toMatchObject({ ok: false, error: expect.any(Error) })
  })
})

describe('batchCashInstallmentRefusal', () => {
  const unbooked = [{ kind: 'customer_invoice' as const, id: A, invoice_number: '101' }]

  it.each([
    ['tax_deduction', /Faktura 101 har ROT- eller RUT-avdrag/, /Invoice 101 has a ROT, RUT/],
    ['accrual', /Faktura 101 har periodiserade rader\.$/, /Invoice 101 has rows spread over several periods\.$/],
    ['lines_do_not_match_total', /Faktura 101 har rader som inte stämmer med totalen/, /Invoice 101 has rows/],
    ['remaining_mismatch', /Faktura 101 har ett återstående belopp/, /Invoice 101 has a remaining amount/],
    ['prior_payments_untraceable', /Faktura 101 har en tidigare betalning/, /Invoice 101 has an earlier payment/],
    ['prior_payments_not_pro_rata', /bokförda intäkt och moms inte stämmer med det som är betalt/, /do not match what has been paid/],
  ] as const)('%s names the invoice and the reason', (unsupported, sv, en) => {
    const refusal = batchCashInstallmentRefusal({ unsupported, invoiceId: A }, unbooked)
    expect(refusal).toMatchObject({ code: 'BATCH_CASH_INSTALLMENT_UNSUPPORTED', details: { unsupported, invoice_id: A } })
    expect(refusal!.messageSv).toMatch(/^En av fakturorna betalas i delar/)
    expect(refusal!.messageSv).toMatch(sv)
    expect(refusal!.messageEn).toMatch(en)
  })

  it('calls an amount above what is left an overshoot, and leaves the batch its own reasons', () => {
    expect(batchCashInstallmentRefusal({ unsupported: 'invalid_amount', invoiceId: A }, unbooked)).toMatchObject({ code: 'BATCH_OVERSHOOT' })
    for (const unsupported of ['partial_payment', 'foreign_currency', 'mixed_with_booked', 'supplier_invoice'] as const) {
      expect(batchCashInstallmentRefusal({ unsupported, invoiceId: A }, unbooked)).toBeNull()
    }
  })
})
