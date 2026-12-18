import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  amountsMatchExact,
  amountsMatchFuzzy,
  customerNameMatches,
  calculateMatchScore,
  bestInvoiceMatch,
  loadInvoiceMatchPool,
  matchInvoiceCandidates,
  offeredInvoiceMatch,
} from '../invoice-matching'
import { generateLengthDigitOcrReference, generateOcrReference } from '@/lib/bankgiro/luhn'
import type { Transaction, Invoice, Customer } from '@/types'
import {
  makeTransaction,
  makeInvoice,
  makeCustomer,
  createMockSupabase,
  createQueuedMockSupabase,
} from '@/tests/helpers'

/** The batch path for a batch of one: load the pool from the mock, score the row. */
async function candidatesFor(supabase: unknown, tx: Transaction) {
  return matchInvoiceCandidates(tx, await loadInvoiceMatchPool(supabase as never, 'company-1'))
}

async function matchesFor(supabase: unknown, tx: Transaction) {
  return (await candidatesFor(supabase, tx)).matches
}

async function bestFor(supabase: unknown, tx: Transaction, minConfidence?: number) {
  return bestInvoiceMatch(tx, await loadInvoiceMatchPool(supabase as never, 'company-1'), minConfidence)
}

// ============================================================
// amountsMatchExact
// ============================================================

describe('amountsMatchExact', () => {
  it('matches identical amounts', () => {
    expect(amountsMatchExact(1000, 1000)).toBe(true)
  })

  it('matches amounts differing only in floating-point noise', () => {
    // 1000.004 rounds to 1000.00, same as 1000.00
    expect(amountsMatchExact(1000.004, 1000)).toBe(true)
  })

  it('rejects amounts differing by 0.01', () => {
    expect(amountsMatchExact(1000.01, 1000)).toBe(false)
  })

  it('rounds an exact half öre up, as roundOre does', () => {
    // 1.005 is stored as 1.00499999…: a naive Math.round(x * 100) / 100 read it as 1.00.
    expect(amountsMatchExact(1.005, 1.01)).toBe(true)
    expect(amountsMatchExact(10.075, 10.08)).toBe(true)
  })
})

// ============================================================
// amountsMatchFuzzy
// ============================================================

describe('amountsMatchFuzzy', () => {
  it('matches amounts within 1% tolerance', () => {
    // 990 vs 1000 → diff=10, tolerance=min(10,500)=10 → 10 <= 10
    expect(amountsMatchFuzzy(990, 1000)).toBe(true)
  })

  it('rejects amounts outside 1% tolerance', () => {
    // 980 vs 1000 → diff=20, tolerance=min(10,500)=10 → 20 > 10
    expect(amountsMatchFuzzy(980, 1000)).toBe(false)
  })

  it('returns false when invoiceTotal is 0', () => {
    expect(amountsMatchFuzzy(100, 0)).toBe(false)
  })

  it('caps tolerance at 500 SEK for large invoices', () => {
    // 100000 vs 100600 → diff=600, tolerance=min(100000*0.01=1000, 500)=500 → 600 > 500
    expect(amountsMatchFuzzy(100600, 100000)).toBe(false)
    // 100000 vs 100400 → diff=400, tolerance=500 → 400 <= 500
    expect(amountsMatchFuzzy(100400, 100000)).toBe(true)
  })
})

// ============================================================
// customerNameMatches
// ============================================================

describe('customerNameMatches', () => {
  it('matches when significant word from customer name appears in description', () => {
    expect(customerNameMatches('Kontorsbolaget AB', 'Betalning Kontorsbolaget', null)).toBe(true)
  })

  it('ignores words shorter than 3 characters', () => {
    // "AB" is 2 chars, filtered out
    expect(customerNameMatches('AB', 'AB payment', null)).toBe(false)
  })

  it('matches against merchant_name', () => {
    expect(customerNameMatches('Kontorsbolaget', 'Random description', 'Kontorsbolaget AB')).toBe(true)
  })

  it('returns false when customerName is undefined', () => {
    expect(customerNameMatches(undefined as unknown as string, 'Description', null)).toBe(false)
  })

  it('is case-insensitive', () => {
    expect(customerNameMatches('KONTORSBOLAGET', 'betalning kontorsbolaget', null)).toBe(true)
  })
})

// ============================================================
// calculateMatchScore
// ============================================================

