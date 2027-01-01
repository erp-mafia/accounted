import { describe, expect, it } from 'vitest'
import { CreateCashAccountRequestSchema } from '@/lib/api/schemas'

const base = { name: 'Avanza kapitalförsäkring', currency: 'SEK' }

describe('CreateCashAccountRequestSchema account number', () => {
  it('accepts a bank\'s short number on an account never shown on invoices', () => {
    expect(CreateCashAccountRequestSchema.safeParse({ ...base, invoice_payee: false, payee: { bank_name: 'Avanza', account_number: '12345' } }).success).toBe(true)
  })
  it('keeps 6-12 digits for an account customers pay to', () => {
    expect(CreateCashAccountRequestSchema.safeParse({ ...base, invoice_payee: true, payee: { account_number: '12345' } }).success).toBe(false)
    expect(CreateCashAccountRequestSchema.safeParse({ ...base, payee: { account_number: '12345' } }).success).toBe(false)
    expect(CreateCashAccountRequestSchema.safeParse({ ...base, invoice_payee: true, payee: { account_number: '1234567' } }).success).toBe(true)
  })
  it('refuses numbers shorter than four digits', () => {
    expect(CreateCashAccountRequestSchema.safeParse({ ...base, invoice_payee: false, payee: { account_number: '123' } }).success).toBe(false)
  })
})
