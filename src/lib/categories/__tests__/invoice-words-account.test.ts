import { describe, it, expect } from 'vitest'
import { accountForInvoiceWords, accountsMovedByInvoiceWords, readingLinesForWords } from '../invoice-words-account'
import { categoryOfLine } from '../propose-purchase-category'
import { costAccountFor } from '@/lib/operations/inkorg-one-click'

const line = (description: string, lineTotal = 100) => ({ description, lineTotal })
const VEHICLE_TAX = 'expense.vehicle.insurance_tax' as const
const CONGESTION = 'expense.vehicle.congestion_tax' as const

describe('accountForInvoiceWords', () => {
  it('moves a trängselskatt supplier account to fordonsskatt when the invoice says so', () => {
    expect(accountForInvoiceWords('5616', [line('Fordonsskatt ABC123 2027')], VEHICLE_TAX)).toBe('5612')
    expect(accountForInvoiceWords('5612', [line('Trängselskatt Göteborg')], CONGESTION)).toBe('5616')
  })

  it('keeps the supplier account when the words name what it already books', () => {
    expect(accountForInvoiceWords('5616', [line('Trängselskatt Stockholm oktober')], CONGESTION)).toBe('5616')
    expect(accountForInvoiceWords('5612', [line('Fordonsskatt ABC123')], VEHICLE_TAX)).toBe('5612')
  })

  it('reads vägskatt as fordonsskatt', () => {
    expect(categoryOfLine('Vägskatt ABC123')).toBe(VEHICLE_TAX)
    expect(accountForInvoiceWords('5616', [line('Vägskatt')], VEHICLE_TAX)).toBe('5612')
  })

  it('never overrules the item category when it is not what the lines name: a person\'s choice, an instruction', () => {
    expect(accountForInvoiceWords('5616', [line('Fordonsskatt')], CONGESTION)).toBe('5616')
    expect(accountForInvoiceWords('6212', [line('Bredband 1000/1000')], 'expense.telecom.mobile')).toBe('6212')
    expect(accountForInvoiceWords('5616', [line('Fordonsskatt')], null)).toBe('5616')
  })

  it('moves to the account the Inkorg books for the category', () => {
    expect(accountForInvoiceWords('5626', [line('Fordonsskatt')], VEHICLE_TAX)).toBe(costAccountFor(VEHICLE_TAX, null, '5626'))
    expect(accountForInvoiceWords('6212', [line('Bredband 1000/1000')], 'expense.telecom.internet')).toBe('6230')
  })

  it('never moves to another kind of purchase: goods bought to sell stay on their account', () => {
    expect(accountForInvoiceWords('4010', [line('iPhone 15 Pro 128 GB', 5000)], 'expense.equipment.hardware')).toBe('4010')
    expect(accountForInvoiceWords('6540', [line('Fordonsskatt')], VEHICLE_TAX)).toBe('6540')
  })

  it('never moves out of the account\'s kontogrupp', () => {
    // Hyra av datorer is not a purchase of one.
    expect(accountForInvoiceWords('5250', [line('MacBook Pro månadsavgift')], 'expense.equipment.hardware')).toBe('5250')
    // A reseller's goods are not production material.
    expect(accountForInvoiceWords('4010', [line('Garn merinoull')], 'expense.goods.materials')).toBe('4010')
    expect(accountForInvoiceWords('4075', [line('Tyg bomull')], 'expense.goods.materials')).toBe('4075')
    // Deductible representation is not turned into staff representation.
    expect(accountForInvoiceWords('6071', [line('Personalfest')], 'expense.representation.staff')).toBe('6071')
    // Fastighet is not lokal.
    expect(accountForInvoiceWords('5130', [line('Elförbrukning november')], 'expense.premises.electricity')).toBe('5130')
  })

  it("keeps a company's own sub-account, mapped main account or not", () => {
    expect(accountForInvoiceWords('5617', [line('Fordonsskatt')], VEHICLE_TAX)).toBe('5617')
    expect(accountForInvoiceWords('5421', [line('Programlicens')], 'expense.software.licence')).toBe('5421')
  })

  it('keeps the account when the lines name nothing, or nothing carries most of the invoice', () => {
    expect(accountForInvoiceWords('5616', [line('Avgift')], VEHICLE_TAX)).toBe('5616')
    expect(accountForInvoiceWords('5616', [], VEHICLE_TAX)).toBe('5616')
    expect(accountForInvoiceWords('5616', null, VEHICLE_TAX)).toBe('5616')
    expect(accountForInvoiceWords('5616', [line('Fordonsskatt', 50), line('Okänd rad', 50)], VEHICLE_TAX)).toBe('5616')
  })
})

describe('accountsMovedByInvoiceWords', () => {
  it('lists every account of the named group the words move, and where to', () => {
    const moved = accountsMovedByInvoiceWords([line('Fordonsskatt ABC123')], VEHICLE_TAX)
    expect(moved['5616']).toBe('5612')
    expect(moved['5611']).toBe('5612')
    // What already books the named category, and other groups, are not listed.
    expect(moved['5612']).toBeUndefined()
    expect(moved['5622']).toBeUndefined()
    expect(moved['6540']).toBeUndefined()
  })

  it('agrees with accountForInvoiceWords on every account it lists', () => {
    const lines = [line('Trängselskatt Stockholm')]
    const moved = accountsMovedByInvoiceWords(lines, CONGESTION)
    expect(Object.keys(moved).length).toBeGreaterThan(0)
    for (const [from, to] of Object.entries(moved)) expect(accountForInvoiceWords(from, lines, CONGESTION)).toBe(to)
  })

  it('is empty when the lines name nothing or another category than the item\'s', () => {
    expect(accountsMovedByInvoiceWords([line('Avgift')], VEHICLE_TAX)).toEqual({})
    expect(accountsMovedByInvoiceWords(undefined, VEHICLE_TAX)).toEqual({})
    expect(accountsMovedByInvoiceWords([line('Fordonsskatt')], CONGESTION)).toEqual({})
  })
})

describe('readingLinesForWords', () => {
  it('reads both spellings of the line total and drops what is not text or a number', () => {
    expect(
      readingLinesForWords({ lineItems: [{ description: 'Fordonsskatt', lineTotal: 10 }, { description: 'Tull', line_total: 5 }, { description: 7 }] }),
    ).toEqual([
      { description: 'Fordonsskatt', lineTotal: 10 },
      { description: 'Tull', lineTotal: 5 },
      { description: null, lineTotal: null },
    ])
    expect(readingLinesForWords(null)).toEqual([])
  })
})