describe('calculateMatchScore', () => {
  function makeTx(overrides: Partial<Transaction> = {}): Transaction {
    return makeTransaction({ amount: 12500, description: 'Betalning Kundnamn AB', merchant_name: null, ...overrides })
  }

  function makeInv(overrides: Partial<Invoice & { customer?: Customer }> = {}): Invoice & { customer?: Customer } {
    return {
      ...makeInvoice({ total: 12500 }),
      customer: makeCustomer({ name: 'Kundnamn AB' }),
      ...overrides,
    }
  }

  it('returns 0.95 for exact amount + customer name match', () => {
    const { confidence } = calculateMatchScore(makeTx(), makeInv())
    expect(confidence).toBe(0.95)
  })

  it('returns 0.80 for exact amount without customer match', () => {
    const { confidence } = calculateMatchScore(
      makeTx({ description: 'Random payment', merchant_name: null }),
      makeInv({ customer: makeCustomer({ name: 'Completely Different Co' }) })
    )
    expect(confidence).toBe(0.80)
  })

  it('returns 0.70 for fuzzy amount + customer name match', () => {
    // 12375 is within 1% of 12500 (diff=125, tolerance=min(125,500)=125)
    const { confidence } = calculateMatchScore(
      makeTx({ amount: 12375 }),
      makeInv()
    )
    expect(confidence).toBe(0.70)
  })

  it('returns 0.50 for fuzzy amount without customer match', () => {
    const { confidence } = calculateMatchScore(
      makeTx({ amount: 12375, description: 'Random', merchant_name: null }),
      makeInv({ customer: makeCustomer({ name: 'Completely Different Co' }) })
    )
    expect(confidence).toBe(0.50)
  })

  it('returns 0 confidence when no amount match', () => {
    const { confidence } = calculateMatchScore(
      makeTx({ amount: 99999 }),
      makeInv()
    )
    expect(confidence).toBe(0)
  })
})

// ============================================================
// loadInvoiceMatchPool + matchInvoiceCandidates (mock Supabase)
// ============================================================

