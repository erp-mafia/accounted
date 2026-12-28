/**
 * An agent's staged bank payments of supplier invoices
 * (prepare_payment_orders) as the person reviews them, rendered under both
 * catalogues.
 *
 * Before: the review fell to the generic preview, which shows only labelled
 * facts, so the person approved the drafts seeing the total and the currency
 * and never who was paid or to which account. Now it lists each payment as
 * the salary review does (SalaryPayeeList): the supplier, the account (a
 * bankgiro or plusgiro whole, an account number masked), the amount, and the
 * total.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { looksSwedish } from '@/scripts/checks/swedish-ui-literal.mjs'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { formatCurrency } from '@/lib/utils'
import type { PendingOperation } from '@/types'
import { OperationPreview } from '../OperationPreview'
import { ReviewAmount } from '../ProposalReview'
import { headlineAmount } from '../review-model'
import { SupplierPayeeList, stagedSupplierPayees } from '@/components/payments/SupplierPayeeList'
import { stagedPersonApproval } from '@/components/payments/PersonApprovalPayeeList'

/** One line of the dry run of lib/payments/orders/prepare.ts, as staging stores it. */
const line = (id: string, supplier: string, amount: number, payee: Record<string, string>, currency = 'SEK') => ({
  supplier_invoice_id: id,
  supplier_name: supplier,
  supplier_invoice_number: `INV-${id.slice(-1)}`,
  amount,
  currency,
  requested_execution_date: '2026-12-10',
  date_moved_from: null,
  payee,
  reference: { type: 'message', value: `INV-${id.slice(-1)}` },
  warnings: [],
  alternative_payee: null,
})

// English-neutral names and made-up accounts, so whatever reads as Swedish is the UI's.
const PREVIEW = {
  cash_account_id: '22222222-2222-4222-8222-222222222222',
  debtor: { bank_name: 'SEB', bic: 'ESSESESS' },
  lines: [
    line('33333333-3333-4333-8333-333333333331', 'Northwind Traders', 12500, { type: 'bankgiro', label: 'BG 5050-1055', source: 'supplier' }),
    line('33333333-3333-4333-8333-333333333332', 'Fabrikam Inc', 3420.5, { type: 'bank_account', label: '6000 123456789', source: 'supplier' }),
    line('33333333-3333-4333-8333-333333333333', 'Contoso Ltd', 899, { type: 'plusgiro', label: 'PG 12345-6', source: 'invoice' }),
  ],
  skipped: [],
  total_amount: 16819.5,
  currency: 'SEK',
  replaces_drafts: 0,
  payee_check: 'decided by the database at creation; a new or changed account is confirmed by a person at approval',
}

/** An amount as visibleText reads it: its spaces normalised. */
const money = (amount: number, currency = 'SEK') => formatCurrency(amount, currency).replace(/\s+/g, ' ')

const html = (locale: 'sv' | 'en', template: boolean, preview: Record<string, unknown> = PREVIEW) =>
  renderInLocale(
    createElement(OperationPreview, { op: { operation_type: 'prepare_payment_orders', preview_data: preview }, detail: true, template }),
    locale,
  )

const review = (locale: 'sv' | 'en', template: boolean, preview: Record<string, unknown> = PREVIEW) =>
  visibleText(html(locale, template, preview))

