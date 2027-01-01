/**
 * What a create form reads out of a refused POST /api/suppliers: the card that
 * holds the org number already, so it can offer that one before a second.
 */
import { describe, expect, it } from 'vitest'
import { existingSupplierOf } from '../ExistingSupplierDialog'

describe('existingSupplierOf', () => {
  const existing_supplier = { id: 'card-1', name: 'Testbrand AB' }

  it('is the card the refusal names', () => {
    expect(existingSupplierOf({ error: { code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { field: 'org_number', existing_supplier } } })).toEqual(existing_supplier)
  })

  it('is null for any other refusal, and for an answer that is no JSON', () => {
    expect(existingSupplierOf({ error: { code: 'SUPPLIER_CREATE_FAILED', details: { existing_supplier } } })).toBeNull()
    expect(existingSupplierOf({ error: { code: 'SUPPLIER_DUPLICATE_ORG_NUMBER' } })).toBeNull()
    expect(existingSupplierOf({ error: 'Validation failed' })).toBeNull()
    expect(existingSupplierOf(null)).toBeNull()
  })
})
