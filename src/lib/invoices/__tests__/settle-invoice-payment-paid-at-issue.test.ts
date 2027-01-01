import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))

// Whether a credit note is active: mocked so it takes no slot in the Supabase
// mock; the read is pinned by lib/invoices/__tests__/active-credit-note.test.ts.
const { mockHasActiveCreditNote } = vi.hoisted(() => ({ mockHasActiveCreditNote: vi.fn(async (..._args: unknown[]) => false) }))
vi.mock('@/lib/invoices/active-credit-note', () => ({ invoiceCreditedInFull: mockHasActiveCreditNote }))
import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CreateJournalEntryInput, Invoice, InvoiceItem } from '@/types'

// Only the engine is mocked: the real line builders (createInvoiceCashEntry,
// createInvoicePaymentJournalEntry) run, so these tests pin the verifikat a
// kontantfaktura actually posts (crm#1281).
vi.mock('@/lib/bookkeeping/engine', () => ({
  createJournalEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  cancelOrphanedPaymentEntry: vi.fn(),
}))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: vi.fn(),
}))
// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/settle-invoice-payment-sale-first.test.ts pins
// that a kontantfaktura books no sale first); here no invoice needs one.
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
}))

// Whose invoice it is has its own test (paid-as-printed.test.ts): here it went
// out from Accounted, unless a test says otherwise.
vi.mock('@/lib/invoices/paid-as-printed', () => ({ isPaidAsPrinted: vi.fn(async () => true) }))

import { createJournalEntry, findFiscalPeriod } from '@/lib/bookkeeping/engine'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { proposePaymentLines } from '@/lib/bookkeeping/propose-payment-lines'
import { isPaidAsPrinted } from '@/lib/invoices/paid-as-printed'
import { settleInvoicePayment, type SettleInvoicePaymentParams } from '@/lib/invoices/settle-invoice-payment'
import { eventBus } from '@/lib/events'
import { roundOre, sumOre } from '@/lib/money'

const item = {
  id: 'item-1',
  invoice_id: 'inv-1',
  sort_order: 0,
  description: 'Konsulttimme',
  quantity: 1,
  unit: 'st',
  unit_price: 1000,
  line_total: 1000,
  vat_rate: 25,
  vat_amount: 250,
} as InvoiceItem

/** A just-issued faktura with no verifikat of its own: 1 000 kr + 25 % moms. */
function issuedUnbooked(overrides: Partial<Invoice> = {}) {
  return {
    ...makeInvoice({
      id: 'inv-1',
      invoice_number: '1042',
      invoice_date: '2026-10-17',
      status: 'sent',
      subtotal: 1000,
      vat_amount: 250,
      total: 1250,
      remaining_amount: 1250,
      paid_amount: 0,
    }),
    journal_entry_id: null,
    items: [item],
    customer: { name: 'Kund AB' },
    ...overrides,
  } as Invoice & { customer?: { name?: string | null } | null }
}

function settle(
  accountingMethod: 'accrual' | 'cash',
  invoice = issuedUnbooked(),
  recognizeSaleAtPayment = true,
  settlementAccountNumber = '1940',
) {
  return settleInvoicePayment(
    createQueuedMockSupabaseWithRows().supabase as unknown as SupabaseClient,
    'company-1',
    'user-1',
    {
      invoice,
      paymentAmountInInvoiceCurrency: 1250,
      paymentDate: '2026-10-17',
      accountingMethod,
      entityType: 'enskild_firma',
      settlementAccountNumber,
      paymentSource: 'manual',
      recognizeSaleAtPayment,
    },
  )
}

function createQueuedMockSupabaseWithRows() {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
  mock.enqueue({ data: [{ id: 'inv-1' }] }) // CAS update to paid
  return mock
}

function postedInput(): CreateJournalEntryInput {
  const calls = vi.mocked(createJournalEntry).mock.calls
  expect(calls).toHaveLength(1)
  return calls[0][3] as CreateJournalEntryInput
}

function shape(input: CreateJournalEntryInput) {
  return input.lines
    .map((line) => ({ account: line.account_number, debit: line.debit_amount, credit: line.credit_amount }))
    .sort((a, b) => a.account.localeCompare(b.account))
}