describe("an agent's staged supplier payments, as the person reviews them", () => {
  it.each([false, true])('lists each payment: the supplier, the account, the amount, and the total (template %s)', (template) => {
    for (const locale of ['sv', 'en'] as const) {
      const text = review(locale, template).join(' | ')
      expect(text).toContain('Northwind Traders')
      expect(text).toContain('BG 5050-1055')
      expect(text).toContain(money(12500))
      expect(text).toContain('Fabrikam Inc')
      expect(text).toContain('6000-****6789')
      expect(text).toContain(money(3420.5))
      expect(text).toContain('Contoso Ltd')
      expect(text).toContain('PG 12345-6')
      expect(text).toContain(money(899))
      expect(text).toContain(money(16819.5))
      expect(text).toContain(locale === 'sv' ? 'Totalt' : 'Total')
    }
  })

  it('never shows an account number in full, and keeps the list out of session replays', () => {
    for (const template of [false, true]) {
      const page = html('en', template)
      expect(page).not.toContain('123456789')
      expect(page).toContain('6000-****6789')
    }
    const list = renderInLocale(createElement(SupplierPayeeList, stagedSupplierPayees(PREVIEW)!), 'sv')
    expect(list).toMatch(/^<div[^>]*data-ph-mask=""/)
  })

  it('names a payment whose invoice looks paid already, in a proposed payment file too', () => {
    const sign = { code: 'unmatched_bank_row', transaction_id: 'tx-1', date: '2026-12-08', text: 'INTERNET BET 1' }
    const paid = { ...PREVIEW, lines: PREVIEW.lines.map((stated, i) => ({ ...stated, looks_paid: i === 0 ? [sign] : [] })) }
    // The dry run of lib/payments/batch-operations.ts, whose items the plain review does not list.
    const file = {
      format: 'pain001', currency: 'SEK', item_count: 2, total_amount: 15920.5,
      items: PREVIEW.lines.slice(0, 2).map((stated, i) => ({ supplier_invoice_id: stated.supplier_invoice_id, payee_name: stated.supplier_name, amount: stated.amount, looks_paid: i === 0 ? [sign] : [] })),
    }
    const batch = (locale: 'sv' | 'en') =>
      visibleText(renderInLocale(createElement(OperationPreview, { op: { operation_type: 'create_supplier_payment_batch', preview_data: file }, detail: true, template: false }), locale))
    for (const [locale, words] of [['sv', 'Fakturan från Northwind Traders'], ['en', 'The invoice from Northwind Traders']] as const) {
      for (const text of [review(locale, false, paid).join(' | '), batch(locale).join(' | ')]) {
        expect(text).toContain(words)
        expect(text).toContain('2026-12-08')
        expect(text).toContain('INTERNET BET 1')
        expect(text).toContain(money(12500))
      }
      // A proposal staged before the check says nothing of it.
      expect(review(locale, false).join(' | ')).not.toContain(words)
    }
    expect(batch('en').join(' | ')).toContain(money(15920.5))
  })

  it('reads nothing Swedish under the English catalogue but the data it pays', () => {
    expect(review('en', false).filter((text) => looksSwedish(text))).toEqual([])
    expect(review('en', true).filter((text) => looksSwedish(text))).toEqual([])
  })

  it('masks a payment abroad to the IBAN country, check digits and last four, and gives no total across currencies', () => {
    const abroad = {
      ...PREVIEW,
      lines: [
        PREVIEW.lines[0],
        line('33333333-3333-4333-8333-333333333334', 'Tailspin GmbH', 1200, { type: 'iban', label: 'DE00 1234 5678 9012 3456 78 (TESTDEFFXXX)', source: 'supplier' }, 'EUR'),
      ],
      total_amount: 13700,
    }
    const page = html('en', false, abroad)
    const text = visibleText(page).join(' | ')
    expect(text).toContain('Tailspin GmbH')
    expect(text).toContain('DE00 **** 5678')
    expect(page).not.toContain('1234 5678 9012')
    expect(text).toContain(money(1200, 'EUR'))
    expect(text).toContain(money(12500))
    // 13 700 adds euro to kronor: no total rather than a wrong one.
    expect(text).not.toContain(money(13700))
    expect(text).not.toContain('Total')
  })

  it('keeps the plain review for a payment in to the skattekonto, which states no lines', () => {
    const skattekonto = {
      cash_account_id: '22222222-2222-4222-8222-222222222222',
      debtor: { bank_name: 'SEB', bic: 'ESSESESS' },
      amount: 25340,
      currency: 'SEK',
      requested_execution_date: '2026-12-11',
      date_moved_from: null,
      payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Skatteverket' },
      reference: { type: 'ocr', value: '1234567897' },
      warnings: [],
      replaces_drafts: 0,
    }
    expect(stagedSupplierPayees(skattekonto)).toBeNull()
    const text = review('sv', false, skattekonto)
    // The generic preview's labelled facts, as before.
    expect(text).toContain('Belopp')
    expect(text.join(' | ')).toContain(money(25340))
  })

  it('keeps the plain review, never the number, when a line does not state its payment whole', () => {
    // A label in a form the preview does not write: shown nowhere rather than in full.
    const unknownLabel = { ...PREVIEW, lines: [{ ...PREVIEW.lines[1], payee: { type: 'bank_account', label: '6000-123456789', source: 'supplier' } }] }
    expect(stagedSupplierPayees(unknownLabel)).toBeNull()
    const page = html('en', false, unknownLabel)
    expect(page).not.toContain('123456789')
    expect(visibleText(page)).toContain('Total amount')
    expect(visibleText(page).join(' | ')).toContain(money(16819.5))

    expect(stagedSupplierPayees({ ...PREVIEW, lines: [{ ...PREVIEW.lines[0], amount: '12500.00' }] })).toBeNull()
    expect(stagedSupplierPayees({ ...PREVIEW, lines: [{ ...PREVIEW.lines[0], payee: { type: 'swish', label: '123 456 78 90' } }] })).toBeNull()
    expect(stagedSupplierPayees({ ...PREVIEW, lines: [] })).toBeNull()
    expect(stagedSupplierPayees({ ...PREVIEW, total_amount: undefined })).toBeNull()
    expect(stagedSupplierPayees(null)).toBeNull()
  })
})

