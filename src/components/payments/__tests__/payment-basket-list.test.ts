import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import { basketPaymentFromOrder, PaymentBasketList, type BasketPayment } from '../PaymentBasketList'
import type { PaymentOrder } from '../payments-client'

/**
 * Before the BankID starts, the signer reads what the bank is asked to pay:
 * payee, account, day, reference and amount, per payment.
 */

const TODAY = '2026-10-14' // a Wednesday

function order(overrides: Partial<PaymentOrder> = {}): PaymentOrder {
  return {
    id: 'order-1',
    status: 'approved',
    amount: 737.5,
    currency: 'SEK',
    requested_execution_date: '2026-10-20',
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_name: 'Exempel Bygg AB',
    payee_source: 'invoice',
    reference_type: 'ocr',
    reference: '4400112233',
    supplier_invoice: null,
    ...overrides,
  } as PaymentOrder
}

function text(payments: BasketPayment[]): string {
  const html = renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: 'sv', messages: { bank_payments: sv.bank_payments }, timeZone: 'Europe/Stockholm' } as never,
      createElement(PaymentBasketList, { payments }),
    ),
  )
  // Intl writes amounts with no-break spaces.
  return html.replace(/<[^>]+>/g, '|').replace(/\s/g, ' ')
}

describe('basketPaymentFromOrder', () => {
  it('states the account, the day and the reference the bank gets', () => {
    expect(basketPaymentFromOrder(order(), TODAY)).toEqual({
      id: 'order-1',
      payee_name: 'Exempel Bygg AB',
      payee_label: 'BG 5050-1055',
      execution_date: '2026-10-20',
      moved_from: null,
      reference_type: 'ocr',
      reference: '4400112233',
      amount: 737.5,
      currency: 'SEK',
    })
  })

  it('shows the day an approved payment is moved to when its own has passed', () => {
    expect(basketPaymentFromOrder(order({ requested_execution_date: '2026-10-09' }), TODAY)).toMatchObject({
      execution_date: '2026-10-15',
      moved_from: '2026-10-09',
    })
  })

  it('keeps the day of a payment the bank already holds', () => {
    expect(basketPaymentFromOrder(order({ status: 'submitted', requested_execution_date: '2026-10-09' }), TODAY)).toMatchObject({
      execution_date: '2026-10-09',
      moved_from: null,
    })
  })

  it('masks an employee account', () => {
    const salary = order({ payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '8327', payee_account: '1234567890', payee_source: 'employee', reference_type: 'message', reference: 'Lön oktober' })
    expect(basketPaymentFromOrder(salary, TODAY).payee_label).toBe('8327-****7890')
  })
})

describe('PaymentBasketList', () => {
  it('writes every payment with its account, day, OCR or message, and amount', () => {
    const shown = text([
      basketPaymentFromOrder(order(), TODAY),
      basketPaymentFromOrder(order({ id: 'order-2', payee_name: 'Exempel El AB', payee_type: 'plusgiro', payee_plusgiro: '1234567', reference_type: 'message', reference: 'Faktura 118', amount: 1200 }), TODAY),
    ])
    expect(shown).toContain('Exempel Bygg AB')
    expect(shown).toContain('BG 5050-1055 · 2026-10-20')
    expect(shown).toContain('|OCR 4400112233|')
    expect(shown).toContain('737,50 kr')
    expect(shown).toContain('PG 123456-7 · 2026-10-20')
    expect(shown).toContain('|Faktura 118|')
  })

  it('says when a day was moved', () => {
    expect(text([basketPaymentFromOrder(order({ requested_execution_date: '2026-10-09' }), TODAY)])).toContain('flyttad från 2026-10-09')
  })
})