describe('matchInvoiceCandidates', () => {
  const { supabase, mockResult } = createMockSupabase()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns empty for expense transactions (amount <= 0)', () => {
    const tx = makeTransaction({ amount: -1000, reference: 'F-2024001' })
    const pool = {
      invoices: [makeInvoice({ invoice_number: 'F-2024001', total: 1000, status: 'sent', remaining_amount: 1000 })],
    }
    expect(matchInvoiceCandidates(tx, pool).matches).toEqual([])
  })

  it('returns empty when Supabase query errors', async () => {
    mockResult({ data: null, error: { message: 'db error' } })
    const tx = makeTransaction({ amount: 12500 })
    const result = await matchesFor(supabase, tx)
    expect(result).toEqual([])
  })

  it('never proposes a quote or proforma: the candidate query is scoped to fakturor', async () => {
    const queued = createQueuedMockSupabase()
    queued.enqueue({ data: [], error: null })
    const tx = makeTransaction({ amount: 12500 })

    await matchesFor(queued.supabase, tx)

    expect(queued.findCalls('invoices', 'eq')).toContainEqual(['document_type', 'invoice'])
  })

  it('breaks a confidence tie in favour of the invoice that asked to be paid to the account the money landed on', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Betalning', merchant_name: null, cash_account_id: 'ca-1931' })
    const base = { total: 12500, status: 'sent' as const, remaining_amount: 12500, currency: 'SEK' as const }
    mockResult({
      data: [
        { ...makeInvoice({ id: 'inv-default', invoice_number: 'F-1', ...base }), payment_cash_account_id: null },
        { ...makeInvoice({ id: 'inv-1931', invoice_number: 'F-2', ...base }), payment_cash_account_id: 'ca-1931' },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(2)
    // Same score for both (exact amount, no customer name): scores untouched.
    expect(result[0].confidence).toBe(result[1].confidence)
    expect(result[0].invoice.id).toBe('inv-1931')
  })

  it('matches by OCR reference with confidence 0.99', async () => {
    const tx = makeTransaction({ amount: 12500, reference: 'F-2024001' })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: 'F-2024001', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.99)
    expect(result[0].matchReason).toContain('OCR-referens')
  })

  it('matches the OCR the invoice printed, check digit and all, at 0.99', async () => {
    // What the PDF prints, and therefore what the customer types into the bank.
    const printedOcr = generateOcrReference('F-2024001')
    expect(printedOcr).toBe('20240016')
    const tx = makeTransaction({ amount: 12500, reference: printedOcr })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: 'F-2024001', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.99)
    expect(result[0].matchReason).toContain('OCR-referens')
  })

  it('matches an OCR reference the bank wrote with separators', async () => {
    const tx = makeTransaction({ amount: 12500, reference: '2024 0016' })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: 'F-2024001', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.99)
  })

  it('does not treat a reference with a wrong check digit as an OCR match', async () => {
    // One digit off the printed OCR: the invoice may still be offered on its
    // amount, but never on the strength of the reference.
    const tx = makeTransaction({ amount: 12500, reference: '20240017', merchant_name: null })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: 'F-2024001', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.80)
    expect(result[0].matchReason).not.toContain('OCR-referens')
  })

  it("matches Bankgirot's length-digit OCR at 0.99, and not one whose length digit is wrong", async () => {
    // An invoice printed by another system: 316 + length digit 5 + check digit 8.
    expect(generateLengthDigitOcrReference('316')).toBe('31658')
    const invoice = { ...makeInvoice({ id: 'inv-316', invoice_number: '316', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) }
    mockResult({ data: [invoice], error: null })
    const result = await matchesFor(supabase, makeTransaction({ amount: 12500, reference: '31658' }))
    expect(result).toHaveLength(1)
    expect(result[0].invoice.id).toBe('inv-316')
    expect(result[0].confidence).toBe(0.99)
    expect(result[0].matchReason).toContain('OCR-referens')

    // 3164 + Luhn 1 is a valid OCR, but its length digit is not its length.
    mockResult({ data: [invoice], error: null })
    const wrong = await matchesFor(supabase, makeTransaction({ amount: 12500, reference: '31641', merchant_name: null }))
    expect(wrong).toHaveLength(1)
    expect(wrong[0].confidence).toBe(0.80)
    expect(wrong[0].matchReason).not.toContain('OCR-referens')
  })

  it('reads a reference as an invoice number before it reads it as another invoice\'s length-digit OCR', async () => {
    // 31658 is invoice 31658's own number and invoice 316's length-digit OCR:
    // the match it made before the length-digit form existed stands.
    const base = { total: 12500, status: 'sent' as const, remaining_amount: 12500, currency: 'SEK' as const }
    mockResult({
      data: [
        { ...makeInvoice({ id: 'inv-316', invoice_number: '316', ...base }) },
        { ...makeInvoice({ id: 'inv-31658', invoice_number: '31658', ...base }) },
      ],
      error: null,
    })
    const result = await matchesFor(supabase, makeTransaction({ amount: 12500, reference: '31658' }))
    expect(result.map((m) => m.invoice.id)).toEqual(['inv-31658'])
  })

  it('reads the length-digit OCR in the bank text as a whole number, ranked below the older forms', async () => {
    // PSD2 feeds often write the payer's OCR into the text, not the reference.
    const base = { total: 12500, status: 'sent' as const, remaining_amount: 12500, currency: 'SEK' as const }
    const i1316 = { ...makeInvoice({ id: 'inv-1316', invoice_number: '1316', ...base }) }
    const withLength = generateLengthDigitOcrReference('1316')!
    expect(withLength).toBe('131664')
    mockResult({ data: [i1316], error: null })
    const inText = await matchesFor(supabase, makeTransaction({ amount: 400, description: `${withLength} Inbetalning`, merchant_name: null, reference: null }))
    expect(inText.map((m) => [m.invoice.id, m.confidence])).toEqual([['inv-1316', 0.85]])

    // Inside a longer digit run it is not the reference.
    mockResult({ data: [i1316], error: null })
    expect(await matchesFor(supabase, makeTransaction({ amount: 400, description: `9${withLength} Inbetalning`, merchant_name: null, reference: null }))).toEqual([])

    // 131664 is also invoice 131664's own number: that reading stands alone.
    mockResult({ data: [i1316, { ...makeInvoice({ id: 'inv-131664', invoice_number: '131664', ...base }) }], error: null })
    const ranked = await matchesFor(supabase, makeTransaction({ amount: 400, description: `${withLength} Inbetalning`, merchant_name: null, reference: null }))
    expect(ranked.map((m) => m.invoice.id)).toEqual(['inv-131664'])
  })

  it('falls back to 0.85 for an OCR buried in the bank text, and still scores every invoice on amount', async () => {
    const tx = makeTransaction({
      amount: 9000,
      description: `Inbetalning ${generateOcrReference('F-2024001')}`,
      merchant_name: null,
      reference: null,
    })
    mockResult({
      data: [
        // Named by the OCR in the text, but the amount is nowhere near.
        { ...makeInvoice({ id: 'inv-ocr', invoice_number: 'F-2024001', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
        // Unrelated reference, exact amount: proves the fallback did not
        // short-circuit the amount scoring the way an exact reference does.
        { ...makeInvoice({ id: 'inv-amount', invoice_number: 'F-2024002', total: 9000, status: 'sent', remaining_amount: 9000, currency: 'SEK' }) },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(2)
    expect(result[0].invoice.id).toBe('inv-ocr')
    expect(result[0].confidence).toBe(0.85)
    expect(result[0].matchReason).toContain('banktexten')
    expect(result[1].invoice.id).toBe('inv-amount')
    expect(result[1].confidence).toBe(0.80)
  })

  it('does not read a short digit run in the bank text as a reference', async () => {
    // "701" is below the digit floor; the card suffix must not name the invoice.
    const tx = makeTransaction({ amount: 9000, description: 'Kortköp 701', merchant_name: null, reference: null })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: '701', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toEqual([])
  })

  it('never suggests a credit note, even when the printed OCR matches', async () => {
    const tx = makeTransaction({ amount: 12500, reference: generateOcrReference('KR-F-2024001') })
    mockResult({
      data: [
        makeInvoice({
          invoice_number: 'KR-F-2024001',
          status: 'sent',
          total: -12500,
          credited_invoice_id: 'original-invoice-1',
        }),
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)

    expect(result).toEqual([])
  })

  it('never suggests a credit note, even when its OCR reference matches', async () => {
    const tx = makeTransaction({ amount: 12500, reference: 'KR-F-2024001' })
    mockResult({
      data: [
        makeInvoice({
          invoice_number: 'KR-F-2024001',
          status: 'sent',
          total: -12500,
          credited_invoice_id: 'original-invoice-1',
        }),
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)

    expect(result).toEqual([])
  })

  it('returns immediately on OCR match without further scoring', async () => {
    const tx = makeTransaction({ amount: 12500, reference: 'F-2024001' })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: 'F-2024001', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
        // Second invoice with exact amount: should not be scored
        {
          ...makeInvoice({ id: 'inv-2', invoice_number: 'F-2024002', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
          customer: makeCustomer({ name: 'Test match description' }),
        },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    // Only the OCR match should be returned
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.99)
  })

  it('scores exact amount + customer name at 0.95', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Betalning Testbolaget', reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
        customer: makeCustomer({ name: 'Testbolaget AB' }),
      }],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.95)
  })

  it('scores exact amount only at 0.80', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Unrelated text', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
        customer: makeCustomer({ name: 'Completely Different Name' }),
      }],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.80)
  })

  it('sorts matches by confidence descending', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Betalning Testbolaget', merchant_name: null, reference: null })
    mockResult({
      data: [
        // Exact amount, no name match → 0.80
        {
          ...makeInvoice({ id: 'inv-low', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
          customer: makeCustomer({ name: 'Nope Corp' }),
        },
        // Exact amount + name match → 0.95
        {
          ...makeInvoice({ id: 'inv-high', total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
          customer: makeCustomer({ name: 'Testbolaget AB' }),
        },
      ],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(2)
    expect(result[0].confidence).toBe(0.95)
    expect(result[1].confidence).toBe(0.80)
  })

  it('filters out matches below 0.50 threshold', async () => {
    const tx = makeTransaction({ amount: 99999, description: 'No match', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 50000, status: 'sent', remaining_amount: 50000, currency: 'SEK' }),
        customer: makeCustomer({ name: 'Irrelevant' }),
      }],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toEqual([])
  })

  it('uses remaining_amount for partially_paid invoices', async () => {
    const tx = makeTransaction({ amount: 5000, description: 'Unrelated', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, remaining_amount: 5000, status: 'partially_paid', currency: 'SEK' }),
        customer: makeCustomer({ name: 'Different' }),
      }],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.80) // exact amount match
  })

  it('skips invoices with non-matching currency', async () => {
    const tx = makeTransaction({ amount: 12500, currency: 'SEK', description: 'Payment', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, remaining_amount: 12500, status: 'sent', currency: 'EUR', total_sek: null }),
        customer: makeCustomer({ name: 'Different' }),
      }],
      error: null,
    })

    const result = await matchesFor(supabase, tx)
    // EUR invoice with no total_sek → currency mismatch → skipped
    expect(result).toEqual([])
  })
})

