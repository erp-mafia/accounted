import { describe, expect, it } from 'vitest'
import type { CustomerType } from '@/types'
import { customerForSelfBilled, selfBilledFromReading, type ReadBuyer } from '../self-billed-reading'

/**
 * A självfaktura the customer issued in the company's name, as the Inkorg
 * reads it: the company is the seller, so the seller block is emptied and
 * the reading says sellerIsOwnCompany (lib/documents/inbox-extraction).
 */
function reading(overrides: Record<string, unknown> = {}) {
  return {
    documentKind: 'other',
    sellerIsOwnCompany: true,
    supplier: { name: null, orgNumber: null, vatNumber: null, address: null, bankgiro: null, plusgiro: null, iban: null, bic: null },
    invoice: { invoiceNumber: 'SF-2026-0412', invoiceDate: '2026-11-20', dueDate: '2026-12-20', paymentReference: null, currency: 'SEK' },
    lineItems: [
      { description: 'Konsulttjänster november, 10 timmar', quantity: 10, unitPrice: 100, lineTotal: 1000, vatRate: 25, accountSuggestion: null },
    ],
    totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
    vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }],
    ...overrides,
  }
}

const UPLOADED = '2026-11-23T10:15:00Z'
const REGISTERED = { vatRegistered: true }

describe('selfBilledFromReading', () => {
  it('opens on the number, dates, currency and one row per moms sats read off the document', () => {
    expect(selfBilledFromReading({ extracted_data: reading(), created_at: UPLOADED }, REGISTERED)).toEqual({
      buyer: null,
      external_invoice_number: 'SF-2026-0412',
      invoice_date: '2026-11-20',
      due_date: '2026-12-20',
      received_date: '2026-11-23',
      currency: 'SEK',
      rows: [{ description: 'Konsulttjänster november, 10 timmar', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 }],
    })
  })

  it('gives a row per sats, never a row per read line, on the net the document states', () => {
    const values = selfBilledFromReading({
      extracted_data: reading({
        lineItems: [
          { description: 'Konsulttjänster', quantity: 8, unitPrice: 100, lineTotal: 800, vatRate: 25, accountSuggestion: null },
          { description: 'Resor', quantity: 1, unitPrice: 200, lineTotal: 200, vatRate: 25, accountSuggestion: null },
          { description: 'Kursmaterial', quantity: 1, unitPrice: 100, lineTotal: 100, vatRate: 6, accountSuggestion: null },
        ],
        totals: { subtotal: 1100, vatAmount: 256, total: 1356 },
        vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }, { rate: 6, base: 100, amount: 6 }],
      }),
      created_at: UPLOADED,
    }, REGISTERED)
    expect(values.rows).toEqual([
      { description: 'Konsulttjänster', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 },
      { description: 'Kursmaterial', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 6 },
    ])
  })

  it('takes the day the document came in as the Stockholm day, a mailed one by its mail', () => {
    // 23:30 UTC on 23 November is 00:30 on the 24th in Stockholm.
    expect(selfBilledFromReading({ extracted_data: reading(), created_at: '2026-11-23T23:30:00Z' }, REGISTERED).received_date).toBe('2026-11-24')
    expect(
      selfBilledFromReading({ extracted_data: reading(), email_received_at: '2026-11-21T08:00:00Z', created_at: UPLOADED }, REGISTERED).received_date,
    ).toBe('2026-11-21')
  })

  it('reads a date written the Swedish way, and leaves one it cannot read to the form', () => {
    const values = selfBilledFromReading({
      extracted_data: reading({ invoice: { invoiceNumber: ' SF-7 ', invoiceDate: '20.11.2026', dueDate: 'snarast', paymentReference: null, currency: 'SEK' } }),
      created_at: UPLOADED,
    }, REGISTERED)
    expect(values.external_invoice_number).toBe('SF-7')
    expect(values.invoice_date).toBe('2026-11-20')
    expect(values.due_date).toBeNull()
  })

  it('keeps a currency the invoices take, and falls back to SEK for one they do not', () => {
    const inEuro = (currency: string) =>
      selfBilledFromReading({
        extracted_data: reading({ invoice: { invoiceNumber: '1', invoiceDate: '2026-11-20', dueDate: null, paymentReference: null, currency } }),
        created_at: UPLOADED,
      }, REGISTERED).currency
    expect(inEuro('eur')).toBe('EUR')
    expect(inEuro('XBT')).toBe('SEK')
  })

  it('a company that is not momsregistrerad charges no moms: the row is the gross at 0 %', () => {
    const values = selfBilledFromReading({ extracted_data: reading(), created_at: UPLOADED }, { vatRegistered: false })
    expect(values.rows).toEqual([{ description: 'Konsulttjänster november, 10 timmar', quantity: 1, unit: 'st', unit_price: 1250, vat_rate: 0 }])
  })

  it('carries the buyer the document names, and none for a block with nothing in it', () => {
    const buyerOf = (buyer: unknown) =>
      selfBilledFromReading({ extracted_data: reading({ buyer }), created_at: UPLOADED }, REGISTERED).buyer
    expect(buyerOf({ name: ' Mäklarbolaget AB ', orgNumber: '5560125790', vatNumber: '' })).toEqual({
      name: 'Mäklarbolaget AB',
      orgNumber: '5560125790',
      vatNumber: null,
    })
    expect(buyerOf({ name: null, orgNumber: ' ', vatNumber: null })).toBeNull()
    expect(buyerOf(null)).toBeNull()
  })

  it('opens empty where nothing was read, with the arrival day and SEK', () => {
    expect(selfBilledFromReading({ extracted_data: null, created_at: UPLOADED }, REGISTERED)).toEqual({
      buyer: null,
      external_invoice_number: '',
      invoice_date: null,
      due_date: null,
      received_date: '2026-11-23',
      currency: 'SEK',
      rows: [],
    })
  })
})

