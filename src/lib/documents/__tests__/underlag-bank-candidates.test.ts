import { describe, it, expect } from 'vitest'
import {
  FALLBACK_CONFIDENCE_FACTOR,
  calculateMatchConfidence,
} from '@/lib/documents/core-receipt-matcher'
import {
  POSSIBLE_MATCH_CONFIDENCE,
  STRONG_MATCH_CONFIDENCE,
  UNDERLAG_MATCH_DATE_TOLERANCE_DAYS,
  offeredBankRows,
  rankBankRowsForUnderlag,
  underlagPaymentFacts,
  underlagTotalSek,
  type UnbookedBankRow,
} from '../underlag-bank-candidates'
import type { InvoiceExtractionResult } from '@/types'

/**
 * The one ranking behind the inbox match picker and Bokför direkt
 * (useUnderlagBankCandidates). Moved out of the picker's render memo, where it
 * could not be tested; these pin what it ranked on.
 */
function extracted(over: Record<string, unknown>): InvoiceExtractionResult {
  return over as unknown as InvoiceExtractionResult
}

function row(over: Partial<UnbookedBankRow> & { id: string }): UnbookedBankRow {
  return {
    date: '2026-09-10',
    description: 'Kortköp',
    merchant_name: null,
    amount: -100,
    currency: 'SEK',
    amount_sek: null,
    exchange_rate: null,
    ...over,
  }
}

const today = new Date('2026-09-10')

describe('underlagPaymentFacts', () => {
  it('reads total, currency, date and supplier', () => {
    const facts = underlagPaymentFacts(
      extracted({
        totals: { total: 250 },
        invoice: { currency: ' eur ', invoiceDate: '2026-09-01' },
        supplier: { name: 'Acme AB' },
      }),
    )
    expect(facts).toMatchObject({ total: 250, currency: 'EUR', invoiceDate: '2026-09-01', supplier: 'Acme AB' })
  })

  it('demotes a total promoted from a prominent amount to the fallback amounts', () => {
    const facts = underlagPaymentFacts(
      extracted({
        totals: { total: 250 },
        totalSource: 'prominent',
        prominentAmounts: [{ amount: 250, label: 'Att betala' }, { amount: 0, label: null }],
      }),
    )
    expect(facts.total).toBeNull()
    expect(facts.prominentAmounts).toEqual([{ amount: 250, label: 'Att betala' }])
  })

  it('drops an unreadable date and defaults the currency to SEK', () => {
    const facts = underlagPaymentFacts(extracted({ invoice: { invoiceDate: 'igår' } }))
    expect(facts.invoiceDate).toBeNull()
    expect(facts.currency).toBe('SEK')
  })
})

describe('underlagTotalSek', () => {
  it('is the total on SEK, the rate-converted total on a priced foreign underlag, else null', () => {
    const sek = underlagPaymentFacts(extracted({ totals: { total: 100 } }))
    const eur = underlagPaymentFacts(extracted({ totals: { total: 100 }, invoice: { currency: 'EUR' } }))
    expect(underlagTotalSek(sek, null)).toBe(100)
    expect(underlagTotalSek(eur, 11.234)).toBe(1123.4)
    expect(underlagTotalSek(eur, null)).toBeNull()
  })
})

describe('rankBankRowsForUnderlag', () => {
  const facts = underlagPaymentFacts(
    extracted({
      totals: { total: 100 },
      invoice: { currency: 'SEK', invoiceDate: '2026-09-10' },
      supplier: { name: 'Acme AB' },
    }),
  )

  it('scores with the receipt matcher at the 120-day ranking tolerance', () => {
    const [ranked] = rankBankRowsForUnderlag([row({ id: 'a', description: 'ACME AB', amount: -100 })], facts, null, today)
    const expected = calculateMatchConfidence(0, 0, 1, UNDERLAG_MATCH_DATE_TOLERANCE_DAYS)
    expect(ranked.confidence).toBe(expected.confidence)
    expect(ranked.reasons).toEqual(expected.matchReasons)
  })

  it('puts the exact amount and supplier first, best match first', () => {
    const ranked = rankBankRowsForUnderlag(
      [
        row({ id: 'far', description: 'Annat', amount: -3000, date: '2026-05-01' }),
        row({ id: 'right', description: 'ACME AB', amount: -100 }),
        row({ id: 'near', description: 'Annat', amount: -100 }),
      ],
      facts,
      null,
      today,
    )
    expect(ranked.map((r) => r.row.id)).toEqual(['right', 'near', 'far'])
  })

  it('has no amount signal for a foreign underlag with no rate yet (750 EUR is not 750 SEK)', () => {
    const eur = underlagPaymentFacts(extracted({ totals: { total: 750 }, invoice: { currency: 'EUR', invoiceDate: '2026-09-10' } }))
    const [ranked] = rankBankRowsForUnderlag([row({ id: 'a', amount: -750 })], eur, null, today)
    expect(ranked.reasons).not.toContain('Exakt belopp')
  })

  it('compares a foreign underlag through SEK once the rate is known, and hints the foreign row in kronor', () => {
    const eur = underlagPaymentFacts(extracted({ totals: { total: 100 }, invoice: { currency: 'EUR', invoiceDate: '2026-09-10' } }))
    const [sekRow] = rankBankRowsForUnderlag([row({ id: 'a', amount: -1150 })], eur, 11.5, today)
    expect(sekRow.reasons).toContain('Exakt belopp')
    const [usdRow] = rankBankRowsForUnderlag(
      [row({ id: 'b', amount: -10, currency: 'usd', amount_sek: -104.37 })],
      eur,
      11.5,
      today,
    )
    expect(usdRow.currency).toBe('USD')
    expect(usdRow.amountSek).toBe(-104.37)
  })

  it('discounts a match on a printed amount when the document has no total', () => {
    const noTotal = underlagPaymentFacts(
      extracted({ prominentAmounts: [{ amount: 100, label: null }], invoice: { invoiceDate: '2026-09-10' } }),
    )
    const [ranked] = rankBankRowsForUnderlag([row({ id: 'a', amount: -100 })], noTotal, null, today)
    const full = calculateMatchConfidence(0, 0, 0, UNDERLAG_MATCH_DATE_TOLERANCE_DAYS)
    expect(ranked.confidence).toBeCloseTo(full.confidence * FALLBACK_CONFIDENCE_FACTOR, 2)
  })
})