// ============================================================
// matchInvoiceCandidates: a reference in the bank text is a whole number
// ============================================================

describe('matchInvoiceCandidates: reference in bank text', () => {
  const { supabase, mockResult } = createMockSupabase()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The amount never lines up (9 000 against 12 500), so any suggestion can
  // only come from the reference fallback.
  async function suggestFor(description: string, invoiceNumber: string) {
    const tx = makeTransaction({ amount: 9000, description, merchant_name: null, reference: null })
    mockResult({
      data: [
        { ...makeInvoice({ invoice_number: invoiceNumber, total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }) },
      ],
      error: null,
    })
    return matchesFor(supabase, tx)
  }

  it.each([
    ['an ISO date', 'Inbetalning 2026-10-11', '1011'],
    ['a compact date', 'BG inbet 261011', '1011'],
    ['an amount with a thousands separator', 'Inbetalning 12 345,00 kr', '2345'],
    ['an amount with öre', 'Belopp 31 011,00', '1011'],
    ['the OCR of another invoice', `OCR ${generateOcrReference('41011')}`, '1011'],
    ['a bankgiro number', 'Insättning BG 5050-1055', '5010'],
  ])('does not read invoice digits inside %s as the reference', async (_label, description, invoiceNumber) => {
    expect(await suggestFor(description, invoiceNumber)).toEqual([])
  })

  it('still reads a reference the bank text states on its own', async () => {
    const result = await suggestFor('Faktura 1011', '1011')
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.85)
    expect(result[0].matchReason).toContain('banktexten')
  })

  it('still reads the printed OCR when the bank wrote it in groups', async () => {
    expect(generateOcrReference('F-2024001')).toBe('20240016')
    const result = await suggestFor('BG inbet 2024 0016', 'F-2024001')
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.85)
  })

  it('still reads an invoice number whose series prefix carries digits and a dash', async () => {
    const result = await suggestFor('Faktura 2026-001', '2026-001')
    expect(result).toHaveLength(1)
    expect(result[0].confidence).toBe(0.85)
  })
})