const card = (id: string, name: string, org_number: string | null = null, vat_number: string | null = null) => ({
  id,
  name,
  customer_type: 'swedish_business' as CustomerType,
  org_number,
  vat_number,
})
const buyer = (name: string | null, orgNumber: string | null = null, vatNumber: string | null = null) => ({ name, orgNumber, vatNumber })

const BROKER = card('broker', 'Mäklarbolaget Sverige AB', '556012-5790', '')
const OTHER = card('other', 'Annan Kund AB', '556677-8899', '')

describe('the customer the document names', () => {
  const customerForReadBuyer = <T extends typeof BROKER>(customers: T[], read: ReadBuyer) => {
    const found = customerForSelfBilled(customers, { values: { buyer: read }, onlyCustomerId: null })
    if (found) expect(found.from).toBe('document')
    return found?.card ?? null
  }

  it('finds the card on the organisationsnummer, however either side writes it or names the party', () => {
    expect(customerForReadBuyer([OTHER, BROKER], buyer('Mäklarbolaget', '5560125790'))?.id).toBe('broker')
    expect(customerForReadBuyer([OTHER, BROKER], buyer(null, '16556012-5790'))?.id).toBe('broker')
  })

  it('finds the card on the VAT number, the one on it or the one its organisationsnummer gives', () => {
    expect(customerForReadBuyer([OTHER, BROKER], buyer('Mäklarbolaget', null, 'SE 556012579001'))?.id).toBe('broker')
    const german = card('de', 'Vermittler GmbH', null, 'DE123456789')
    expect(customerForReadBuyer([OTHER, german], buyer('Vermittler Deutschland', null, 'de 123 456 789'))?.id).toBe('de')
    const onVatOnly = card('vat-only', 'Mäklarbolaget', null, 'SE556012579001')
    expect(customerForReadBuyer([OTHER, onVatOnly], buyer(null, '556012-5790'))?.id).toBe('vat-only')
  })

  it('tells two cards on one number apart by name, and picks neither when the name does not', () => {
    const north = card('north', 'Regionen Norr', '556012-5790')
    const south = card('south', 'Regionen Söder', '556012-5790')
    expect(customerForReadBuyer([north, south], buyer('REGIONEN  söder', '5560125790'))?.id).toBe('south')
    expect(customerForReadBuyer([north, south], buyer('Regionen', '5560125790'))).toBeNull()
  })

  it('takes the whole name where the document or the card has no number', () => {
    expect(customerForReadBuyer([OTHER, BROKER], buyer('mäklarbolaget  sverige ab'))?.id).toBe('broker')
    const bare = card('bare', 'Mäklarbolaget Sverige AB')
    expect(customerForReadBuyer([OTHER, bare], buyer('Mäklarbolaget Sverige AB', '5560125790'))?.id).toBe('bare')
    // Part of a name is another party as often as not.
    expect(customerForReadBuyer([OTHER, BROKER], buyer('Mäklarbolaget'))).toBeNull()
  })

  it('never takes a card of the same name whose number is another', () => {
    const namesake = card('namesake', 'Mäklarbolaget Sverige AB', '556677-8899')
    expect(customerForReadBuyer([namesake], buyer('Mäklarbolaget Sverige AB', '5560125790'))).toBeNull()
    expect(customerForReadBuyer([namesake], buyer('Mäklarbolaget Sverige AB', null, 'SE556012579001'))).toBeNull()
  })

  it('never takes another company in the same VAT group, whose VAT number is shared', () => {
    const life = card('life', 'Koncernen Liv AB', '556677-8899', 'SE663000000001')
    const property = card('property', 'Koncernen Sak AB', '556012-5790', 'SE663000000001')
    expect(customerForReadBuyer([life], buyer('Koncernen Sak AB', '5560125790', 'SE663000000001'))).toBeNull()
    expect(customerForReadBuyer([life, property], buyer('Koncernen Sak AB', '5560125790', 'SE663000000001'))?.id).toBe('property')
  })

  it("never takes a private person's card, and reads a VAT number written with dots", () => {
    const person = { ...card('person', 'Anna Svensson'), customer_type: 'individual' as CustomerType }
    expect(customerForReadBuyer([person], buyer('Anna Svensson'))).toBeNull()
    const belgian = card('be', 'Tussenpersoon NV', null, 'BE0123456789')
    expect(customerForReadBuyer([belgian], buyer('Tussenpersoon', null, 'BE 0123.456.789'))?.id).toBe('be')
  })

  it('picks none of two cards with the same name, and none in an empty register', () => {
    const twins = [card('a', 'Mäklarbolaget AB'), card('b', 'Mäklarbolaget AB')]
    expect(customerForReadBuyer(twins, buyer('Mäklarbolaget AB'))).toBeNull()
    expect(customerForReadBuyer([], buyer('Mäklarbolaget AB', '5560125790'))).toBeNull()
  })
})

