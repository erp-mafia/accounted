import { describe, expect, it } from 'vitest'
import {
  RECORD_HITS_TOTAL,
  capRecordHits,
  invoiceNumberMatches,
  joinParts,
  orgNumberSpellings,
  rankByName,
  readRecordSearch,
  recordHref,
  recordKindsForPages,
  uniqueById,
  type RecordHit,
  type RecordSearchKind,
} from '../record-search-query'

describe('readRecordSearch', () => {
  it('reads a voucher label in the forms people type, in its series', () => {
    for (const typed of ['A413', 'a 413', 'A-413', '  A413  ']) {
      expect(readRecordSearch(typed).voucher).toEqual({ series: 'A', number: 413 })
    }
  })

  it('reads a bare number as a voucher number in any series, an amount and digits', () => {
    const needle = readRecordSearch('413')
    expect(needle.voucher).toEqual({ series: null, number: 413 })
    expect(needle.amount).toBe(413)
    expect(needle.digits).toBe('413')
    expect(needle.hasLetter).toBe(false)
    expect(needle.hasDigit).toBe(true)
  })

  it('reads an amount with spaces and a comma decimal as the verifikat list does', () => {
    expect(readRecordSearch('12 500,50').amount).toBe(12500.5)
    expect(readRecordSearch('12 500 kr').amount).toBe(12500)
    const grouped = readRecordSearch('12 500')
    expect(grouped.amount).toBe(12500)
    expect(grouped.voucher).toBeNull()
    expect(grouped.digits).toBe('12500')
  })

  it('reads no voucher from a number the integer column cannot hold', () => {
    expect(readRecordSearch('99999999999').voucher).toBeNull()
    expect(readRecordSearch('A99999999999').voucher).toBeNull()
  })

  it('reads text as a text match with its wildcards escaped', () => {
    const needle = readRecordSearch(' Bauhaus ')
    expect(needle.text).toBe('Bauhaus')
    expect(needle.pattern).toBe('%Bauhaus%')
    expect(needle.hasLetter).toBe(true)
    expect(needle.hasDigit).toBe(false)
    expect(needle.digits).toBeNull()
    expect(needle.voucher).toBeNull()
    expect(needle.amount).toBeNull()
    expect(readRecordSearch('50% rabatt').pattern).toBe('%50\\% rabatt%')
  })

  it('reads an org number in its written forms as the 10-digit key', () => {
    expect(readRecordSearch('556677-8899').orgKey).toBe('5566778899')
    expect(readRecordSearch('16556677-8899').orgKey).toBe('5566778899')
    expect(readRecordSearch('5566778899').orgKey).toBe('5566778899')
    expect(readRecordSearch('Bauhaus').orgKey).toBeNull()
  })

  it('reads an OCR reference as the invoice number it was printed for, with or without the length digit', () => {
    // Invoice 316: OCR 3160, with Bankgirot's length digit 31658, which is
    // also the plain OCR of invoice 3165: both are read.
    expect(readRecordSearch('3160').ocrInvoiceDigits).toEqual(['316'])
    expect(readRecordSearch('31658').ocrInvoiceDigits).toEqual(['3165', '316'])
    expect(readRecordSearch('10231').ocrInvoiceDigits).toEqual(['1023'])
  })

  it('reads no OCR reference when the check digit does not fit or the number is too short to be one', () => {
    expect(readRecordSearch('3161').ocrInvoiceDigits).toEqual([])
    expect(readRecordSearch('316').ocrInvoiceDigits).toEqual([])
    expect(readRecordSearch('Bauhaus').ocrInvoiceDigits).toEqual([])
  })
})

describe('invoiceNumberMatches', () => {
  it('keeps a number that holds the typed text or digits', () => {
    expect(invoiceNumberMatches('2026-1023', readRecordSearch('1023'))).toBe(true)
    expect(invoiceNumberMatches('F-1023', readRecordSearch('f-10'))).toBe(true)
  })

  it('keeps the invoice a typed OCR reference names, series prefix and padding included', () => {
    expect(invoiceNumberMatches('316', readRecordSearch('3160'))).toBe(true)
    expect(invoiceNumberMatches('316', readRecordSearch('31658'))).toBe(true)
    expect(invoiceNumberMatches('F-0316', readRecordSearch('03160'))).toBe(true)
  })

  it('drops a number that only ends in the same digits', () => {
    expect(invoiceNumberMatches('1316', readRecordSearch('3160'))).toBe(false)
    expect(invoiceNumberMatches(null, readRecordSearch('3160'))).toBe(false)
  })
})

describe('orgNumberSpellings', () => {
  it('spells the key bare and hyphenated, with and without a century', () => {
    const spellings = orgNumberSpellings('5566778899')
    expect(spellings).toEqual(
      expect.arrayContaining(['5566778899', '556677-8899', '165566778899', '16556677-8899', '195566778899', '19556677-8899']),
    )
    expect(spellings).toHaveLength(10)
  })
})