// The amount above the review (ReviewAmount, in the drawer and the full-page
// review) and in the proposal's row on /pending: both read headlineAmount.
// The preview's total_amount adds every line whatever its currency, so a
// payment abroad beside kronor ones read as one sum in kronor.
describe("the amount at the head of the review and on the proposal's row", () => {
  const proposal = (preview: Record<string, unknown>) =>
    ({ id: 'op-1', operation_type: 'prepare_payment_orders', preview_data: preview, risk_level: 'high' }) as unknown as PendingOperation
  const head = (preview: Record<string, unknown>, locale: 'sv' | 'en') =>
    visibleText(renderInLocale(createElement(ReviewAmount, { op: proposal(preview) }), locale)).join(' | ')

  const abroad = (lines: Array<ReturnType<typeof line>>, total: number, currency: string) => ({
    ...PREVIEW,
    lines,
    total_amount: total,
    currency,
  })
  const TAILSPIN = line('33333333-3333-4333-8333-333333333334', 'Tailspin GmbH', 1200, { type: 'iban', label: 'DE00 1234 5678 9012 3456 78 (TESTDEFFXXX)', source: 'supplier' }, 'EUR')
  const WINGTIP = line('33333333-3333-4333-8333-333333333335', 'Wingtip AG', 800, { type: 'iban', label: 'DE00 9876 5432 1098 7654 32 (TESTDEFFXXX)', source: 'supplier' }, 'EUR')

  it('is the total when every payment is in kronor', () => {
    expect(headlineAmount(proposal(PREVIEW))).toEqual({ value: 16819.5, currency: 'SEK' })
    for (const locale of ['sv', 'en'] as const) expect(head(PREVIEW, locale)).toBe(money(16819.5))
  })

  it('is left out when a payment abroad sits beside kronor ones, as the list leaves out its total', () => {
    // 12 500 kr and 1 200 EUR: total_amount 13 700 adds euro to kronor.
    const mixed = abroad([PREVIEW.lines[0], TAILSPIN], 13700, 'SEK')
    expect(headlineAmount(proposal(mixed))).toBeNull()
    for (const locale of ['sv', 'en'] as const) expect(head(mixed, locale)).toBe('')
    expect(stagedSupplierPayees(mixed)?.total).toBeNull()
    // The same when the euro payment is the batch's first line, whose currency the preview names.
    expect(headlineAmount(proposal(abroad([TAILSPIN, PREVIEW.lines[0]], 13700, 'EUR')))).toBeNull()
  })

  it('lists each payment, with no total and no headline, when the dry run states none (total_amount null)', () => {
    // A batch staged since the dry run leaves a sum across currencies out.
    const mixed = { ...PREVIEW, lines: [PREVIEW.lines[0], TAILSPIN], total_amount: null, currency: 'SEK' }
    expect(stagedSupplierPayees(mixed)).toEqual({
      payees: [
        { key: PREVIEW.lines[0].supplier_invoice_id, name: 'Northwind Traders', account: 'BG 5050-1055', amount: 12500, currency: 'SEK' },
        { key: TAILSPIN.supplier_invoice_id, name: 'Tailspin GmbH', account: 'DE00 **** 5678', amount: 1200, currency: 'EUR' },
      ],
      total: null,
    })
    expect(headlineAmount(proposal(mixed))).toBeNull()
    for (const locale of ['sv', 'en'] as const) {
      expect(head(mixed, locale)).toBe('')
      const text = review(locale, false, mixed).join(' | ')
      expect(text).toContain('Tailspin GmbH')
      expect(text).toContain(money(1200, 'EUR'))
      expect(text).toContain(money(12500))
      expect(text).not.toContain(locale === 'sv' ? 'Totalt' : 'Total')
    }
  })

  it('is the total in its currency when every payment is abroad in one currency', () => {
    const euro = abroad([TAILSPIN, WINGTIP], 2000, 'EUR')
    expect(headlineAmount(proposal(euro))).toEqual({ value: 2000, currency: 'EUR' })
    expect(head(euro, 'sv')).toBe(money(2000, 'EUR'))
    expect(stagedSupplierPayees(euro)?.total).toEqual({ amount: 2000, currency: 'EUR' })
  })
})