describe('settleInvoicePayment: the kontantfaktura (paid at issue, crm#1281)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(findFiscalPeriod).mockResolvedValue('fp-2026')
    vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-cash' } as never)
  })

  it.each(['accrual', 'cash'] as const)(
    'books one cash verifikat under %s: 19xx debit against revenue and output VAT, no 1510',
    async (method) => {
      const result = await settle(method)

      expect(result).toMatchObject({ ok: true, newStatus: 'paid', newRemaining: 0, journalEntryId: 'je-cash' })
      const input = postedInput()
      expect(input).toMatchObject({
        entry_date: '2026-10-17',
        source_type: 'invoice_cash_payment',
        source_id: 'inv-1',
      })
      expect(shape(input)).toEqual([
        { account: '1940', debit: 1250, credit: 0 },
        { account: '2611', debit: 0, credit: 250 },
        { account: '3001', debit: 0, credit: 1000 },
      ])
    },
  )

  // crm#2324: a card or Klarna sale is a claim on the provider until the
  // payout. The same one verifikat, with that claim as the debit.
  it.each([
    ['accrual', '1686'],
    ['cash', '1686'],
    ['accrual', '1517'],
    ['cash', '1517'],
  ] as const)('under %s books a card or Klarna sale on the provider claim %s, no 1510', async (method, account) => {
    const result = await settle(method, issuedUnbooked(), true, account)

    expect(result).toMatchObject({ ok: true, newStatus: 'paid', newRemaining: 0 })
    const input = postedInput()
    expect(input.source_type).toBe('invoice_cash_payment')
    expect(shape(input)).toEqual([
      { account, debit: 1250, credit: 0 },
      { account: '2611', debit: 0, credit: 250 },
      { account: '3001', debit: 0, credit: 1000 },
    ])
  })

  it('numbers the cash verifikat in the series it is given, else leaves the series to the company', async () => {
    const result = await settleInvoicePayment(
      createQueuedMockSupabaseWithRows().supabase as unknown as SupabaseClient,
      'company-1',
      'user-1',
      {
        invoice: issuedUnbooked(),
        paymentAmountInInvoiceCurrency: 1250,
        paymentDate: '2026-10-17',
        accountingMethod: 'accrual',
        entityType: 'enskild_firma',
        settlementAccountNumber: '1517',
        paymentSource: 'manual',
        recognizeSaleAtPayment: true,
        voucherSeries: 'T',
      },
    )

    expect(result).toMatchObject({ ok: true })
    expect(postedInput()).toMatchObject({ source_type: 'invoice_cash_payment', voucher_series: 'T' })

    vi.mocked(createJournalEntry).mockClear()
    await settle('accrual')
    expect(postedInput()).not.toHaveProperty('voucher_series')
  })

  it('regression: without the flag a faktureringsmetoden payment still clears 1510', async () => {
    const result = await settle('accrual', issuedUnbooked(), false)

    expect(result).toMatchObject({ ok: true, newStatus: 'paid' })
    const input = postedInput()
    expect(input.source_type).toBe('invoice_paid')
    expect(shape(input)).toEqual([
      { account: '1510', debit: 0, credit: 1250 },
      { account: '1940', debit: 1250, credit: 0 },
    ])
  })

  it('never books the sale twice: an invoice with its own verifikat clears 1510 even with the flag', async () => {
    const result = await settle('accrual', issuedUnbooked({ journal_entry_id: 'je-registration' } as Partial<Invoice>))

    expect(result).toMatchObject({ ok: true })
    const input = postedInput()
    expect(input.source_type).toBe('invoice_paid')
    expect(shape(input).map((line) => line.account)).toEqual(['1510', '1940'])
  })

  it('refuses a part payment under faktureringsmetoden too: the cash entry books the whole invoice', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await settleInvoicePayment(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      invoice: issuedUnbooked(),
      paymentAmountInInvoiceCurrency: 500,
      paymentDate: '2026-10-17',
      accountingMethod: 'accrual',
      entityType: 'enskild_firma',
      settlementAccountNumber: '1930',
      recognizeSaleAtPayment: true,
    })

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED' })
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
  })
})