// ============================================================
// bestInvoiceMatch
// ============================================================

describe('bestInvoiceMatch', () => {
  const { supabase, mockResult } = createMockSupabase()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns highest-confidence match when above minConfidence', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Unrelated', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
        customer: makeCustomer({ name: 'Different' }),
      }],
      error: null,
    })

    const result = await bestFor(supabase, tx)
    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.80)
  })

  it('returns null when best match below minConfidence', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Unrelated', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
        customer: makeCustomer({ name: 'Different' }),
      }],
      error: null,
    })

    // minConfidence 0.90 → 0.80 match rejected
    const result = await bestFor(supabase, tx, 0.90)
    expect(result).toBeNull()
  })

  it('defaults minConfidence to 0.80', async () => {
    const tx = makeTransaction({ amount: 12500, description: 'Unrelated', merchant_name: null, reference: null })
    mockResult({
      data: [{
        ...makeInvoice({ total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
        customer: makeCustomer({ name: 'Different' }),
      }],
      error: null,
    })

    // Exact amount only → 0.80, meets default threshold
    const result = await bestFor(supabase, tx)
    expect(result).not.toBeNull()
  })
})

// ============================================================
// bestInvoiceMatch: a tie at the top is the person's call
// ============================================================
//
// A bankgiro deposit arrives from the bank feed as the receiving bankgiro and
// an amount, with no OCR and no payer. Three tenants were sent rent of the same
// amount: the amount alone cannot say which of them paid, so no invoice is
// offered as the match. Offering the first by id suggested another tenant's
// invoice as often as the right one.