describe("an agent's staged approval of bank payments (approve_payment_orders), as the person reviews it", () => {
  /** One payment of the dry run of gnubok_approve_payment_orders, as staging stores it. */
  const order = (id: string, name: string, amount: number, payee: Record<string, string>, currency = 'SEK') => ({
    payment_order_id: id,
    supplier_invoice_id: null,
    invoice_number: null,
    payee: { name, ...payee, check: 'known' },
    amount,
    currency,
    requested_execution_date: '2026-12-11',
    cash_account_id: '22222222-2222-4222-8222-222222222222',
  })

  it('lists each payment with its account masked: an employee account as staged, an IBAN without its BIC to its last four', () => {
    const orders = [
      order('44444444-4444-4444-8444-444444444441', 'Northwind Traders', 12500, { type: 'bankgiro', label: 'BG 5050-1055', source: 'supplier' }),
      order('44444444-4444-4444-8444-444444444442', 'Alex Example', 28000, { type: 'bank_account', label: '6000-****6789', source: 'employee' }),
      order('44444444-4444-4444-8444-444444444443', 'Tailspin GmbH', 1200, { type: 'iban', label: 'DE00 1234 5678 9012 3456 78', source: 'supplier' }, 'EUR'),
    ]
    const page = renderInLocale(
      createElement(OperationPreview, {
        op: { operation_type: 'approve_payment_orders', preview_data: { payment_orders: orders, order_count: 3, total_amount: null, currency: null } },
        detail: true,
        template: false,
      }),
      'en',
    )
    const text = visibleText(page).join(' | ')
    for (const shown of ['Northwind Traders', 'BG 5050-1055', 'Alex Example', '6000-****6789', 'Tailspin GmbH', 'DE00 **** 5678']) {
      expect(text).toContain(shown)
    }
    expect(text).toContain(money(1200, 'EUR'))
    expect(page).not.toContain('1234 5678 9012')
    expect(page).not.toContain('DE00123456789012345678')
  })
})

describe("a person's approval of payments to an account nobody confirmed (approve_payment_orders_new_payee), as they review it", () => {
  /** One payment of the dry run of gnubok_request_payment_approval, its account as the approval queue lists it for the person who decides. */
  const payment = (id: string, name: string, account: string, reason: string, amount: number, extra: Record<string, unknown> = {}) => ({
    payment_order_id: id,
    supplier_invoice_id: null,
    invoice_number: null,
    payee_name: name,
    payee_account: account,
    reason,
    amount,
    currency: 'SEK',
    requested_execution_date: '2026-12-11',
    execution_date: '2026-12-11',
    cash_account_id: '22222222-2222-4222-8222-222222222222',
    paying_account: { name: 'Main account', bank_name: 'SEB', iban: 'SE35 **** 0003' },
    ...extra,
  })
  const PREVIEW = {
    payment_orders: [
      payment('55555555-5555-4555-8555-555555555551', 'Northwind Traders', 'BG 9020-0007', 'changed_account', 12500, { invoice_number: 'INV-7' }),
      payment('55555555-5555-4555-8555-555555555552', 'Alex Example', '6000 123456789', 'first_salary', 28000),
      payment('55555555-5555-4555-8555-555555555553', 'Contoso Ltd', 'PG 12345-6', 'new_account', 899),
    ],
    order_count: 3,
    total_amount: 41399,
    currency: 'SEK',
  }
  const page = (locale: 'sv' | 'en', preview: Record<string, unknown> = PREVIEW) =>
    renderInLocale(
      createElement(OperationPreview, { op: { operation_type: 'approve_payment_orders_new_payee', preview_data: preview }, detail: true, template: false }),
      locale,
    )

  it('lists each payee with the account they confirm in full, why a person approves it, the day, the paying account and the total', () => {
    for (const locale of ['sv', 'en'] as const) {
      const text = visibleText(page(locale)).join(' | ')
      for (const shown of ['Northwind Traders', 'BG 9020-0007', 'Alex Example', '6000 123456789', 'Contoso Ltd', 'PG 12345-6', 'SE35 **** 0003', 'INV-7']) {
        expect(text).toContain(shown)
      }
      expect(text).toContain(money(12500))
      expect(text).toContain(money(41399))
      expect(text).toContain(locale === 'sv' ? 'Första lönen hit' : 'First salary here')
      expect(text).toContain(locale === 'sv' ? 'Annat konto än på kortet' : 'Not the account on the card')
    }
    // Kept out of session replays: the list holds an employee's account in full.
    expect(page('en')).toMatch(/data-ph-mask=""/)
  })

  it('reads nothing Swedish under the English catalogue but the data it pays', () => {
    expect(visibleText(page('en')).filter((text) => looksSwedish(text))).toEqual([])
  })

  it('keeps the plain review when a payment does not state its account whole', () => {
    const partial = { ...PREVIEW, payment_orders: [{ ...PREVIEW.payment_orders[0], payee_account: null }] }
    expect(stagedPersonApproval(partial)).toBeNull()
    expect(stagedPersonApproval({ payment_orders: [{ ...PREVIEW.payment_orders[0], reason: 'whatever' }] })).toBeNull()
    expect(stagedPersonApproval(PREVIEW)?.payments.map((p) => p.payee_account)).toEqual(['BG 9020-0007', '6000 123456789', 'PG 12345-6'])
  })
})
