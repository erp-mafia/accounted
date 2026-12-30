/**
 * AgentExtractionSchema is what gnubok_set_inbox_extracted_data validates an
 * agent's own reading of a document with. A key the reading may carry as
 * null reads as null when the agent leaves it out: the absence says the same
 * as the null, and refusing it cost the agent a call for a value the
 * document does not have. A key that may not be null stays required.
 */
import { describe, it, expect } from 'vitest'
import { AgentExtractionSchema, agentReadingWipes } from '@/lib/documents/inbox-extraction/extract-invoice-fields'

/** Only what a short receipt shows: no org number, bankgiro, reference, unit price or account. */
function sparseReading(): Record<string, unknown> {
  return {
    supplier: { name: 'Exempel Kafé AB' },
    invoice: { invoiceNumber: null, invoiceDate: '2026-11-30', currency: 'SEK' },
    lineItems: [{ description: 'Lunch', quantity: 1, lineTotal: 125 }],
    totals: { total: 125 },
    vatBreakdown: [],
  }
}

function pathsOf(input: unknown): string[] {
  const result = AgentExtractionSchema.safeParse(input)
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'))
}

describe('AgentExtractionSchema: a key left out that may be null reads as null', () => {
  it('takes a reading without the keys the document has no value for, and gives each of them null', () => {
    const parsed = AgentExtractionSchema.parse(sparseReading())

    expect(parsed.supplier).toEqual({
      name: 'Exempel Kafé AB',
      orgNumber: null,
      vatNumber: null,
      address: null,
      bankgiro: null,
      plusgiro: null,
    })
    expect(parsed.invoice).toEqual({
      invoiceNumber: null,
      invoiceDate: '2026-11-30',
      dueDate: null,
      paymentReference: null,
      currency: 'SEK',
    })
    expect(parsed.lineItems).toEqual([
      { description: 'Lunch', quantity: 1, unitPrice: null, lineTotal: 125, vatRate: null, accountSuggestion: null },
    ])
    expect(parsed.totals).toEqual({ subtotal: null, vatAmount: null, total: 125 })
  })

  it('leaves an optional key out as it was: it is not filled in', () => {
    const parsed = AgentExtractionSchema.parse(sparseReading())
    expect(parsed.supplier).not.toHaveProperty('iban')
    expect(parsed.totals).not.toHaveProperty('prepaidAmount')
    expect(parsed).not.toHaveProperty('documentKind')
  })

  it('takes the lines of an e-invoice back as they were read, the description beside the name included', () => {
    const line = { description: 'Månadsavgift', itemDescription: 'Anknytning: 070-000 00 01', quantity: 1, lineTotal: 400 }
    const { lineItems } = AgentExtractionSchema.parse({ ...sparseReading(), lineItems: [line, { description: 'Växel', quantity: 1, lineTotal: 200 }] })
    expect(lineItems[0]).toMatchObject({ ...line, accountSuggestion: null })
    expect(lineItems[1]).not.toHaveProperty('itemDescription')
  })

  it('keeps a value the reading gives, the account included', () => {
    const reading = sparseReading()
    reading.lineItems = [{ description: 'Lunch', quantity: 1, lineTotal: 125, accountSuggestion: '5831' }]
    expect(AgentExtractionSchema.parse(reading).lineItems[0].accountSuggestion).toBe('5831')
  })

  it("keeps the buyer's order number and the article number of a line", () => {
    const reading = sparseReading()
    reading.invoice = { invoiceDate: '2026-11-30', currency: 'SEK', purchaseOrderNumber: 'PO-1042' }
    reading.lineItems = [{ description: 'Lunch', quantity: 1, lineTotal: 125, articleNumber: 'L-1' }]
    const parsed = AgentExtractionSchema.parse(reading)
    expect(parsed.invoice.purchaseOrderNumber).toBe('PO-1042')
    expect(parsed.lineItems[0].articleNumber).toBe('L-1')

    // What only says that there is none is none.
    reading.invoice = { invoiceDate: '2026-11-30', currency: 'SEK', purchaseOrderNumber: 'N/A' }
    reading.lineItems = [{ description: 'Lunch', quantity: 1, lineTotal: 125, articleNumber: '-' }]
    const none = AgentExtractionSchema.parse(reading)
    expect([none.invoice.purchaseOrderNumber, none.lineItems[0].articleNumber]).toEqual([null, null])
  })

  it('still refuses a key that may not be null, a wrong type and an account outside 4xxx-7xxx', () => {
    const noLineTotal = sparseReading()
    noLineTotal.lineItems = [{ description: 'Lunch', quantity: 1 }]
    expect(pathsOf(noLineTotal)).toEqual(['lineItems.0.lineTotal'])

    const noCurrency = sparseReading()
    noCurrency.invoice = { invoiceDate: '2026-11-30' }
    expect(pathsOf(noCurrency)).toEqual(['invoice.currency'])

    const numericOrgNumber = sparseReading()
    numericOrgNumber.supplier = { name: 'Exempel Kafé AB', orgNumber: 5560125790 }
    expect(pathsOf(numericOrgNumber)).toEqual(['supplier.orgNumber'])

    // An order or article number sent as a number is said so, never dropped without a word.
    const numericNumbers = sparseReading()
    numericNumbers.invoice = { invoiceDate: '2026-11-30', currency: 'SEK', purchaseOrderNumber: 4711 }
    numericNumbers.lineItems = [{ description: 'Lunch', quantity: 1, lineTotal: 125, articleNumber: 100 }]
    expect(pathsOf(numericNumbers)).toEqual(['invoice.purchaseOrderNumber', 'lineItems.0.articleNumber'])

    const balanceSheetAccount = sparseReading()
    balanceSheetAccount.lineItems = [{ description: 'Lunch', quantity: 1, lineTotal: 125, accountSuggestion: '1930' }]
    expect(pathsOf(balanceSheetAccount)).toEqual(['lineItems.0.accountSuggestion'])

    const { supplier: _supplier, ...noSupplier } = sparseReading()
    void _supplier
    expect(pathsOf(noSupplier)).toEqual(['supplier'])
  })

  it('fills nothing in an object that carries a key of its own: a misspelled key is refused as before', () => {
    // The schema strips an unknown key, so filling the real one with null
    // would lose the value without a word.
    const misspelledOrgNumber = sparseReading()
    misspelledOrgNumber.supplier = { name: 'Exempel Kafé AB', organizationNumber: '5560125790' }
    expect(pathsOf(misspelledOrgNumber)).toEqual([
      'supplier.orgNumber',
      'supplier.vatNumber',
      'supplier.address',
      'supplier.bankgiro',
      'supplier.plusgiro',
    ])

    const misspelledVatRate = sparseReading()
    misspelledVatRate.lineItems = [{ description: 'Lunch', quantity: 1, lineTotal: 125, vat_rate: 12 }]
    expect(pathsOf(misspelledVatRate)).toEqual(['lineItems.0.unitPrice', 'lineItems.0.vatRate', 'lineItems.0.accountSuggestion'])
  })
})