describe('bestInvoiceMatch: equal candidates', () => {
  const rent = (id: string, number: string, tenant: string, extra: Partial<Invoice> = {}) => ({
    ...makeInvoice({ id, invoice_number: number, total: 6200, status: 'sent', remaining_amount: 6200, currency: 'SEK', ...extra }),
    customer: makeCustomer({ name: tenant }),
  })
  const deposit = (overrides: Partial<Transaction> = {}) =>
    makeTransaction({ amount: 6200, description: 'BG 123-4567', merchant_name: null, reference: null, ...overrides })

  it('offers no invoice when the amount fits several open invoices and nothing else tells them apart', () => {
    const pool = {
      invoices: [rent('inv-a', '101', 'Hyresgäst Ett'), rent('inv-b', '102', 'Hyresgäst Två'), rent('inv-c', '103', 'Hyresgäst Tre')],
    }

    expect(bestInvoiceMatch(deposit(), pool, 0.5)).toBeNull()
    // Every one of them is still a candidate the person can pick.
    expect(matchInvoiceCandidates(deposit(), pool).matches.map((m) => m.invoice.id)).toEqual(['inv-a', 'inv-b', 'inv-c'])
  })

  it('offers the invoice the account the money landed on tells apart', () => {
    const pool = {
      invoices: [
        { ...rent('inv-a', '101', 'Hyresgäst Ett'), payment_cash_account_id: null },
        { ...rent('inv-b', '102', 'Hyresgäst Två'), payment_cash_account_id: 'ca-1931' },
      ] as never,
    }

    expect(bestInvoiceMatch(deposit({ cash_account_id: 'ca-1931' }), pool, 0.5)?.invoice.id).toBe('inv-b')
  })

  it('offers the invoice whose customer the bank text names, above the others of the same amount', () => {
    const pool = {
      invoices: [rent('inv-a', '101', 'Hyresgäst Ett'), rent('inv-b', '102', 'Testgatan Fastigheter'), rent('inv-c', '103', 'Hyresgäst Tre')],
    }

    const best = bestInvoiceMatch(deposit({ description: 'BG 123-4567 TESTGATAN' }), pool, 0.5)
    expect(best?.invoice.id).toBe('inv-b')
    expect(best?.confidence).toBe(0.95)
  })

  it('offers the month the bank text names when one customer has two open invoices of the amount', () => {
    const pool = {
      invoices: [rent('inv-a', '202600425', 'Testgatan Fastigheter'), rent('inv-b', '202600426', 'Testgatan Fastigheter')],
    }

    const named = bestInvoiceMatch(deposit({ description: 'TESTGATAN FAKTURA 202600426' }), pool, 0.5)
    expect(named?.invoice.id).toBe('inv-b')
    expect(named?.confidence).toBe(0.95)
    // The name alone fits both months the same: the person picks.
    expect(bestInvoiceMatch(deposit({ description: 'BG 123-4567 TESTGATAN' }), pool, 0.5)).toBeNull()
  })

  it('reads a reference that names several invoices with the same tie-breakers as an amount', () => {
    const pool = {
      invoices: [
        { ...rent('inv-f', 'F-202600425', 'Hyresgäst Ett'), payment_cash_account_id: null },
        { ...rent('inv-g', 'G-202600425', 'Hyresgäst Två'), payment_cash_account_id: null },
        { ...rent('inv-h', 'H-202600425', 'Hyresgäst Tre'), payment_cash_account_id: 'ca-1931' },
      ] as never,
    }

    expect(bestInvoiceMatch(deposit({ reference: '202600425', cash_account_id: 'ca-1931' }), pool, 0.5)?.invoice.id).toBe('inv-h')
    expect(offeredInvoiceMatch(deposit({ reference: '202600425', cash_account_id: 'ca-other' }), pool, 0.5)).toBe('tie')
  })

  it('offers the invoice the OCR names, whatever other invoices share its amount', () => {
    const pool = {
      invoices: [rent('inv-a', '101', 'Hyresgäst Ett'), rent('inv-b', '102', 'Hyresgäst Två'), rent('inv-c', '103', 'Hyresgäst Tre')],
    }

    const best = bestInvoiceMatch(deposit({ reference: generateOcrReference('103') }), pool, 0.5)
    expect(best?.invoice.id).toBe('inv-c')
    expect(best?.confidence).toBe(0.99)
  })
})

// ============================================================
// loadInvoiceMatchPool: paid-voucher status-leak guard
// ============================================================
//
// Defensive filter added because manual verifikationer (booked outside the
// match-invoice flow) leave the invoice in 'sent' status even though a
// payment voucher exists via invoice_payments. Matching such an invoice
// would double-book the bank receipt. Tests verify that:
//   - sent/overdue invoices with an invoice_payments.journal_entry_id are
//     excluded from the candidate list
//   - partially_paid invoices remain candidates regardless (they may take
//     more payments legitimately)
//   - invoices without payment rows still pass through unchanged

