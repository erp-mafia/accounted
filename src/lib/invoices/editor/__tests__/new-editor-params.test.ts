import { describe, it, expect } from 'vitest'
import {
  isFullBleedEditorPath,
  legacyListEditorHref,
  newEditorHref,
  parseNewEditorParams,
} from '@/lib/invoices/editor/new-editor-params'

describe('parseNewEditorParams', () => {
  it('reads the document type', () => {
    for (const type of ['invoice', 'proforma', 'quote', 'delivery_note'] as const) {
      expect(parseNewEditorParams({ type })).toEqual({ documentType: type, selfBilled: false, copyFromId: null, inboxItemId: null, customerId: null })
    }
  })

  it('reads a received självfaktura', () => {
    expect(parseNewEditorParams({ type: 'self_billed' })).toEqual({
      documentType: null,
      selfBilled: true,
      copyFromId: null,
      inboxItemId: null,
      customerId: null,
    })
  })

  it('reads the Inkorg document a självfaktura is registered from, and nothing else as one', () => {
    const id = '0f8c2b6e-5a1d-4c3b-9e7f-1a2b3c4d5e6f'
    expect(parseNewEditorParams({ type: 'self_billed', inbox: id }).inboxItemId).toBe(id)
    // Only for a självfaktura, and only an id.
    expect(parseNewEditorParams({ type: 'invoice', inbox: id }).inboxItemId).toBeNull()
    expect(parseNewEditorParams({ copy: 'inv-1', inbox: id }).inboxItemId).toBeNull()
    expect(parseNewEditorParams({ type: 'self_billed', inbox: '../x' }).inboxItemId).toBeNull()
  })

  it('reads the customer a new invoice is for, only as an id and never on a copy or a självfaktura', () => {
    const id = '7d3e9a10-2b4c-4f6d-8e1a-3c5b7d9f0a2e'
    expect(parseNewEditorParams({ customer: id }).customerId).toBe(id)
    expect(parseNewEditorParams(new URLSearchParams(`type=quote&customer=${id}`)).customerId).toBe(id)
    // The copy's own customer and the självfaktura's issuer are not this parameter's.
    expect(parseNewEditorParams({ copy: 'inv-1', customer: id }).customerId).toBeNull()
    expect(parseNewEditorParams({ type: 'self_billed', customer: id }).customerId).toBeNull()
    // Anything that is not an id is no customer: a name, a path, an e-mail.
    expect(parseNewEditorParams({ customer: 'Acme AB' }).customerId).toBeNull()
    expect(parseNewEditorParams({ customer: '../x' }).customerId).toBeNull()
    expect(parseNewEditorParams({ customer: 'a@example.com' }).customerId).toBeNull()
    expect(parseNewEditorParams({}).customerId).toBeNull()
  })

  it('keeps the legacy list flags working', () => {
    expect(parseNewEditorParams(new URLSearchParams('new=1&quote=1')).documentType).toBe('quote')
    expect(parseNewEditorParams(new URLSearchParams('new=1&proforma=1')).documentType).toBe('proforma')
    expect(parseNewEditorParams(new URLSearchParams('new=1&self=1')).selfBilled).toBe(true)
  })

  it('a copy is a plain new invoice from the source', () => {
    expect(parseNewEditorParams({ copy: 'inv-1', type: 'quote' })).toEqual({
      documentType: null,
      selfBilled: false,
      copyFromId: 'inv-1',
      inboxItemId: null,
      customerId: null,
    })
  })

  it('ignores an unknown type and repeated params', () => {
    expect(parseNewEditorParams({ type: 'receipt' }).documentType).toBeNull()
    expect(parseNewEditorParams({ type: ['quote', 'proforma'] }).documentType).toBe('quote')
  })
})

describe('newEditorHref', () => {
  it('builds the editor URL', () => {
    expect(newEditorHref()).toBe('/invoices/new')
    expect(newEditorHref({ type: 'invoice' })).toBe('/invoices/new')
    expect(newEditorHref({ type: 'quote' })).toBe('/invoices/new?type=quote')
    expect(newEditorHref({ type: 'self_billed' })).toBe('/invoices/new?type=self_billed')
    expect(newEditorHref({ copyFromId: 'inv-1' })).toBe('/invoices/new?copy=inv-1')
    expect(newEditorHref({ type: 'self_billed', inboxItemId: 'item-1' })).toBe('/invoices/new?type=self_billed&inbox=item-1')
    expect(newEditorHref({ type: 'quote', inboxItemId: 'item-1' })).toBe('/invoices/new?type=quote')
  })

  it('carries the customer on a new invoice only', () => {
    expect(newEditorHref({ customerId: 'cust-1' })).toBe('/invoices/new?customer=cust-1')
    expect(newEditorHref({ type: 'quote', customerId: 'cust-1' })).toBe('/invoices/new?type=quote&customer=cust-1')
    expect(newEditorHref({ copyFromId: 'inv-1', customerId: 'cust-1' })).toBe('/invoices/new?copy=inv-1')
    expect(newEditorHref({ type: 'self_billed', customerId: 'cust-1' })).toBe('/invoices/new?type=self_billed')
  })
})

describe('legacyListEditorHref', () => {
  it('rewrites the old list-dialog links', () => {
    expect(legacyListEditorHref(new URLSearchParams('new=1'))).toBe('/invoices/new')
    expect(legacyListEditorHref(new URLSearchParams('status=draft&new=1&quote=1'))).toBe('/invoices/new?type=quote')
    expect(legacyListEditorHref(new URLSearchParams('new=1&self=1'))).toBe('/invoices/new?type=self_billed')
    expect(legacyListEditorHref(new URLSearchParams('copy=inv-1'))).toBe('/invoices/new?copy=inv-1')
  })

  it('leaves a plain list URL alone', () => {
    expect(legacyListEditorHref(new URLSearchParams('status=draft'))).toBeNull()
  })
})

describe('isFullBleedEditorPath', () => {
  it('matches the new, edit and credit editor routes', () => {
    expect(isFullBleedEditorPath('/invoices/new')).toBe(true)
    expect(isFullBleedEditorPath('/invoices/8a1c/edit')).toBe(true)
    expect(isFullBleedEditorPath('/invoices/8a1c/credit')).toBe(true)
  })

  it('leaves the list and the detail page padded', () => {
    expect(isFullBleedEditorPath('/invoices')).toBe(false)
    expect(isFullBleedEditorPath('/invoices/8a1c')).toBe(false)
    expect(isFullBleedEditorPath('/invoices/recurring/new')).toBe(false)
  })
})