describe('the only customer the company has had självfakturor from', () => {
  const chosen = (customers: Array<typeof BROKER>, read: ReadBuyer | null, onlyCustomerId: string | null = 'broker') => {
    const found = customerForSelfBilled(customers, { values: { buyer: read }, onlyCustomerId })
    return found && [found.card.id, found.from]
  }

  it('is chosen for a document that names no buyer', () => {
    expect(chosen([OTHER, BROKER], null)).toEqual(['broker', 'history'])
  })

  it('is chosen for a buyer the register does not know, when nothing says it is another party', () => {
    // Part of the name, no number to go by.
    expect(chosen([OTHER, BROKER], buyer('Mäklarbolaget'))).toEqual(['broker', 'history'])
    // A number, but none on the card to hold it against.
    const bare = card('broker', 'Mäklarbolaget Sverige AB')
    expect(chosen([OTHER, bare], buyer('Mäklarbolaget', '5560125790'))).toEqual(['broker', 'history'])
  })

  it('comes with the name the document has when that is not the name on the card', () => {
    const otherName = (read: ReadBuyer | null) =>
      customerForSelfBilled([OTHER, BROKER], { values: { buyer: read }, onlyCustomerId: 'broker' })?.otherName
    expect(otherName(buyer('Tredje Bolaget AB'))).toBe('Tredje Bolaget AB')
    expect(otherName(null)).toBeNull()
    expect(otherName(buyer(null))).toBeNull()
  })

  it('is not chosen when the document has another number than the card', () => {
    expect(chosen([OTHER, BROKER], buyer('Mäklarbolaget Sverige AB', '5599887766'))).toBeNull()
    expect(chosen([OTHER, BROKER], buyer(null, null, 'DE123456789'))).toBeNull()
  })

  it('never goes before the customer the document names', () => {
    expect(chosen([OTHER, BROKER], buyer('Annan Kund AB', '5566778899'))).toEqual(['other', 'document'])
    expect(chosen([OTHER, BROKER], buyer('Annan Kund AB'))).toEqual(['other', 'document'])
    expect(chosen([OTHER, BROKER], buyer('Mäklarbolaget', '5560125790'))).toEqual(['broker', 'document'])
  })

  it('tells several cards the document could be apart, and is not chosen when it is none of them', () => {
    const north = card('north', 'Regionen Norr', '556012-5790')
    const south = card('south', 'Regionen Söder', '556012-5790')
    expect(chosen([north, south, OTHER], buyer('Regionen', '5560125790'), 'south')).toEqual(['south', 'history'])
    // The number is on two other cards: the document is one of those two.
    const bare = card('bare', 'Tredje Kund AB')
    expect(chosen([north, south, bare], buyer('Regionen', '5560125790'), 'bare')).toBeNull()
  })

  it('is not chosen without a history, or when its card is no longer in the list', () => {
    expect(chosen([OTHER, BROKER], null, null)).toBeNull()
    expect(chosen([OTHER], null)).toBeNull()
  })
})