describe('loadInvoiceMatchPool: status-leak guard', () => {
  it('excludes a sent invoice that already has a payment voucher', async () => {
    const { supabase: queuedSupabase, enqueue } = createQueuedMockSupabase()
    const inv = {
      ...makeInvoice({
        id: 'inv-leaked',
        total: 1000,
        status: 'sent',
        remaining_amount: 1000,
        currency: 'SEK',
      }),
      customer: makeCustomer({ name: 'Acme AB' }),
    }
    enqueue({ data: [inv], error: null })
    enqueue({ data: [{ invoice_id: 'inv-leaked' }], error: null })

    const tx = makeTransaction({ amount: 1000, description: 'Acme payment', reference: null })
    const result = await matchesFor(queuedSupabase, tx)
    expect(result).toEqual([])
  })

  it('keeps a partially_paid invoice as a candidate even with a prior payment voucher', async () => {
    const { supabase: queuedSupabase, enqueue } = createQueuedMockSupabase()
    const inv = {
      ...makeInvoice({
        id: 'inv-partial',
        total: 1000,
        status: 'partially_paid',
        remaining_amount: 400,
        currency: 'SEK',
      }),
      customer: makeCustomer({ name: 'Acme AB' }),
    }
    enqueue({ data: [inv], error: null })
    // The status-leak guard only queries when there are sent/overdue rows;
    // partially_paid invoices skip the second query, so no enqueue needed.

    const tx = makeTransaction({ amount: 400, description: 'Acme partial', reference: null })
    const result = await matchesFor(queuedSupabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].invoice.id).toBe('inv-partial')
  })

  it('passes sent invoices through when no payment rows exist for them', async () => {
    const { supabase: queuedSupabase, enqueue } = createQueuedMockSupabase()
    const inv = {
      ...makeInvoice({
        id: 'inv-clean',
        total: 1000,
        status: 'sent',
        remaining_amount: 1000,
        currency: 'SEK',
      }),
      customer: makeCustomer({ name: 'Acme AB' }),
    }
    enqueue({ data: [inv], error: null })
    enqueue({ data: [], error: null })

    const tx = makeTransaction({ amount: 1000, description: 'Acme payment', reference: null })
    const result = await matchesFor(queuedSupabase, tx)
    expect(result).toHaveLength(1)
    expect(result[0].invoice.id).toBe('inv-clean')
  })
})

// ============================================================
// matchInvoiceCandidates: unconverted foreign-currency invoices
// ============================================================
//
// A foreign-currency invoice with no stored SEK conversion is not comparable
// to a kronor bank row, so it is excluded from candidacy. That is correct (the
// alternative is "matching" 1 000 EUR against 1 000 kr) but it used to be
// silent: the user saw no suggestion and no explanation. The exclusion is now
// reported so a caller can point at the repair,
// POST /api/invoices/{id}/refresh-exchange-rate.