describe('rankBankRowsForUnderlag: the money goes the way the document says', () => {
  const rows = [
    row({ id: 'out', amount: -430, description: 'TAXI STOCKHOLM K3667' }),
    row({ id: 'in', amount: 15000, description: 'Inbetalning kund 1043' }),
  ]

  it('never offers a purchase receipt or invoice an incoming payment', () => {
    for (const documentKind of ['receipt', 'supplier_invoice']) {
      const facts = underlagPaymentFacts(extracted({ documentKind, totals: { total: 430 }, supplier: { name: 'Taxi Stockholm' } }))
      expect(facts.direction).toBe('out')
      expect(rankBankRowsForUnderlag(rows, facts, null, today).map((r) => r.row.id)).toEqual(['out'])
    }
  })

  it('offers a credit note, or a refund below zero, only money coming in', () => {
    const credit = underlagPaymentFacts(extracted({ documentKind: 'credit_note', totals: { total: -500 } }))
    expect(rankBankRowsForUnderlag(rows, credit, null, today).map((r) => r.row.id)).toEqual(['in'])
    const refund = underlagPaymentFacts(extracted({ documentKind: 'receipt', totals: { total: -430 } }))
    expect(refund.direction).toBe('in')
    expect(rankBankRowsForUnderlag(rows, refund, null, today).map((r) => r.row.id)).toEqual(['in'])
  })

  it('a document that says neither keeps rows of both signs', () => {
    const unknown = underlagPaymentFacts(extracted({ totals: { total: 430 } }))
    expect(unknown.direction).toBeNull()
    expect(rankBankRowsForUnderlag(rows, unknown, null, today)).toHaveLength(2)
  })
})

describe('rankBankRowsForUnderlag: a date alone is no evidence', () => {
  // A forwarded mail whose invoice sits behind a link: the reading has the
  // supplier, an invoice number and a due date, no total, no printed amount
  // and no invoice date, so the date score is measured from today.
  const linkOnly = underlagPaymentFacts(
    extracted({ documentKind: 'supplier_invoice', supplier: { name: 'Acme Konsult AB' }, invoice: { dueDate: '2026-10-10' } }),
  )
  const recent = [
    row({ id: 'fee', description: 'Stripe-avgift (Stripe-betalning Kund AB)', amount: -10.52, import_source: 'stripe' }),
    row({ id: 'usage', description: 'Stripe: Billing - Usage Fee (2026-09-09)', amount: -2.18, date: '2026-09-09', import_source: 'stripe' }),
    row({ id: 'card', description: 'Kortköp 260909 Pressbyrån', amount: -45, date: '2026-09-09' }),
    row({ id: 'bg', description: 'BG 5050-1234 Hyresvärden', amount: -9000 }),
  ]

  it('puts no row at Möjlig match or above, gives no date reason, and suggests nothing', () => {
    const ranked = rankBankRowsForUnderlag(recent, linkOnly, null, today)
    expect(ranked).toHaveLength(4)
    for (const r of ranked) {
      expect(r.evidence).toBe(false)
      expect(r.confidence).toBeLessThan(POSSIBLE_MATCH_CONFIDENCE)
      expect(r.reasons.filter((reason) => reason === 'Exakt datum' || reason.startsWith('Datum ±'))).toEqual([])
    }
    expect(offeredBankRows(ranked, false)).toEqual([])
    // A search offers every row it found: the person asked for those words.
    expect(offeredBankRows(ranked, true)).toHaveLength(4)
  })

  it('holds a document nothing was read from under the tier too (the date alone used to score it certain)', () => {
    const nothing = underlagPaymentFacts(extracted({}))
    const ranked = rankBankRowsForUnderlag([row({ id: 'a', description: 'Kortköp' })], nothing, null, today)
    expect(calculateMatchConfidence(0, null, 0, UNDERLAG_MATCH_DATE_TOLERANCE_DAYS).confidence).toBe(1)
    expect(ranked[0].confidence).toBeLessThan(POSSIBLE_MATCH_CONFIDENCE)
  })

  it("suggests the row that names the supplier, with the name as its reason and not today's date", () => {
    const ranked = rankBankRowsForUnderlag([...recent, row({ id: 'acme', description: 'BG 5050-1234 ACME KONSULT' })], linkOnly, null, today)
    const offered = offeredBankRows(ranked, false)
    expect(offered.map((r) => r.row.id)).toEqual(['acme'])
    expect(offered[0].confidence).toBeGreaterThanOrEqual(POSSIBLE_MATCH_CONFIDENCE)
    expect(offered[0].reasons).toEqual(['Handlare matchar'])
  })

  it('keeps the date reason when the document has an invoice date of its own', () => {
    const dated = underlagPaymentFacts(extracted({ supplier: { name: 'Acme Konsult AB' }, invoice: { invoiceDate: '2026-09-10' } }))
    const [ranked] = rankBankRowsForUnderlag([row({ id: 'acme', description: 'ACME KONSULT' })], dated, null, today)
    expect(ranked.reasons).toContain('Exakt datum')
  })
})