/**
 * No bank row says what arrived: a person says that the invoice is paid, so
 * the payment account takes the "Att betala" the invoice prints and 3740 the
 * öre, as the payment dialog proposes and as 1510 carries under
 * faktureringsmetoden (#4137).
 */
describe('settleInvoicePayment: a cash entry without a bank row books the invoice at its "Att betala"', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(findFiscalPeriod).mockResolvedValue('fp-2026')
    vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-cash' } as never)
  })

  function oreInvoice(net: number, overrides: Partial<Invoice> = {}, row: Partial<InvoiceItem> = {}) {
    const vat = roundOre(net * 0.25)
    const total = roundOre(net + vat)
    return issuedUnbooked({
      subtotal: net,
      vat_amount: vat,
      total,
      remaining_amount: roundOre(total - (overrides.deduction_total ?? 0)),
      ore_rounding: true,
      items: [{ ...item, unit_price: net, line_total: net, vat_amount: vat, ...row } as InvoiceItem],
      ...overrides,
    })
  }

  /** `reads`: what the company's setting and its 3740 answer, in that order, before the payment is written. */
  async function pay(
    invoice: ReturnType<typeof oreInvoice>,
    params: Partial<SettleInvoicePaymentParams> = {},
    reads: { data: unknown; error?: unknown }[] = [{ data: { is_active: true } }],
  ) {
    const mock = createQueuedMockSupabase()
    reads.forEach((read) => mock.enqueue(read))
    mock.enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments insert
    mock.enqueue({ data: [{ id: 'inv-1' }] }) // CAS update to paid
    const result = await settleInvoicePayment(mock.supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      invoice,
      paymentAmountInInvoiceCurrency: Number(invoice.remaining_amount),
      paymentDate: '2026-10-17',
      accountingMethod: 'cash',
      entityType: 'enskild_firma',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
      ...params,
    })
    return { result, mock }
  }

  const doors = [
    ['a kontantfaktura under faktureringsmetoden', { accountingMethod: 'accrual', recognizeSaleAtPayment: true }],
    ['a kontantfaktura under kontantmetoden', { accountingMethod: 'cash', recognizeSaleAtPayment: true }],
    ['Markera som betald without own rows under kontantmetoden', { accountingMethod: 'cash' }],
  ] as const

  describe.each(doors)('%s', (_name, params) => {
    it('687,50 is paid with 688: the 0,50 up is credited 3740, revenue and moms are untouched', async () => {
      const { result, mock } = await pay(oreInvoice(550), params)

      expect(result).toMatchObject({ ok: true, newStatus: 'paid', newRemaining: 0, newPaidAmount: 687.5 })
      expect(shape(postedInput())).toEqual([
        { account: '1930', debit: 688, credit: 0 },
        { account: '2611', debit: 0, credit: 137.5 },
        { account: '3001', debit: 0, credit: 550 },
        { account: '3740', debit: 0, credit: 0.5 },
      ])
      // The invoice says it rounds: the company's setting is not asked.
      expect(mock.findCall('company_settings', 'select')).toBeUndefined()
    })

    it('687,40 is paid with 687: the 0,40 down is debited 3740', async () => {
      await pay(oreInvoice(549.92), params)

      expect(shape(postedInput())).toEqual([
        { account: '1930', debit: 687, credit: 0 },
        { account: '2611', debit: 0, credit: 137.48 },
        { account: '3001', debit: 0, credit: 549.92 },
        { account: '3740', debit: 0.4, credit: 0 },
      ])
    })

    it('an invoice that states its öre is paid with them', async () => {
      await pay(oreInvoice(550, { ore_rounding: false }), params, [])

      expect(shape(postedInput())).toEqual([
        { account: '1930', debit: 687.5, credit: 0 },
        { account: '2611', debit: 0, credit: 137.5 },
        { account: '3001', debit: 0, credit: 550 },
      ])
    })

    it("an invoice without a choice of its own follows the company's setting", async () => {
      const invoice = oreInvoice(550, { ore_rounding: null })

      await pay(invoice, params, [{ data: { ore_rounding: true } }, { data: null }])
      expect(shape(postedInput())).toContainEqual({ account: '1930', debit: 688, credit: 0 })

      vi.mocked(createJournalEntry).mockClear()
      await pay(invoice, params, [{ data: { ore_rounding: false } }])
      expect(shape(postedInput())).toContainEqual({ account: '1930', debit: 687.5, credit: 0 })
    })

    it.each([
      ['688 that was shown rounded', true, 688],
      ['687,50 that was shown with its öre', false, 687.5],
    ] as const)('an approved payment is booked at the %s, whatever is set now', async (_name, shown, bank) => {
      for (const ore_rounding of [null, true] as const) {
        vi.mocked(createJournalEntry).mockClear()
        const { result, mock } = await pay(oreInvoice(550, { ore_rounding }), { ...params, oreRoundingShown: shown }, [])

        expect(result).toMatchObject({ ok: true, newStatus: 'paid' })
        expect(shape(postedInput())).toContainEqual({ account: '1930', debit: bank, credit: 0 })
        expect(mock.findCall('company_settings', 'select')).toBeUndefined()
        expect(mock.findCall('chart_of_accounts', 'select')).toBeUndefined()
      }
    })

    it('an invoice that states its öre is booked with them, also when an approver was shown whole kronor', async () => {
      await pay(oreInvoice(550, { ore_rounding: false }), { ...params, oreRoundingShown: true }, [])

      expect(shape(postedInput())).toEqual([
        { account: '1930', debit: 687.5, credit: 0 },
        { account: '2611', debit: 0, credit: 137.5 },
        { account: '3001', debit: 0, credit: 550 },
      ])
    })

    it('a company that has switched 3740 off books the exact total: the engine refuses the account', async () => {
      const { result } = await pay(oreInvoice(550), params, [{ data: { is_active: false } }])

      expect(result).toMatchObject({ ok: true, newStatus: 'paid' })
      expect(shape(postedInput()).map((line) => line.account)).toEqual(['1930', '2611', '3001'])
    })

    it('never guesses the setting: a failed read books nothing', async () => {
      const { result } = await pay(oreInvoice(550, { ore_rounding: null }), params, [
        { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
      ])

      expect(result).toMatchObject({ ok: false, code: 'INVOICE_PAID_BOOK_FAILED' })
      expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
    })

    it.each([550, 549.92, 1000])('the payment account takes what the invoice prints, net %s', async (net) => {
      const invoice = oreInvoice(net)
      await pay(invoice, params, net === 1000 ? [] : undefined)

      const bank = shape(postedInput()).find((line) => line.account === '1930')
      expect(bank).toEqual({ account: '1930', debit: getAmountToPay(invoice, null).toPay, credit: 0 })
    })

    it('a ROT invoice: the customer pays the rounded total less the deduction', async () => {
      const deduction = { deduction_type: 'rot', deduction_amount: 206.25, work_type: 'bygg' } as Partial<InvoiceItem>
      const invoice = oreInvoice(550, { deduction_total: 206.25 }, deduction)
      await pay(invoice, params)

      const lines = shape(postedInput())
      expect(getAmountToPay(invoice, null).toPay).toBe(481.75)
      expect(lines).toContainEqual({ account: '1930', debit: 481.75, credit: 0 })
      expect(lines).toContainEqual({ account: '3740', debit: 0, credit: 0.5 })
      expect(sumOre(lines.map((line) => line.debit))).toBe(sumOre(lines.map((line) => line.credit)))
    })
  })

  it('Markera som betald on an invoice that did not go out from here books its exact total', async () => {
    vi.mocked(isPaidAsPrinted).mockResolvedValueOnce(false)
    await pay(oreInvoice(550), {})

    expect(isPaidAsPrinted).toHaveBeenCalledWith('company-1', 'inv-1')
    expect(shape(postedInput())).toEqual([
      { account: '1930', debit: 687.5, credit: 0 },
      { account: '2611', debit: 0, credit: 137.5 },
      { account: '3001', debit: 0, credit: 550 },
    ])
  })

  it('never guesses whose invoice it is: a failed read books nothing', async () => {
    vi.mocked(isPaidAsPrinted).mockRejectedValueOnce(new Error('statement timeout'))
    const { result } = await pay(oreInvoice(550), {})

    expect(result).toMatchObject({ ok: false, code: 'INVOICE_PAID_BOOK_FAILED' })
    expect(vi.mocked(createJournalEntry)).not.toHaveBeenCalled()
  })

  it.each([
    ['a kontantfaktura: it is issued with its payment', { recognizeSaleAtPayment: true }],
    ['an approval: the person was shown what is booked', { oreRoundingShown: true }],
    ['a payment the collections provider reports', { paymentSource: 'collections' }],
  ] as const)('does not ask whose invoice it is for %s', async (_name, params) => {
    await pay(oreInvoice(550), params)

    expect(isPaidAsPrinted).not.toHaveBeenCalled()
  })

  it.each([
    ['without öre', oreInvoice(1000), []],
    ['that states its öre', oreInvoice(550, { ore_rounding: false }), []],
    ['of a company that has switched 3740 off', oreInvoice(550), [{ data: { is_active: false } }]],
  ])('does not ask whose invoice it is for one %s: there is one amount to pay', async (_name, invoice, reads) => {
    const { result } = await pay(invoice, {}, reads)

    expect(result).toMatchObject({ ok: true, newStatus: 'paid' })
    expect(isPaidAsPrinted).not.toHaveBeenCalled()
  })

  it('books what the payment dialog proposes for the same invoice', async () => {
    for (const net of [550, 549.92, 1000]) {
      vi.mocked(createJournalEntry).mockClear()
      const invoice = oreInvoice(net)
      await pay(invoice, {}, net === 1000 ? [] : undefined)

      const proposed = proposePaymentLines({
        invoice,
        accountingMethod: 'cash',
        entityType: 'enskild_firma',
        paymentAccount: '1930',
        companyOreRounding: true,
      })
        .map((line) => ({
          account: line.account_number,
          debit: Number(line.debit_amount) || 0,
          credit: Number(line.credit_amount) || 0,
        }))
        .sort((a, b) => a.account.localeCompare(b.account))
      expect(shape(postedInput())).toEqual(proposed)
    }
  })

  it('a payment the collections provider reports is booked at what it collected, never rounded', async () => {
    await pay(oreInvoice(550), { paymentSource: 'collections', settlementAccountNumber: '1681' }, [])

    expect(shape(postedInput())).toEqual([
      { account: '1681', debit: 687.5, credit: 0 },
      { account: '2611', debit: 0, credit: 137.5 },
      { account: '3001', debit: 0, credit: 550 },
    ])
  })

  it('an invoice in euro has no öre to round', async () => {
    const invoice = oreInvoice(550, { currency: 'EUR', exchange_rate: 11, total_sek: 7562.5 })
    await pay(invoice, { recognizeSaleAtPayment: true }, [])

    expect(shape(postedInput()).map((line) => line.account)).toEqual(['1930', '2611', '3001'])
  })

  it("a received självfaktura is paid as the buyer's document states it", async () => {
    await pay(oreInvoice(550, { is_self_billed: true, invoice_number: null, external_invoice_number: 'S2263' }), {}, [])

    expect(shape(postedInput())).toEqual([
      { account: '1930', debit: 687.5, credit: 0 },
      { account: '2611', debit: 0, credit: 137.5 },
      { account: '3001', debit: 0, credit: 550 },
    ])
  })

  /**
   * An invoice with a verifikat of its own clears 1510. Its issue books the
   * rounding there since 1510 follows the "Att betala"; the exact amount
   * stands there for a ROT/RUT invoice, for one issued before that, and for a
   * kontantmetod invoice carried over the year end.
   */
  describe('a payment that clears 1510', () => {
    const DEDUCTION = { deduction_type: 'rot', deduction_amount: 206.25, work_type: 'bygg' } as Partial<InvoiceItem>
    const ACCOUNT_ON = { data: { is_active: true } }
    const clears = (sek: number) => ({ data: { ok: true, sek } })
    /** The payments a part-paid invoice has so far: none whose verifikat holds öre. */
    const NO_ORE = { data: [] }
    const booked = (net: number, overrides: Partial<Invoice> = {}, row: Partial<InvoiceItem> = {}) =>
      oreInvoice(net, { journal_entry_id: 'je-sale', ...overrides } as Partial<Invoice>, row)
    const accrual = { accountingMethod: 'accrual' } as const

    it.each([
      [550, 687.5, [['1510', 0, 687.5], ['1930', 688, 0], ['3740', 0, 0.5]]],
      [549.92, 687.4, [['1510', 0, 687.4], ['1930', 687, 0], ['3740', 0.4, 0]]],
    ] as const)('net %s, 1510 at the exact %s: the payment account takes the "Att betala", 3740 the öre', async (net, carried, expected) => {
      const { result } = await pay(booked(net), accrual, [clears(carried), ACCOUNT_ON])

      expect(result).toMatchObject({ ok: true, newStatus: 'paid', newRemaining: 0, newPaidAmount: carried })
      expect(shape(postedInput()).map((line) => [line.account, line.debit, line.credit])).toEqual(expected)
    })

    it('an invoice that did not go out from here is cleared at its exact total', async () => {
      vi.mocked(isPaidAsPrinted).mockResolvedValueOnce(false)
      await pay(booked(550), accrual, [clears(687.5), ACCOUNT_ON])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 687.5 },
        { account: '1930', debit: 687.5, credit: 0 },
      ])
    })

    it.each([
      ['a total under half a krona', booked(0.32), 0.4],
      ["a ROT invoice whose customer's share is under the öre that round away", booked(549.92, { deduction_total: 687.1 }, { ...DEDUCTION, deduction_amount: 687.1 }), 0.3],
    ])('%s is paid with its öre: rounded, nothing would be left to pay', async (_name, invoice, carried) => {
      await pay(invoice, accrual, [clears(carried), ACCOUNT_ON])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: carried },
        { account: '1930', debit: carried, credit: 0 },
      ])
    })

    it('1510 at the rounded amount: the issue booked the öre, so the payment books none and nothing is asked', async () => {
      const { mock } = await pay(booked(550), accrual, [clears(688)])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 688 },
        { account: '1930', debit: 688, credit: 0 },
      ])
      expect(mock.findCall('chart_of_accounts', 'select')).toBeUndefined()
      expect(isPaidAsPrinted).not.toHaveBeenCalled()
    })

    it('a ROT invoice: 1510 gives up the customer share, the payment account takes the rounded total less the deduction', async () => {
      const invoice = booked(550, { deduction_total: 206.25 }, DEDUCTION)
      await pay(invoice, accrual, [clears(481.25), ACCOUNT_ON])

      expect(getAmountToPay(invoice, null).toPay).toBe(481.75)
      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 481.25 },
        { account: '1930', debit: 481.75, credit: 0 },
        { account: '3740', debit: 0, credit: 0.5 },
      ])
    })

    it('a kontantmetod invoice carried over the year end is cleared the same way', async () => {
      await pay(booked(550), { accountingMethod: 'cash' }, [clears(687.5), ACCOUNT_ON])

      expect(shape(postedInput()).map((line) => [line.account, line.debit, line.credit])).toEqual([
        ['1510', 0, 687.5], ['1930', 688, 0], ['3740', 0, 0.5],
      ])
    })

    it.each([
      [550, 387.5, [['1510', 0, 387.5], ['1930', 388, 0], ['3740', 0, 0.5]]],
      [549.92, 387.4, [['1510', 0, 387.4], ['1930', 387, 0], ['3740', 0.4, 0]]],
    ] as const)('net %s with 300 paid: the payment account takes what is left of the "Att betala", and 1510 is closed', async (net, open, expected) => {
      const invoice = booked(net, { paid_amount: 300, remaining_amount: open, status: 'partially_paid' })
      const { result } = await pay(invoice, accrual, [clears(open), NO_ORE, ACCOUNT_ON])

      expect(result).toMatchObject({ ok: true, newStatus: 'paid', newRemaining: 0, newPaidAmount: invoice.total })
      expect(shape(postedInput()).map((line) => [line.account, line.debit, line.credit])).toEqual(expected)
    })

    it('the rest of a part-paid invoice whose issue booked the öre: 1510 carries what is left to pay', async () => {
      await pay(booked(550, { paid_amount: 300, remaining_amount: 387.5, status: 'partially_paid' }), accrual, [clears(388), NO_ORE])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 388 },
        { account: '1930', debit: 388, credit: 0 },
      ])
    })

    it('a part payment says what arrived, so the payments before it are not read', async () => {
      const invoice = booked(550, { paid_amount: 300, remaining_amount: 387.5, status: 'partially_paid' })
      const { result } = await pay(invoice, { ...accrual, paymentAmountInInvoiceCurrency: 100 }, [clears(387.5), ACCOUNT_ON])

      expect(result).toMatchObject({ ok: true, newStatus: 'partially_paid', newRemaining: 287.5, newPaidAmount: 400 })
      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 100 },
        { account: '1930', debit: 100, credit: 0 },
      ])
    })

    it('öre that one of its payments has taken are not booked again', async () => {
      // 300 and 388 paid of the 688 it asks for, and the 300 undone: 300 is left, and 3740 has its 0,50.
      const last = { id: 'ip-last', invoice_id: 'inv-1', amount: 387.5, currency: 'SEK', journal_entry_id: 'je-last' }
      const lines = [
        { account_number: '1930', debit_amount: 388, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 387.5 },
        { account_number: '3740', debit_amount: 0, credit_amount: 0.5 },
      ]
      await pay(booked(550, { paid_amount: 387.5, remaining_amount: 300, status: 'partially_paid' }), accrual, [
        clears(300),
        { data: [last] },
        { data: [last] },
        { data: [{ entry_id: 'je-last' }] },
        { data: { status: 'posted', lines } },
        ACCOUNT_ON,
      ])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 300 },
        { account: '1930', debit: 300, credit: 0 },
      ])
    })

    it('the rest of a part-paid invoice that did not go out from here is paid as it stands', async () => {
      vi.mocked(isPaidAsPrinted).mockResolvedValueOnce(false)
      await pay(booked(550, { paid_amount: 300, remaining_amount: 387.5, status: 'partially_paid' }), accrual, [clears(387.5), NO_ORE, ACCOUNT_ON])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 387.5 },
        { account: '1930', debit: 387.5, credit: 0 },
      ])
    })

    it('a deduction Skatteverket has refused is the customer\'s to pay, and the rest is what is left of the rounded total', async () => {
      const rest = { deduction_total: 100, paid_amount: 50, remaining_amount: 637.5, status: 'partially_paid' } as const
      await pay(booked(550, { ...rest, deduction_reclaimed_total: 100 } as Partial<Invoice>), accrual, [clears(637.5), NO_ORE, ACCOUNT_ON])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 637.5 },
        { account: '1930', debit: 638, credit: 0 },
        { account: '3740', debit: 0, credit: 0.5 },
      ])

      // Without the refused part the row does not say what is the customer's to pay: nothing is rounded on it.
      vi.mocked(createJournalEntry).mockClear()
      await pay(booked(550, rest as Partial<Invoice>), accrual, [clears(637.5), NO_ORE])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 637.5 },
        { account: '1930', debit: 637.5, credit: 0 },
      ])
    })

    it('an approved payment is booked as it was shown, whatever is set now', async () => {
      const paid = async (shown: boolean, overrides: Partial<Invoice> = {}, carried = 687.5) => {
        vi.mocked(createJournalEntry).mockClear()
        const reads = [clears(carried), ...(overrides.status === 'partially_paid' ? [NO_ORE] : [])]
        const { mock } = await pay(booked(550, overrides), { ...accrual, oreRoundingShown: shown }, reads)
        expect(mock.findCall('company_settings', 'select')).toBeUndefined()
        expect(mock.findCall('chart_of_accounts', 'select')).toBeUndefined()
        return shape(postedInput()).map((line) => [line.account, line.debit, line.credit])
      }

      for (const ore_rounding of [null, true] as const) {
        expect(await paid(true, { ore_rounding })).toEqual([['1510', 0, 687.5], ['1930', 688, 0], ['3740', 0, 0.5]])
        expect(await paid(false, { ore_rounding })).toEqual([['1510', 0, 687.5], ['1930', 687.5, 0]])
      }
      // Part-paid since it was shown: what is left of the amount shown.
      const since = { paid_amount: 300, remaining_amount: 387.5, status: 'partially_paid' } as const
      expect(await paid(true, since, 387.5)).toEqual([['1510', 0, 387.5], ['1930', 388, 0], ['3740', 0, 0.5]])
      expect(await paid(false, since, 387.5)).toEqual([['1510', 0, 387.5], ['1930', 387.5, 0]])
    })

    it('what a credit note left of an unpaid invoice is paid as it stands: it lowers the remaining amount alone', async () => {
      const { result } = await pay(booked(550, { remaining_amount: 500 }), accrual, [clears(500)])

      expect(result).toMatchObject({ ok: true, newStatus: 'paid', newRemaining: 0 })
      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 500 },
        { account: '1930', debit: 500, credit: 0 },
      ])
    })

    it.each([
      ['an invoice that states its öre', { ore_rounding: false }, {}, []],
      ['a company that has switched 3740 off', {}, {}, [{ data: { is_active: false } }]],
      ['a received självfaktura', { is_self_billed: true, invoice_number: null, external_invoice_number: 'S2263' }, {}, []],
      ['a payment the card provider reports', {}, { paymentSource: 'stripe', externalRef: 'ch_1' }, []],
    ] as const)('%s: the exact amount', async (_name, overrides, params, reads) => {
      await pay(booked(550, overrides as Partial<Invoice>), { ...accrual, ...params }, [clears(687.5), ...reads])

      expect(shape(postedInput())).toEqual([
        { account: '1510', debit: 0, credit: 687.5 },
        { account: '1930', debit: 687.5, credit: 0 },
      ])
    })

    it('books what the payment dialog proposes for the same invoice', async () => {
      const partPaid = booked(550, { paid_amount: 300, remaining_amount: 387.5, status: 'partially_paid' })
      const cases = [
        { invoice: booked(550), carried: 687.5, reads: [ACCOUNT_ON] },
        { invoice: booked(549.92), carried: 687.4, reads: [ACCOUNT_ON] },
        { invoice: booked(550), carried: 688, issueOre: true, reads: [] },
        { invoice: partPaid, carried: 387.5, reads: [NO_ORE, ACCOUNT_ON] },
        { invoice: partPaid, carried: 388, issueOre: true, reads: [NO_ORE] },
        { invoice: booked(550, { deduction_total: 206.25 }, DEDUCTION), carried: 481.25, reads: [ACCOUNT_ON] },
        { invoice: booked(550, { remaining_amount: 500 }), carried: 500, reads: [] },
        { invoice: booked(550, { is_self_billed: true, invoice_number: null, external_invoice_number: 'S2263' }), carried: 687.5, reads: [] },
      ]
      for (const { invoice, carried, issueOre, reads } of cases) {
        vi.mocked(createJournalEntry).mockClear()
        await pay(invoice, accrual, [clears(carried), ...reads])

        const proposed = proposePaymentLines({
          // The dialog asks carriedSekOf too: null unless the issue booked the öre.
          invoice: { ...invoice, carried_sek: issueOre ? carried : null },
          accountingMethod: 'accrual',
          entityType: 'enskild_firma',
          paymentAccount: '1930',
          companyOreRounding: true,
        })
          .map((line) => ({
            account: line.account_number,
            debit: Number(line.debit_amount) || 0,
            credit: Number(line.credit_amount) || 0,
          }))
          .sort((a, b) => a.account.localeCompare(b.account))
        expect(shape(postedInput())).toEqual(proposed)
      }
    })
  })
})
