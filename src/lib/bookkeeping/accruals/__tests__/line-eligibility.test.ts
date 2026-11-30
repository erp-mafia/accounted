import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ACCRUAL_LINE_REFUSAL_MESSAGES,
  accrualCopyTargets,
  invoiceLineAccrualRefusals,
  supplierLineAccrualRefusals,
} from '../line-eligibility'
import { CreateInvoiceItemSchema, CreateSupplierInvoiceItemSchema } from '@/lib/api/schemas'

const product = { line_type: 'product' as const, quantity: 1, unit_price: 1200, discount_percent: null }

describe('invoiceLineAccrualRefusals', () => {
  it('accepts a product line with a positive net', () => {
    expect(invoiceLineAccrualRefusals(product)).toEqual([])
    expect(invoiceLineAccrualRefusals({ quantity: 3, unit_price: 100 })).toEqual([])
  })

  it('refuses a text line', () => {
    expect(invoiceLineAccrualRefusals({ line_type: 'text', quantity: 0, unit_price: 0 })).toEqual([
      'text_line',
      'not_positive',
    ])
  })

  it('refuses a skattereduktion line, naming grön teknik apart from ROT and RUT', () => {
    expect(invoiceLineAccrualRefusals({ ...product, deduction_type: 'rot' })).toEqual(['rot_rut'])
    expect(invoiceLineAccrualRefusals({ ...product, deduction_type: 'rut' })).toEqual(['rot_rut'])
    expect(invoiceLineAccrualRefusals({ ...product, deduction_type: 'gron_teknik' })).toEqual(['gron_teknik'])
  })

  it('refuses a line with no positive net after the line discount', () => {
    expect(invoiceLineAccrualRefusals({ ...product, unit_price: 0 })).toEqual(['not_positive'])
    expect(invoiceLineAccrualRefusals({ ...product, unit_price: -50 })).toEqual(['not_positive'])
    expect(invoiceLineAccrualRefusals({ ...product, discount_percent: 100 })).toEqual(['not_positive'])
    expect(invoiceLineAccrualRefusals({ ...product, quantity: Number.NaN })).toEqual(['not_positive'])
  })
})

describe('supplierLineAccrualRefusals', () => {
  it('accepts a positive amount, or quantity times unit price without one', () => {
    expect(supplierLineAccrualRefusals({ amount: 800 })).toEqual([])
    expect(supplierLineAccrualRefusals({ quantity: 2, unit_price: 50 })).toEqual([])
  })

  it('refuses a zero, negative or missing amount', () => {
    expect(supplierLineAccrualRefusals({ amount: 0 })).toEqual(['not_positive'])
    expect(supplierLineAccrualRefusals({ amount: -800 })).toEqual(['not_positive'])
    expect(supplierLineAccrualRefusals({})).toEqual(['not_positive'])
    expect(supplierLineAccrualRefusals({ amount: Number.NaN })).toEqual(['not_positive'])
  })
})

describe('accrualCopyTargets', () => {
  const accepts = (item: { ok: boolean }) => item.ok

  it('names every other line the predicate accepts, never the source', () => {
    const items = [{ ok: true }, { ok: true }, { ok: false }, { ok: true }]
    expect(accrualCopyTargets(items, 1, accepts)).toEqual([0, 3])
  })

  it('is empty for a single line or when no other line is accepted', () => {
    expect(accrualCopyTargets([{ ok: true }], 0, accepts)).toEqual([])
    expect(accrualCopyTargets([{ ok: true }, { ok: false }], 0, accepts)).toEqual([])
  })
})

// The item schemas refuse exactly what the editors skip, with their messages.
describe('the API item schemas read the same rule', () => {
  const accrual = { accrual_period_start: '2026-01-01', accrual_period_end: '2026-12-31', accrual_balance_account: '2970' }
  const messagesOf = (result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }) =>
    (result.error?.issues ?? [])
      .filter((issue) => issue.path[0] === 'accrual_period_start')
      .map((issue) => issue.message)

  it('customer invoice item', () => {
    const base = { description: 'Licens', quantity: 1, unit: 'st', unit_price: 1200, ...accrual }
    expect(CreateInvoiceItemSchema.safeParse(base).success).toBe(true)
    expect(messagesOf(CreateInvoiceItemSchema.safeParse({ ...base, unit_price: 0 }))).toEqual([
      ACCRUAL_LINE_REFUSAL_MESSAGES.not_positive,
    ])
    expect(messagesOf(CreateInvoiceItemSchema.safeParse({ ...base, line_type: 'text', quantity: 0, unit_price: 0 }))).toEqual([
      ACCRUAL_LINE_REFUSAL_MESSAGES.text_line,
      ACCRUAL_LINE_REFUSAL_MESSAGES.not_positive,
    ])
  })

  it('supplier invoice item', () => {
    const base = { description: 'Hyra', amount: 1000, account_number: '5010', vat_rate: 0.25, ...accrual, accrual_balance_account: '1710' }
    expect(CreateSupplierInvoiceItemSchema.safeParse(base).success).toBe(true)
    expect(messagesOf(CreateSupplierInvoiceItemSchema.safeParse({ ...base, amount: 0 }))).toEqual([
      ACCRUAL_LINE_REFUSAL_MESSAGES.not_positive,
    ])
  })
})

describe('the editors copy with the same rule', () => {
  const source = (path: string) => readFileSync(join(process.cwd(), 'src', 'components', path), 'utf8')

  it('customer invoice editor', () => {
    const editor = source('invoices/InvoiceEditor.tsx')
    expect(editor).toContain('invoiceLineAccrualRefusals(item).length === 0')
    expect(editor).toMatch(/onApplyToAll=\{\s*accrualCopyTargets\(watchItems, index, acceptsAccrual\)/)
  })

  it('supplier invoice form, skipping a row with särskild löneskatt', () => {
    const form = source('supplier-invoices/NewSupplierInvoiceForm.tsx')
    expect(form).toContain('!item.apply_slp && supplierLineAccrualRefusals(item).length === 0')
    expect(form).toMatch(/onApplyToAll=\{\s*accrualCopyTargets\(watchedItems \?\? \[\], index, acceptsAccrual\)/)
  })
})
