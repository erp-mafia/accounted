import { describe, expect, it } from 'vitest'
import { accountMessageMax, domesticAccountReference } from '../account-message'

const free = (reference: string) => ({ purpose: 'expense_payout' as const, reference_type: 'message' as const, reference })

describe('accountMessageMax', () => {
  it('is 12 from Länsförsäkringar, however the BIC is written', () => {
    for (const bic of ['ELLFSESS', 'ellfsess', 'ELLFSESSXXX', 'ELLF SESS']) expect(accountMessageMax(bic), bic).toBe(12)
  })

  it('names no limit for a bank it was not seen for', () => {
    for (const bic of ['ESSESESS', 'SWEDSESS', 'LUNADK2B', '', null, undefined]) expect(accountMessageMax(bic), String(bic)).toBeNull()
  })
})

describe('domesticAccountReference', () => {
  it('cuts a message to 12 characters, without a space left by the cut', () => {
    expect(domesticAccountReference(free('Privat utlägg'), 'ELLFSESS')).toBe('Privat utläg')
    expect(domesticAccountReference(free('Utlägg juli 2026'), 'ELLFSESS')).toBe('Utlägg juli')
  })

  it('counts a letter written as two code points as one', () => {
    expect(domesticAccountReference(free('Privat utlägg'.normalize('NFD')), 'ELLFSESS')).toBe('Privat utläg')
    const twelve = 'Resa Malmö å'.normalize('NFD')
    expect(domesticAccountReference(free(twelve), 'ELLFSESS')).toBe(twelve)
  })

  it('leaves a short message, and one from another bank, as the order has it', () => {
    expect(domesticAccountReference(free('Lön 2026-12'), 'ELLFSESS')).toBe('Lön 2026-12')
    expect(domesticAccountReference(free('Privat utlägg'), 'ESSESESS')).toBe('Privat utlägg')
    expect(domesticAccountReference(free('Privat utlägg'), null)).toBe('Privat utlägg')
  })

  it('never shortens what a payee matches an invoice by', () => {
    const invoiceNumber = { purpose: 'supplier_invoice' as const, reference_type: 'message' as const, reference: 'INV-2026-000123' }
    expect(domesticAccountReference(invoiceNumber, 'ELLFSESS')).toBe('INV-2026-000123')
    expect(domesticAccountReference({ purpose: 'manual', reference_type: 'ocr', reference: '1234567890123456' }, 'ELLFSESS')).toBe('1234567890123456')
  })
})
