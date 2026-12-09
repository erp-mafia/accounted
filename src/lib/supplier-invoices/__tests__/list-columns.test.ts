import { describe, expect, it } from 'vitest'
import {
  SUPPLIER_INVOICE_OPTIONAL_COLUMNS,
  SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS,
  resolveSupplierInvoiceColumns,
  toggleSupplierInvoiceColumn,
} from '@/lib/supplier-invoices/list-columns'

describe('resolveSupplierInvoiceColumns', () => {
  it('shows no extra column without a preference', () => {
    expect(resolveSupplierInvoiceColumns(undefined).size).toBe(0)
    expect(resolveSupplierInvoiceColumns(null).size).toBe(0)
    expect(resolveSupplierInvoiceColumns({}).size).toBe(0)
  })

  it('shows the stored columns', () => {
    expect([...resolveSupplierInvoiceColumns({ shown: ['vat', 'invoice_date'] })].sort()).toEqual(['invoice_date', 'vat'])
  })

  it('ignores ids it does not know, so a renamed column shows nothing by accident', () => {
    expect([...resolveSupplierInvoiceColumns({ shown: ['due', 'supplier', 'ocr', 'attestant'] })]).toEqual(['ocr'])
  })
})

describe('toggleSupplierInvoiceColumn', () => {
  it('adds a column and keeps the table order whatever the click order', () => {
    const afterVat = toggleSupplierInvoiceColumn(new Set(), 'vat')
    expect(afterVat).toEqual(['vat'])
    expect(toggleSupplierInvoiceColumn(new Set(afterVat), 'ocr')).toEqual(['ocr', 'vat'])
    expect(toggleSupplierInvoiceColumn(new Set(['ocr', 'vat'] as const), 'invoice_date')).toEqual(['ocr', 'invoice_date', 'vat'])
  })

  it('removes a shown column', () => {
    expect(toggleSupplierInvoiceColumn(new Set(['invoice_date', 'ocr'] as const), 'invoice_date')).toEqual(['ocr'])
  })
})

describe('SUPPLIER_INVOICE_OPTIONAL_COLUMNS', () => {
  it('lists every optional id once, in the id order', () => {
    expect(SUPPLIER_INVOICE_OPTIONAL_COLUMNS.map((c) => c.id)).toEqual([...SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS])
  })
})