describe("rankBankRowsForUnderlag: a provider's own feed pays only the provider's documents", () => {
  const stripeFee = row({ id: 'stripe-fee', description: 'Stripe-avgift (Stripe-betalning Acme Konsult)', amount: -100, import_source: 'stripe' })
  const bankRow = row({ id: 'bank', description: 'BG 5050-1234 Hyresvärden', amount: -3000, date: '2026-08-01' })

  it("is no candidate for another supplier's invoice, even at its exact amount and with the buyer's name in its text", () => {
    const acme = underlagPaymentFacts(
      extracted({ documentKind: 'supplier_invoice', totals: { total: 100 }, supplier: { name: 'Acme Konsult AB' }, invoice: { invoiceDate: '2026-09-10' } }),
    )
    const ranked = rankBankRowsForUnderlag([stripeFee, bankRow], acme, null, today)
    const fee = ranked.find((r) => r.row.id === 'stripe-fee')
    expect(fee?.evidence).toBe(false)
    expect(fee?.confidence).toBeLessThan(POSSIBLE_MATCH_CONFIDENCE)
    expect(offeredBankRows(ranked, false).map((r) => r.row.id)).toEqual(['bank'])
    // Searched for, it is listed, after every row with evidence.
    expect(offeredBankRows(ranked, true).map((r) => r.row.id)).toEqual(['bank', 'stripe-fee'])
  })

  it("is a candidate for the provider's own invoice or receipt", () => {
    const stripe = underlagPaymentFacts(
      extracted({ documentKind: 'receipt', supplier: { name: 'Stripe Payments Europe, Ltd.' }, invoice: { invoiceDate: '2026-09-10' } }),
    )
    const usage = row({ id: 'usage', description: 'Stripe: Billing - Usage Fee (2026-09-10)', amount: -2.18, import_source: 'stripe' })
    const ranked = rankBankRowsForUnderlag([usage, bankRow], stripe, null, today)
    const offered = offeredBankRows(ranked, false)
    expect(offered.map((r) => r.row.id)).toEqual(['usage'])
    expect(offered[0].reasons).toContain('Handlare matchar')
    expect(offered[0].confidence).toBeGreaterThanOrEqual(STRONG_MATCH_CONFIDENCE)
  })

  it('judges a payment feed row on its own text: a provider that pays other sellers from its balance', () => {
    const vercel = underlagPaymentFacts(extracted({ documentKind: 'receipt', supplier: { name: 'Vercel Inc.' } }))
    const card = row({ id: 'card', description: 'Card purchase', merchant_name: 'VERCEL INC', amount: -200, import_source: 'payment_feed' })
    const [ranked] = rankBankRowsForUnderlag([card], vercel, null, today)
    expect(ranked.evidence).toBe(true)
    expect(ranked.confidence).toBeGreaterThanOrEqual(POSSIBLE_MATCH_CONFIDENCE)
  })

  it('still ranks the true payment first for a document with a total, provider rows in the list', () => {
    const acme = underlagPaymentFacts(
      extracted({ documentKind: 'supplier_invoice', totals: { total: 100 }, supplier: { name: 'Acme AB' }, invoice: { invoiceDate: '2026-09-10' } }),
    )
    const ranked = rankBankRowsForUnderlag(
      [stripeFee, row({ id: 'near', description: 'Annat', amount: -100 }), row({ id: 'right', description: 'ACME AB', amount: -100 }), bankRow],
      acme,
      null,
      today,
    )
    expect(offeredBankRows(ranked, false).map((r) => r.row.id)).toEqual(['right', 'near', 'bank'])
  })
})