describe('matchInvoiceCandidates: unconverted FX exclusions', () => {
  function enqueueSingleInvoice(inv: unknown) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [inv], error: null })
    // Status-leak guard's invoice_payments lookup.
    enqueue({ data: [], error: null })
    return supabase
  }

  it('reports no exclusions for an ordinary SEK match', async () => {
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({ total: 12500, status: 'sent', remaining_amount: 12500, currency: 'SEK' }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toHaveLength(1)
    expect(result.matches[0].confidence).toBe(0.80)
    expect(result.unconvertedFxCount).toBe(0)
    expect(result.unconvertedFxInvoices).toEqual([])
  })

  it('still matches a EUR invoice that has a stored SEK conversion', async () => {
    // 1 000 EUR booked at 12.50 → total_sek 12 500 vs a 12 500 kr receipt.
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({
        total: 1000,
        remaining_amount: 1000,
        status: 'sent',
        currency: 'EUR',
        total_sek: 12500,
        exchange_rate: 12.5,
      }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toHaveLength(1)
    expect(result.matches[0].confidence).toBe(0.80)
    expect(result.unconvertedFxCount).toBe(0)
  })

  it('excludes a EUR invoice with no SEK conversion AND reports it', async () => {
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({
        id: 'inv-eur-no-rate',
        invoice_number: 'F-2024099',
        total: 1000,
        remaining_amount: 1000,
        status: 'sent',
        currency: 'EUR',
        total_sek: null,
        exchange_rate: null,
      }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toEqual([])
    expect(result.unconvertedFxCount).toBe(1)
    expect(result.unconvertedFxInvoices).toEqual([
      {
        invoiceId: 'inv-eur-no-rate',
        invoiceNumber: 'F-2024099',
        currency: 'EUR',
        reason: 'unconverted_fx',
      },
    ])
  })

  it('does not report a SEK invoice against a foreign bank row as an FX exclusion', async () => {
    // Nothing a rate refresh on the invoice would fix: the bank row is the
    // foreign side. Still excluded, just not as an unconverted-FX invoice.
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({ total: 12500, remaining_amount: 12500, status: 'sent', currency: 'SEK' }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, currency: 'EUR', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toEqual([])
    expect(result.unconvertedFxCount).toBe(0)
  })

  // total_sek = 0 passes the `total_sek != null` currency guard and then hits
  // the conversion's old `return invoiceAmount` fallback, comparing 1 000 EUR
  // against a 1 000 kr receipt and scoring it an exact match at 0.80. The
  // fallback now returns null, so the invoice is not comparable at all.
  const zeroConversionInvoice = () => ({
    ...makeInvoice({
      id: 'inv-eur-zero-sek',
      total: 1000,
      remaining_amount: 1000,
      status: 'sent',
      currency: 'EUR',
      total_sek: 0,
    }),
    customer: makeCustomer({ name: 'Different' }),
  })
  const zeroConversionTx = () =>
    makeTransaction({ amount: 1000, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })

  it('never matches the raw foreign total when the stored conversion is zero', async () => {
    const supabase = enqueueSingleInvoice(zeroConversionInvoice())

    const result = await matchesFor(supabase, zeroConversionTx())

    expect(result).toEqual([])
  })

  it('reports the zero-conversion invoice as an unconverted FX exclusion', async () => {
    const supabase = enqueueSingleInvoice(zeroConversionInvoice())

    const result = await candidatesFor(supabase, zeroConversionTx())

    expect(result.unconvertedFxCount).toBe(1)
    expect(result.unconvertedFxInvoices[0].invoiceId).toBe('inv-eur-zero-sek')
  })
})

// ============================================================
// matchInvoiceCandidates: currency normalization
// ============================================================
//
// `invoices.currency` and `transactions.currency` are both nullable with
// DEFAULT 'SEK', so a legacy NULL (or a lowercase code) means kronor. The raw
// `invoice.currency === transaction.currency` comparison sent those rows down
// the cross-currency branch, where `total_sek` (DEFAULT 0) is never usable, so
// legacy NULL-currency invoices were excluded from ALL matching with no
// exclusion report either (isUnconvertedForeignInvoice required a truthy
// currency). Both helpers now normalize through normalizeCurrencyCode.

describe('matchInvoiceCandidates: currency normalization', () => {
  function enqueueSingleInvoice(inv: unknown) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [inv], error: null })
    // Status-leak guard's invoice_payments lookup.
    enqueue({ data: [], error: null })
    return supabase
  }

  it('matches a legacy NULL-currency invoice against a SEK bank row', async () => {
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({
        total: 12500,
        remaining_amount: 12500,
        status: 'sent',
        currency: null as unknown as Invoice['currency'],
        total_sek: 0,
      }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toHaveLength(1)
    expect(result.matches[0].confidence).toBe(0.80)
    // NULL means SEK per the column default: never an FX exclusion.
    expect(result.unconvertedFxCount).toBe(0)
    expect(result.unconvertedFxInvoices).toEqual([])
  })

  it('compares currency codes case-insensitively', async () => {
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({
        total: 12500,
        remaining_amount: 12500,
        status: 'sent',
        currency: 'sek' as unknown as Invoice['currency'],
      }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toHaveLength(1)
    expect(result.unconvertedFxCount).toBe(0)
  })

  it('never reports a NULL-currency invoice as an unconverted FX exclusion', async () => {
    // Amounts deliberately do not line up: no match, but the miss is an
    // ordinary amount miss, not a swallowed FX exclusion.
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({
        total: 999,
        remaining_amount: 999,
        status: 'sent',
        currency: null as unknown as Invoice['currency'],
        total_sek: 0,
      }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 12500, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toEqual([])
    expect(result.unconvertedFxCount).toBe(0)
    expect(result.unconvertedFxInvoices).toEqual([])
  })

  it('falls back to the stored exchange_rate when total_sek was never written', async () => {
    // Same SEK-resolution as duplicate-guard-currency.ts#invoiceAmountSek (one
    // definition): total_sek 0 means "not stored", the booked exchange_rate is
    // still a STORED conversion and makes the invoice comparable.
    const supabase = enqueueSingleInvoice({
      ...makeInvoice({
        total: 1000,
        remaining_amount: 1000,
        status: 'sent',
        currency: 'EUR',
        total_sek: 0,
        exchange_rate: 11.5,
      }),
      customer: makeCustomer({ name: 'Different' }),
    })

    const tx = makeTransaction({ amount: 11500, currency: 'SEK', description: 'Unrelated', merchant_name: null, reference: null })
    const result = await candidatesFor(supabase, tx)

    expect(result.matches).toHaveLength(1)
    expect(result.matches[0].confidence).toBe(0.80)
    expect(result.unconvertedFxCount).toBe(0)
  })
})