describe('agentReadingWipes: a key left out never wipes what the stored reading found', () => {
  const stored = {
    supplier: { name: 'Exempel Kafé AB', orgNumber: null, vatNumber: null, address: null, bankgiro: '991-2346', plusgiro: null },
    invoice: { invoiceNumber: 'F-1', invoiceDate: '2026-11-30', dueDate: '2026-12-30', paymentReference: '4711', currency: 'SEK' },
    lineItems: [{ description: 'Lunch', quantity: 1, unitPrice: 100, lineTotal: 125, vatRate: 12, accountSuggestion: null }],
    totals: { subtotal: 100, vatAmount: 25, total: 125 },
    vatBreakdown: [],
  }

  it('names each left-out key the stored reading has a value for, and none it has null for', () => {
    expect(agentReadingWipes(sparseReading(), stored)).toEqual([
      'supplier.bankgiro',
      'invoice.dueDate',
      'invoice.paymentReference',
      'totals.subtotal',
      'totals.vatAmount',
      // As many lines as stored: line 0 stands for line 0 (its accountSuggestion was null).
      'lineItems.0.unitPrice',
      'lineItems.0.vatRate',
    ])
  })

  it('names a left-out key that not every reading has, when the stored reading has a value for it', () => {
    const found = {
      ...stored,
      supplier: { ...stored.supplier, iban: 'SE45 5000 0000 0583 9825 7466', bic: null },
      invoice: { ...stored.invoice, purchaseOrderNumber: 'PO-1042', creditedInvoiceNumber: null },
      lineItems: [{ ...stored.lineItems[0], articleNumber: 'L-1' }],
    }
    const more = agentReadingWipes(sparseReading(), found).filter((path) => !agentReadingWipes(sparseReading(), stored).includes(path))
    expect(more).toEqual(['supplier.iban', 'invoice.purchaseOrderNumber', 'lineItems.0.articleNumber'])
  })

  it('names no key whose stored value says no more than null, and a VAT or a price of zero, which does', () => {
    const empty = {
      ...stored,
      supplier: { ...stored.supplier, bankgiro: null, iban: '' },
      invoice: { ...stored.invoice, dueDate: null, paymentReference: '', purchaseOrderNumber: '' },
      lineItems: [{ ...stored.lineItems[0], unitPrice: 0, vatRate: 0, articleNumber: '' }],
      totals: { subtotal: null, vatAmount: 0, total: 125, roundingAmount: 0, prepaidAmount: 0 },
    }
    expect(agentReadingWipes(sparseReading(), empty)).toEqual(['totals.vatAmount', 'lineItems.0.unitPrice', 'lineItems.0.vatRate'])

    const rounded = { ...empty, totals: { ...empty.totals, roundingAmount: -0.4, prepaidAmount: 25 } }
    expect(agentReadingWipes(sparseReading(), rounded)).toEqual(expect.arrayContaining(['totals.roundingAmount', 'totals.prepaidAmount']))
  })

  it('names nothing when the agent sends the key, null included, or nothing is stored', () => {
    const complete = {
      ...sparseReading(),
      supplier: { name: 'Exempel Kafé AB', bankgiro: null },
      invoice: { invoiceNumber: 'F-1', invoiceDate: '2026-11-30', dueDate: '2026-12-30', paymentReference: '4711', currency: 'SEK' },
      lineItems: [{ description: 'Lunch', quantity: 1, unitPrice: 100, lineTotal: 125, vatRate: null }],
      totals: { subtotal: 100, vatAmount: 25, total: 125 },
    }
    expect(agentReadingWipes(complete, stored)).toEqual([])
    expect(agentReadingWipes(sparseReading(), null)).toEqual([])
  })

  it("guards an account an earlier reading chose for a line, but not a new set of lines", () => {
    const chosen = { ...stored, lineItems: [{ ...stored.lineItems[0], accountSuggestion: '5831' }] }
    const sameLines = { ...sparseReading(), lineItems: [{ description: 'Lunch', quantity: 1, unitPrice: 100, lineTotal: 125, vatRate: 12 }] }
    expect(agentReadingWipes(sameLines, chosen)).toContain('lineItems.0.accountSuggestion')

    const twoLines = {
      ...sparseReading(),
      lineItems: [
        { description: 'Lunch', quantity: 1, lineTotal: 100 },
        { description: 'Kaffe', quantity: 1, lineTotal: 25 },
      ],
    }
    expect(agentReadingWipes(twoLines, chosen).filter((path) => path.startsWith('lineItems'))).toEqual([])
  })

  it('guards what the supplier of an e-invoice wrote about a line, and lets null clear it', () => {
    const phone = { ...stored, lineItems: [{ ...stored.lineItems[0], itemDescription: 'Anknytning: 070-000 00 01' }] }
    const line = { description: 'Lunch', quantity: 1, unitPrice: 100, lineTotal: 125, vatRate: 12 }
    const linesLeftOut = (sent: Record<string, unknown>, kept: unknown) =>
      agentReadingWipes({ ...sparseReading(), lineItems: [sent] }, kept).filter((path) => path.startsWith('lineItems'))
    expect(linesLeftOut(line, phone)).toEqual(['lineItems.0.itemDescription'])
    expect(linesLeftOut({ ...line, itemDescription: null }, phone)).toEqual([])
    expect(linesLeftOut(line, stored)).toEqual([])
  })

  it('skips a field a person corrected: the person\'s value is kept whatever the agent sends', () => {
    const corrected = { ...stored, personFields: ['supplier.bankgiro', 'invoice.dueDate'] }
    const wipes = agentReadingWipes(sparseReading(), corrected)
    expect(wipes).not.toContain('supplier.bankgiro')
    expect(wipes).not.toContain('invoice.dueDate')
    expect(wipes).toContain('invoice.paymentReference')
  })
})