describe('rankByName', () => {
  it('puts names that start with the needle first and keeps the order otherwise', () => {
    const rows = [{ name: 'Abauhaus' }, { name: 'Bauhaus AB' }, { name: null }, { name: 'bauhaus Malmö' }]
    expect(rankByName(rows, 'Bau', (row) => row.name).map((row) => row.name)).toEqual([
      'Bauhaus AB',
      'bauhaus Malmö',
      'Abauhaus',
      null,
    ])
  })
})

describe('uniqueById', () => {
  it('keeps each record once, where it first appears', () => {
    expect(uniqueById([{ id: 'a', n: 1 }, { id: 'b', n: 2 }, { id: 'a', n: 3 }])).toEqual([
      { id: 'a', n: 1 },
      { id: 'b', n: 2 },
    ])
  })
})

function hits(kind: RecordSearchKind, count: number): RecordHit[] {
  return Array.from({ length: count }, (_, i) => ({
    kind,
    id: `${kind}-${i}`,
    title: `${kind} ${i}`,
    subtitle: null,
    href: recordHref(kind, `${kind}-${i}`),
  }))
}

describe('capRecordHits', () => {
  it('keeps at most three per group', () => {
    expect(capRecordHits(hits('voucher', 5)).map((hit) => hit.id)).toEqual(['voucher-0', 'voucher-1', 'voucher-2'])
  })

  it('hands out the eight slots one per group per round, so every group with a hit keeps one', () => {
    const capped = capRecordHits([
      ...hits('customer', 3),
      ...hits('voucher', 3),
      ...hits('invoice', 3),
      ...hits('supplier_invoice', 3),
    ])
    expect(capped).toHaveLength(RECORD_HITS_TOTAL)
    expect(capped.map((hit) => hit.kind)).toEqual([
      'voucher',
      'voucher',
      'invoice',
      'invoice',
      'supplier_invoice',
      'supplier_invoice',
      'customer',
      'customer',
    ])
  })

  it('gives a group the slots the others leave', () => {
    const capped = capRecordHits([...hits('voucher', 3), ...hits('invoice', 3), ...hits('supplier', 3)])
    expect(capped.map((hit) => hit.kind)).toEqual([
      'voucher',
      'voucher',
      'voucher',
      'invoice',
      'invoice',
      'invoice',
      'supplier',
      'supplier',
    ])
  })

  it('keeps documents in a group of their own, after the parties', () => {
    const capped = capRecordHits([...hits('document', 4), ...hits('customer', 1)])
    expect(capped.map((hit) => hit.id)).toEqual(['customer-0', 'document-0', 'document-1', 'document-2'])
  })

  it('counts customers and suppliers as one group', () => {
    const capped = capRecordHits([...hits('customer', 2), ...hits('supplier', 2)])
    expect(capped.map((hit) => hit.id)).toEqual(['customer-0', 'customer-1', 'supplier-0'])
  })
})

describe('recordKindsForPages', () => {
  it('offers a kind only while its list page is offered', () => {
    expect(recordKindsForPages(new Set(['/invoices', '/customers', '/reports']))).toEqual(['invoice', 'customer'])
    expect(recordKindsForPages(new Set())).toEqual([])
  })

  it('offers documents while the inbox, either page of it, or Dokument is offered', () => {
    expect(recordKindsForPages(new Set(['/inkorg']))).toEqual(['document'])
    expect(recordKindsForPages(new Set(['/e/general/invoice-inbox']))).toEqual(['document'])
    expect(recordKindsForPages(new Set(['/arkiv', '/bookkeeping']))).toEqual(['voucher', 'document'])
    expect(recordKindsForPages(new Set(['/bookkeeping', '/reports']))).toEqual(['voucher'])
  })
})

describe('recordHref', () => {
  it("leads to each record's own page", () => {
    expect(recordHref('voucher', 'v1')).toBe('/bookkeeping/v1')
    expect(recordHref('invoice', 'i1')).toBe('/invoices/i1')
    expect(recordHref('supplier_invoice', 's1')).toBe('/supplier-invoices/s1')
    expect(recordHref('customer', 'c1')).toBe('/customers/c1')
    expect(recordHref('supplier', 'l1')).toBe('/suppliers/l1')
    expect(recordHref('document', 'd1')).toBe('/arkiv/dokument/d1')
  })
})

describe('joinParts', () => {
  it('joins the parts there are with a middle dot', () => {
    expect(joinParts(['A413', 'Bauhaus'])).toBe('A413 · Bauhaus')
    expect(joinParts(['A413', '', null, undefined, ' '])).toBe('A413')
  })
})
