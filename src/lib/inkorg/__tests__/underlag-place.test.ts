import { describe, expect, it } from 'vitest'
import { documentPlace, inboxPlace, placeOfEarlierCopy, readUnderlagPlace, type PlaceLinks } from '../underlag-place'
import type { EarlierCopy } from '../unsaved-arrivals'

const NEW_PAGE: PlaceLinks = { inkorgV2: true, arkivSection: true }
const OLD_PAGE: PlaceLinks = { inkorgV2: false, arkivSection: false }

function earlier(overrides: Partial<EarlierCopy> = {}): EarlierCopy {
  return {
    inbox_item_id: 'item-1',
    state: 'inbox',
    document_id: 'doc-1',
    journal_entry_id: null,
    voucher: null,
    supplier_invoice_id: null,
    ...overrides,
  }
}

describe('placeOfEarlierCopy: where a person is sent for an item', () => {
  it('names the verifikat a booked item is on, and opens it', () => {
    expect(placeOfEarlierCopy(earlier({ state: 'booked', journal_entry_id: 'je-1', voucher: 'A201' }), NEW_PAGE)).toEqual({
      kind: 'voucher',
      voucher: 'A201',
      href: '/bookkeeping/je-1',
    })
  })

  it('opens the supplier invoice a booked item became when no verifikat names it, and links nothing when nothing does', () => {
    expect(placeOfEarlierCopy(earlier({ state: 'booked', supplier_invoice_id: 'si-1' }), NEW_PAGE)).toEqual({
      kind: 'supplier_invoice',
      voucher: null,
      href: '/supplier-invoices/si-1',
    })
    expect(placeOfEarlierCopy(earlier({ state: 'booked' }), NEW_PAGE)).toEqual({ kind: 'booked', voucher: null, href: null })
  })

  it('opens an item still in the inbox in the focus view of the new page, or the workspace outside its rollout', () => {
    expect(placeOfEarlierCopy(earlier(), NEW_PAGE)).toEqual({ kind: 'inbox', voucher: null, href: '/inkorg?fokus=item-1' })
    expect(placeOfEarlierCopy(earlier(), OLD_PAGE).href).toBe('/e/general/invoice-inbox')
  })

  it('opens a document Arkiv took in Dokument, only where the company has that section', () => {
    expect(placeOfEarlierCopy(earlier({ state: 'arkiv' }), NEW_PAGE)).toEqual({ kind: 'document', voucher: null, href: '/arkiv/dokument/doc-1' })
    expect(placeOfEarlierCopy(earlier({ state: 'arkiv' }), OLD_PAGE)).toEqual({ kind: 'document', voucher: null, href: null })
    expect(documentPlace(null, NEW_PAGE).href).toBeNull()
    expect(inboxPlace('item-2', NEW_PAGE).href).toBe('/inkorg?fokus=item-2')
  })
})

describe('readUnderlagPlace: a place as an answer carried it', () => {
  it('reads a place, and nothing that is not one', () => {
    expect(readUnderlagPlace({ kind: 'voucher', voucher: 'A1', href: '/bookkeeping/je-1' })).toEqual({
      kind: 'voucher',
      voucher: 'A1',
      href: '/bookkeeping/je-1',
    })
    expect(readUnderlagPlace({ kind: 'elsewhere', href: '/x' })).toBeNull()
    expect(readUnderlagPlace(null)).toBeNull()
    expect(readUnderlagPlace('inbox')).toBeNull()
  })

  it('keeps only links inside the app', () => {
    expect(readUnderlagPlace({ kind: 'inbox', href: 'https://evil.example' })?.href).toBeNull()
    expect(readUnderlagPlace({ kind: 'inbox', href: '//evil.example' })?.href).toBeNull()
    expect(readUnderlagPlace({ kind: 'inbox', href: 42 })?.href).toBeNull()
  })
})
