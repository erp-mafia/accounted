import { describe, it, expect } from 'vitest'
import {
  buildInvoicePaymentClearingLines,
  InvoiceBookingRateMissingError,
  MATCH_INVOICE_BOOKING_RATE_MISSING,
} from '../invoice-payment-lines'
import { getErrorMessage } from '@/lib/errors/get-error-message'

describe('buildInvoicePaymentClearingLines', () => {
  describe('same currency (SEK invoice + SEK tx)', () => {
    it('full payment: 1930 = 1510 = tx amount, no FX line', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 1250, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1250, total: 1250, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(1250)
      expect(result.arSek).toBe(1250)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 1250, credit_amount: 0 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510', debit_amount: 0, credit_amount: 1250 })
    })

    it('partial payment: 1930 = 1510 = tx amount (the actual SEK received)', () => {
      // Scenario from the user: invoice 1 250, prior 230 partial, now 1 000 hits.
      // 1930/1510 must equal 1 000 (not 1 250). After this verifikat the invoice
      // remaining is 20 SEK and status stays partially_paid (handled by the
      // caller, not this helper).
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1020, total: 1250, paid_amount: 230 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(1000)
      expect(result.arSek).toBe(1000)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })

    it('expense tx (negative amount) treats absolute SEK value', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: -500, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 500, total: 500, paid_amount: 0 },
        'desc', undefined, '1930',
      )
      expect(result.bankSek).toBe(500)
      expect(result.arSek).toBe(500)
    })
  })

  describe('cross currency (USD invoice + SEK tx)', () => {
    it('bank received MORE SEK than booked: gain to 3960', () => {
      // Invoice 100 USD booked at 10.00 (1000 SEK on 1510)
      // Bank receives 1100 SEK (rate moved to 11.00 by payment date)
      // FX gain = 100 SEK → 3960 credit
      const result = buildInvoicePaymentClearingLines(
        { amount: 1100, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 10, remaining_amount: 100, total: 100, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(1100)
      expect(result.arSek).toBe(1000)
      expect(result.fxDiffSek).toBe(-100)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 1100 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510', credit_amount: 1000 })
      expect(result.lines[2]).toMatchObject({
        account_number: '3960',
        credit_amount: 100,
        line_description: 'Valutakursvinst',
      })
      // Balanced
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('ambiguous loss scenario (bank < SEK booked) is treated as partial: defers FX', () => {
      // Invoice 100 USD booked at 10.50 (1050 SEK on 1510)
      // Bank receives 1000 SEK: could be (a) partial payment that didn't
      // cover the full USD amount, or (b) full payment at a worse FX rate.
      // From a SEK-only bank tx we can't distinguish; defaulting to "partial"
      // is the safer choice (no premature 1510 zeroing). If the user knows
      // it's actually a full-clear-with-loss, they use mark-paid with an
      // explicit exchange_rate_difference instead.
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 10.5, remaining_amount: 100, total: 100, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(1000)
      expect(result.arSek).toBe(1000)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })

    it('partial cross-currency WITH paidInInvoiceCurrency: posts proportional 1510 credit + FX-diff line', () => {
      // The proper-FX path (round-10): caller supplies the invoice-currency
      // equivalent of the bank payment, computed at today's Riksbanken rate.
      // The helper credits 1510 by that × invoice.exchange_rate (the
      // booking rate) and posts the FX-diff line so the verifikat balances.
      //
      // Scenario: 1000 SEK bank tx, invoice 140 USD @ 9.30 (booked). Today
      // Riksbanken rate: 10.45. paidInInvoiceCurrency = 1000/10.45 = 95.6938.
      // arSek = 95.6938 × 9.30 = 889.95. fxDiff = 889.95 - 1000 = -110.05
      // (negative → gain → 3960 Cr 110.05).
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 9.3, remaining_amount: 140, total: 140, paid_amount: 0 },
        'Inbetalning kundfaktura',
        95.6938, // paidInInvoiceCurrency
        '1930',
      )
      expect(result.bankSek).toBe(1000)
      expect(result.arSek).toBeCloseTo(889.95, 1)
      expect(result.fxDiffSek).toBeCloseTo(-110.05, 1)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 1000 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510' })
      expect(result.lines[2]).toMatchObject({
        account_number: '3960',
        line_description: 'Valutakursvinst',
      })
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.abs(debit - credit)).toBeLessThanOrEqual(0.005)
    })

    it('cross-currency WITH paidInInvoiceCurrency, bank < booked: loss to 7960', () => {
      // Mirror of the gain case above with the opposite sign: guards the
      // kursförlust branch the route's gain-only assertion never reaches
      // (Swedish compliance review, PR #615). Invoice 100 USD booked at 9.30
      // (930 SEK on 1510); the 100 USD settlement only fetched 900 SEK at the
      // weaker 9.00 payment-date rate. arSek = 100 × 9.30 = 930.
      // fxDiff = 930 − 900 = +30 (positive → kursförlust → 7960 Dr 30).
      const result = buildInvoicePaymentClearingLines(
        { amount: 900, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 9.3, remaining_amount: 100, total: 100, paid_amount: 0 },
        'Inbetalning kundfaktura',
        100, // paidInInvoiceCurrency (full settlement at today's 9.00 rate)
        '1930',
      )
      expect(result.bankSek).toBe(900)
      expect(result.arSek).toBeCloseTo(930, 2)
      expect(result.fxDiffSek).toBeCloseTo(30, 2)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 900 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510', credit_amount: 930 })
      expect(result.lines[2]).toMatchObject({
        account_number: '7960',
        debit_amount: 30,
        line_description: 'Valutakursförlust',
      })
      // Balanced to the öre: Dr 900 + 30 = 930 = Cr 930.
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.abs(debit - credit)).toBeLessThanOrEqual(0.005)
    })

    it('partial cross-currency payment defers FX: bank-leg = AR-leg = bankSek, no 3960/7960 line', () => {
      // Invoice 140 USD @ 15.30 (2142 SEK booked on 1510)
      // Bank receives 230 SEK: way below the 2142 remaining. If we credited
      // the full 2142 to 1510 we'd zero the GL balance while the invoice row
      // stayed partially_paid (BFL 5 kap 4-5§ violation). Defer FX to the
      // final settlement that closes the invoice.
      const result = buildInvoicePaymentClearingLines(
        { amount: 230, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 15.3, remaining_amount: 140, total: 140, paid_amount: 0 },
        'Delbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(230)
      expect(result.arSek).toBe(230)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 230 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510', credit_amount: 230 })
    })

    it('exact match: no FX line', () => {
      // Invoice 100 USD @ 10.00 (1000 SEK booked); bank receives 1000 SEK
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 10, remaining_amount: 100, total: 100, paid_amount: 0 },
        'desc', undefined, '1930',
      )
      expect(result.bankSek).toBe(1000)
      expect(result.arSek).toBe(1000)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })

    it('sub-öre FX diff is suppressed (within floating-point tolerance)', () => {
      // 100.001 USD × 10 = 1000.01, but bookkeeping rounds at the line level
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        {
          currency: 'USD',
          exchange_rate: 10,
          remaining_amount: 100.0001,
          total: 100.0001,
          paid_amount: 0,
        },
        'desc', undefined, '1930',
      )
      expect(Math.abs(result.fxDiffSek)).toBeLessThanOrEqual(0.005)
      expect(result.lines).toHaveLength(2)
    })
  })

  describe('öresavrundning (pure SEK, sub-krona difference → 3740)', () => {
    it('customer paid a sub-krona SHORT: clears full 1510, books 3740 debit (förlust)', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1000.25, total: 1000.25, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.arSek).toBe(1000.25) // full remaining cleared → invoice settles
      expect(result.oreRoundingSek).toBe(0.25)
      expect(result.lines).toHaveLength(3)
      expect(result.lines.find((l) => l.account_number === '1930')?.debit_amount).toBe(1000)
      expect(result.lines.find((l) => l.account_number === '1510')?.credit_amount).toBe(1000.25)
      expect(result.lines.find((l) => l.account_number === '3740')?.debit_amount).toBe(0.25)
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('customer paid a sub-krona OVER: clears full 1510, books 3740 credit (vinst)', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000.25, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1000, total: 1000, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.arSek).toBe(1000)
      expect(result.oreRoundingSek).toBe(-0.25)
      expect(result.lines.find((l) => l.account_number === '3740')?.credit_amount).toBe(0.25)
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('a ≥1 kr shortfall stays a partial (no 3740, AR = bank)', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 600, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1000, total: 1000, paid_amount: 0 },
        'Delbetalning kundfaktura', undefined, '1930',
      )
      expect(result.arSek).toBe(600)
      expect(result.oreRoundingSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })
  })

  describe('same currency foreign (USD invoice + USD tx)', () => {
    it('clears 1510 at the booking rate and books the realized kursdiff, using tx amount_sek for the bank-leg', () => {
      // USD-denominated bank account paying a USD invoice: ingest converts
      // tx → SEK using the bank-date rate (amount_sek = 1 100). The 100 USD
      // receivable was BOOKED at 10,00 (1 000 kr on 1510), so:
      //   arSek     = 100 × 10,00 = 1 000,00
      //   fxDiffSek = 1 000,00 − 1 100,00 = −100,00 → kursvinst → 3960 Cr 100
      const result = buildInvoicePaymentClearingLines(
        { amount: 100, amount_sek: 1100, currency: 'USD', exchange_rate: 11 },
        { currency: 'USD', exchange_rate: 10, remaining_amount: 100, total: 100, paid_amount: 0 },
        'desc', undefined, '1930',
      )
      expect(result.bankSek).toBe(1100)
      expect(result.arSek).toBe(1000)
      expect(result.fxDiffSek).toBe(-100)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 1100 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510', credit_amount: 1000 })
      expect(result.lines[2]).toMatchObject({
        account_number: '3960',
        credit_amount: 100,
        line_description: 'Valutakursvinst',
      })
      // Balanced: Dr 1100 = Cr 1000 + 100.
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })
  })

  describe('missing invoice booking rate (foreign invoice, no exchange_rate)', () => {
    // Reported case: a 1 000 EUR invoice settled by an 11 496,70 kr deposit
    // while invoice.exchange_rate was never populated. The old `?? 1` valued
    // the receivable at 1 000 (EUR read as SEK) and posted
    // 11 496,70 − 1 000 = 10 496,70 kr to 3960 as a phantom kursvinst:
    // revenue understated and FX gain overstated by the whole amount, with a
    // verifikat that balanced so no trigger fired. Per ML 8 kap 21-23§ the
    // receivable is valued at the rate on the taxable event and the FX
    // difference is the movement between that rate and the settlement rate:
    // with no booking rate there is no difference to compute, only a guess.
    const EUR_INVOICE_NO_RATE = {
      currency: 'EUR',
      exchange_rate: null,
      remaining_amount: 1000,
      total: 1000,
      paid_amount: 0,
    }
    const BANK_11496_70 = {
      amount: 11496.7,
      amount_sek: null,
      currency: 'SEK',
      exchange_rate: null,
    }

    it('fallback path (no paidInInvoiceCurrency): throws instead of booking a 10 496,70 phantom 3960 gain', () => {
      expect(() =>
        buildInvoicePaymentClearingLines(
          BANK_11496_70,
          EUR_INVOICE_NO_RATE,
          'Inbetalning kundfaktura', undefined, '1930',
        ),
      ).toThrow(InvoiceBookingRateMissingError)
    })

    it('spot-rate path (with paidInInvoiceCurrency): throws too', () => {
      // paidInInvoiceCurrency = 11496.70 / 11.4967 = 1000 EUR. Without the
      // BOOKING rate the AR leg is still unknown, so this path must fail
      // exactly like the fallback: it used the same `?? 1`.
      expect(() =>
        buildInvoicePaymentClearingLines(
          BANK_11496_70,
          EUR_INVOICE_NO_RATE,
          'Inbetalning kundfaktura',
          1000, '1930',
        ),
      ).toThrow(InvoiceBookingRateMissingError)
    })

    it('carries the structured code and the offending currency/rate', () => {
      try {
        buildInvoicePaymentClearingLines(BANK_11496_70, EUR_INVOICE_NO_RATE, 'desc', undefined, '1930')
        expect.unreachable('should have thrown')
      } catch (err) {
        const e = err as InvoiceBookingRateMissingError
        expect(e.code).toBe(MATCH_INVOICE_BOOKING_RATE_MISSING)
        expect(e.invoiceCurrency).toBe('EUR')
        expect(e.exchangeRate).toBeNull()
      }
    })

    it('without a rate, the kronor its verifikat holds on 1510 are its booked value', () => {
      // Booked or corrected to 11 300,00 for 1 000 EUR; the bank credited
      // 11 496,70: the kursvinst is the difference between the two.
      const result = buildInvoicePaymentClearingLines(
        BANK_11496_70,
        { ...EUR_INVOICE_NO_RATE, carried_sek: 11300 },
        'Inbetalning kundfaktura', 1000, '1930',
      )
      expect(result.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['1930', 11496.7, 0],
        ['1510', 0, 11300],
        ['3960', 0, 196.7],
      ])
    })

    it('without a rate, a part payment clears its share of those kronor', () => {
      // 400 of 1 000 EUR on a EUR account, worth 4 500,00: 4 520,00 leaves 1510.
      const result = buildInvoicePaymentClearingLines(
        { amount: 400, amount_sek: 4500, currency: 'EUR', exchange_rate: 11.25 },
        { ...EUR_INVOICE_NO_RATE, carried_sek: 11300 },
        'Delbetalning', undefined, '1930',
      )
      expect(result.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['1930', 4500, 0],
        ['1510', 0, 4520],
        ['7960', 20, 0],
      ])
    })

    it('without a rate, a verifikat that books the foreign figure as kronor is still refused', () => {
      // 1 000 EUR as 1 000 kr: the gap to the bank is no kursvinst.
      expect(() =>
        buildInvoicePaymentClearingLines(
          BANK_11496_70,
          { ...EUR_INVOICE_NO_RATE, carried_sek: 1000 },
          'Inbetalning kundfaktura', 1000, '1930',
        ),
      ).toThrow(InvoiceBookingRateMissingError)
      // NOK sits so close to the krona that the limit alone would let it by.
      expect(() =>
        buildInvoicePaymentClearingLines(
          { ...BANK_11496_70, amount: 960 },
          { ...EUR_INVOICE_NO_RATE, currency: 'NOK', carried_sek: 1000 },
          'Inbetalning kundfaktura', 1000, '1930',
        ),
      ).toThrow(InvoiceBookingRateMissingError)
      // Nor when a part payment at the real rate has left 616 kr for 600 NOK.
      expect(() =>
        buildInvoicePaymentClearingLines(
          { ...BANK_11496_70, amount: 576 },
          { ...EUR_INVOICE_NO_RATE, currency: 'NOK', remaining_amount: 600, paid_amount: 400, carried_sek: 616 },
          'Inbetalning kundfaktura', 600, '1930',
        ),
      ).toThrow(InvoiceBookingRateMissingError)
    })

    it('resolves to the actionable Swedish message (registry wiring)', () => {
      const err = new InvoiceBookingRateMissingError('EUR', null)
      const message = getErrorMessage(err)
      expect(message).toContain('växelkurs')
      // Never the raw English engine text.
      expect(message).not.toContain('exchange rate')
    })

    it('a zero or absurd rate is as unusable as null', () => {
      for (const rate of [0, -9.3, 1e6]) {
        expect(() =>
          buildInvoicePaymentClearingLines(
            BANK_11496_70,
            { ...EUR_INVOICE_NO_RATE, exchange_rate: rate },
            'desc', undefined, '1930',
          ),
        ).toThrow(InvoiceBookingRateMissingError)
      }
    })

    it('WITH a booking rate the same settlement books a real kursvinst on 3960', () => {
      // 1 000 EUR booked at 11,30 (11 300 kr on 1510); the bank credited
      // 11 496,70 kr. Real gain = 196,70 kr, not 10 496,70.
      const result = buildInvoicePaymentClearingLines(
        BANK_11496_70,
        { ...EUR_INVOICE_NO_RATE, exchange_rate: 11.3 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(11496.7)
      expect(result.arSek).toBe(11300)
      expect(result.fxDiffSek).toBe(-196.7)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[2]).toMatchObject({
        account_number: '3960',
        debit_amount: 0,
        credit_amount: 196.7,
        line_description: 'Valutakursvinst',
      })
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('WITH a booking rate above the settlement rate it books a kursförlust on 7960', () => {
      // Same 1 000 EUR settled for 11 496,70 kr, but booked at 11,60
      // (11 600 kr on 1510): the 1 000 EUR fetched 103,30 kr less than booked.
      const result = buildInvoicePaymentClearingLines(
        BANK_11496_70,
        { ...EUR_INVOICE_NO_RATE, exchange_rate: 11.6 },
        'Inbetalning kundfaktura',
        1000, '1930',
      )
      expect(result.bankSek).toBe(11496.7)
      expect(result.arSek).toBe(11600)
      expect(result.fxDiffSek).toBe(103.3)
      expect(result.lines[2]).toMatchObject({
        account_number: '7960',
        debit_amount: 103.3,
        credit_amount: 0,
        line_description: 'Valutakursförlust',
      })
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('a SEK invoice with no exchange_rate is completely unaffected', () => {
      // "Currency is SEK" and "rate is missing" are different conditions: a
      // SEK receivable already carries its SEK value, so no rate is consulted
      // and nothing may throw. exchange_rate is null on every SEK invoice.
      const result = buildInvoicePaymentClearingLines(
        { amount: 11496.7, amount_sek: null, currency: 'SEK', exchange_rate: null },
        {
          currency: 'SEK',
          exchange_rate: null,
          remaining_amount: 11496.7,
          total: 11496.7,
          paid_amount: 0,
        },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.arSek).toBe(11496.7)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })

    it('a SEK invoice paid from a foreign-currency bank account still needs no invoice rate', () => {
      // !invoiceIsForeign branch: the tx side carries its own rate/amount_sek.
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: 11496.7, currency: 'EUR', exchange_rate: 11.4967 },
        {
          currency: 'SEK',
          exchange_rate: null,
          remaining_amount: 11496.7,
          total: 11496.7,
          paid_amount: 0,
        },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(11496.7)
      expect(result.arSek).toBe(11496.7)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })

    it('a same-currency foreign settlement (EUR invoice, EUR tx) also requires the booking rate', () => {
      // Without the booking rate the SEK value the receivable was posted at
      // is unknown, so neither the 1510 credit nor the kursdiff is computable.
      // The old shape (arSek = bankSek, fxDiffSek = 0) credited 1510 at the
      // settlement-date value and stranded the realized kursdiff there.
      expect(() =>
        buildInvoicePaymentClearingLines(
          { amount: 1000, amount_sek: 11496.7, currency: 'EUR', exchange_rate: 11.4967 },
          { ...EUR_INVOICE_NO_RATE },
          'Inbetalning kundfaktura', undefined, '1930',
        ),
      ).toThrow(InvoiceBookingRateMissingError)
    })
  })

  describe('same-currency foreign settlement (EUR invoice, EUR tx) with a booking rate', () => {
    it('clears 1510 at the booking rate and books the realized kursvinst on 3960', () => {
      // 1 000 EUR booked at 11,30 → 1510 was debited 11 300,00 at issuance.
      // The EUR receipt is worth 11 496,70 kr on the bank date.
      //   arSek     = 1 000 × 11,30 = 11 300,00
      //   fxDiffSek = 11 300,00 − 11 496,70 = −196,70 → kursvinst → 3960 Cr
      // Balanced: Dr 11 496,70 = Cr 11 300,00 + 196,70.
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: 11496.7, currency: 'EUR', exchange_rate: 11.4967 },
        { currency: 'EUR', exchange_rate: 11.3, remaining_amount: 1000, total: 1000, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(11496.7)
      expect(result.arSek).toBe(11300)
      expect(result.fxDiffSek).toBe(-196.7)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 11496.7 })
      expect(result.lines[1]).toMatchObject({ account_number: '1510', credit_amount: 11300 })
      expect(result.lines[2]).toMatchObject({
        account_number: '3960',
        debit_amount: 0,
        credit_amount: 196.7,
        line_description: 'Valutakursvinst',
      })
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('books the realized kursförlust on 7960 when the booking rate was higher', () => {
      // Same 1 000 EUR settlement worth 11 496,70 kr, but booked at 11,60:
      //   arSek     = 1 000 × 11,60 = 11 600,00
      //   fxDiffSek = 11 600,00 − 11 496,70 = +103,30 → kursförlust → 7960 Dr
      // Balanced: Dr 11 496,70 + 103,30 = 11 600,00 = Cr 11 600,00.
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: 11496.7, currency: 'EUR', exchange_rate: 11.4967 },
        { currency: 'EUR', exchange_rate: 11.6, remaining_amount: 1000, total: 1000, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(11496.7)
      expect(result.arSek).toBe(11600)
      expect(result.fxDiffSek).toBe(103.3)
      expect(result.lines[2]).toMatchObject({
        account_number: '7960',
        debit_amount: 103.3,
        credit_amount: 0,
        line_description: 'Valutakursförlust',
      })
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('a partial same-currency payment credits 1510 proportionally with an accurate FX line', () => {
      // 400 of 1 000 EUR paid; booked at 11,30. Bank-date value 4 598,68 kr
      // (400 × 11,4967). arSek = 400 × 11,30 = 4 520,00.
      // fxDiffSek = 4 520,00 − 4 598,68 = −78,68 → 3960 Cr 78,68.
      // Balanced: Dr 4 598,68 = Cr 4 520,00 + 78,68. Same partial-payment
      // contract as the preferred cross-currency path: 1510 moves in step
      // with the AR sub-ledger and the realized kursdiff is booked now.
      const result = buildInvoicePaymentClearingLines(
        { amount: 400, amount_sek: 4598.68, currency: 'EUR', exchange_rate: 11.4967 },
        { currency: 'EUR', exchange_rate: 11.3, remaining_amount: 1000, total: 1000, paid_amount: 0 },
        'Delbetalning kundfaktura', undefined, '1930',
      )
      expect(result.bankSek).toBe(4598.68)
      expect(result.arSek).toBe(4520)
      expect(result.fxDiffSek).toBe(-78.68)
      expect(result.lines).toHaveLength(3)
      expect(result.lines[2]).toMatchObject({ account_number: '3960', credit_amount: 78.68 })
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })

    it('no FX line when the settlement-date value equals the booked value', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: 11300, currency: 'EUR', exchange_rate: 11.3 },
        { currency: 'EUR', exchange_rate: 11.3, remaining_amount: 1000, total: 1000, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.arSek).toBe(11300)
      expect(result.fxDiffSek).toBe(0)
      expect(result.lines).toHaveLength(2)
    })
  })

  describe('paymentAccount parameter (settlement-account resolution)', () => {
    it('defaults the bank leg to 1930 when paymentAccount is not passed (backward compat)', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 1250, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1250, total: 1250, paid_amount: 0 },
        'Inbetalning kundfaktura', undefined, '1930',
      )
      expect(result.lines[0]).toMatchObject({ account_number: '1930', debit_amount: 1250 })
    })

    it('books the bank leg to the resolved account when paymentAccount is passed', () => {
      const result = buildInvoicePaymentClearingLines(
        { amount: 1250, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1250, total: 1250, paid_amount: 0 },
        'Inbetalning kundfaktura',
        undefined,
        '1940',
      )
      expect(result.lines[0]).toMatchObject({ account_number: '1940', debit_amount: 1250 })
      // The AR leg (1510) is untouched by the payment-account override.
      expect(result.lines[1]).toMatchObject({ account_number: '1510', credit_amount: 1250 })
    })

    it('a non-1930 paymentAccount does not affect the FX-diff line', () => {
      // Cross-currency full clear: bank received more SEK than booked → 3960 gain.
      const result = buildInvoicePaymentClearingLines(
        { amount: 1100, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'USD', exchange_rate: 10, remaining_amount: 100, total: 100, paid_amount: 0 },
        'desc',
        100,
        '1940',
      )
      expect(result.lines[0]).toMatchObject({ account_number: '1940', debit_amount: 1100 })
      const fxLine = result.lines.find((l) => l.account_number === '3960')
      expect(fxLine).toMatchObject({ credit_amount: 100 })
    })

    it('a non-1930 paymentAccount does not affect the öresavrundning (3740) line', () => {
      // Pure-SEK sub-krona short, same shape as the öresavrundning describe
      // block above, but resolved to a non-primary bank account.
      const result = buildInvoicePaymentClearingLines(
        { amount: 1000, amount_sek: null, currency: 'SEK', exchange_rate: null },
        { currency: 'SEK', exchange_rate: null, remaining_amount: 1000.25, total: 1000.25, paid_amount: 0 },
        'Inbetalning kundfaktura',
        undefined,
        '1940',
      )
      expect(result.lines.find((l) => l.account_number === '1940')?.debit_amount).toBe(1000)
      expect(result.lines.find((l) => l.account_number === '1930')).toBeUndefined()
      expect(result.lines.find((l) => l.account_number === '1510')?.credit_amount).toBe(1000.25)
      expect(result.lines.find((l) => l.account_number === '3740')?.debit_amount).toBe(0.25)
      const debit = result.lines.reduce((s, l) => s + l.debit_amount, 0)
      const credit = result.lines.reduce((s, l) => s + l.credit_amount, 0)
      expect(Math.round((debit - credit) * 100)).toBe(0)
    })
  })
})

describe('buildInvoicePaymentClearingLines: overpaymentAccount (crm#253)', () => {
  const tx = (amount: number) => ({ amount, amount_sek: null, currency: 'SEK', exchange_rate: null })
  const invoice = { currency: 'SEK', exchange_rate: null, remaining_amount: 337.5, total: 337.5, paid_amount: 0 }
  const rows = (r: ReturnType<typeof buildInvoicePaymentClearingLines>) =>
    r.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

  it('3740 under the cap: 1930 the bank, 1510 the remaining, 3740 the kronutjämning', () => {
    const r = buildInvoicePaymentClearingLines(tx(340), invoice, 'Inbetalning', undefined, '1930', '3740')
    expect(rows(r)).toEqual([
      ['1930', 340, 0],
      ['1510', 0, 337.5],
      ['3740', 0, 2.5],
    ])
    expect(r.overpaymentSek).toBe(2.5)
    expect(r.lines[2].line_description).toBe('Kronutjämning')
  })

  it('2420 takes any excess as an advance from the customer', () => {
    const r = buildInvoicePaymentClearingLines(tx(1337.5), invoice, 'Inbetalning', undefined, '1930', '2420')
    expect(rows(r)).toEqual([
      ['1930', 1337.5, 0],
      ['1510', 0, 337.5],
      ['2420', 0, 1000],
    ])
  })

  it('books no excess line for 3740 at the cap, without an account, or under a krona', () => {
    expect(buildInvoicePaymentClearingLines(tx(347.5), invoice, 'x', undefined, '1930', '3740').overpaymentSek).toBe(0)
    expect(buildInvoicePaymentClearingLines(tx(340), invoice, 'x', undefined, '1930').overpaymentSek).toBe(0)
    const ore = buildInvoicePaymentClearingLines(tx(338), invoice, 'x', undefined, '1930', '2420')
    expect(ore.overpaymentSek).toBe(0)
    expect(ore.oreRoundingSek).toBe(-0.5)
  })
})

// crm#1364, faktureringsmetoden: the payment provider paid out the invoice
// net of its fee. 1510 clears in full, 1930 takes the payout, 6570 the fee.
describe('buildInvoicePaymentClearingLines: feeAccount (crm#1364)', () => {
  const tx = (amount: number) => ({ amount, amount_sek: null, currency: 'SEK', exchange_rate: null })
  const invoice = { currency: 'SEK', exchange_rate: null, remaining_amount: 34429.04, total: 34429.04, paid_amount: 0 }
  const rows = (r: ReturnType<typeof buildInvoicePaymentClearingLines>) =>
    r.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

  it('1930 the payout, 1510 the full remaining, 6570 the fee', () => {
    const r = buildInvoicePaymentClearingLines(tx(33773.05), invoice, 'Inbetalning', undefined, '1930', undefined, '6570')
    expect(rows(r)).toEqual([
      ['1930', 33773.05, 0],
      ['1510', 0, 34429.04],
      ['6570', 655.99, 0],
    ])
    expect(r.feeSek).toBe(655.99)
    expect(r.lines[2].line_description).toBe('Avgift betaltjänst')
  })

  it('stays a partial without the account, at the cap, or for a cross-currency row', () => {
    expect(rows(buildInvoicePaymentClearingLines(tx(33773.05), invoice, 'x', undefined, '1930'))).toEqual([
      ['1930', 33773.05, 0],
      ['1510', 0, 33773.05],
    ])
    expect(buildInvoicePaymentClearingLines(tx(30000), invoice, 'x', undefined, '1930', undefined, '6570').feeSek).toBe(0)
    const foreign = buildInvoicePaymentClearingLines(
      { amount: 3000, amount_sek: 33773.05, currency: 'EUR', exchange_rate: 11.26 },
      invoice,
      'x',
      undefined,
      '1930',
      undefined,
      '6570',
    )
    expect(foreign.feeSek).toBe(0)
  })
})

describe('buildInvoicePaymentClearingLines: öresavrundning the issue verifikat already booked (crm#1553)', () => {
  const sek = (amount: number) => ({ amount, amount_sek: null, currency: 'SEK', exchange_rate: null })
  // Total 17 176,25; the issue verifikat put 1510 at 17 176 and Dr 3740 0,25.
  const roundedDown = { currency: 'SEK', exchange_rate: null, remaining_amount: 17176.25, total: 17176.25, paid_amount: 0, carried_sek: 17176 }
  const net = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>, account: string) =>
    Math.round(lines.filter((l) => l.account_number === account).reduce((s, l) => s + l.debit_amount - l.credit_amount, 0) * 100) / 100

  it('the rounded payment clears what 1510 carries and books no second 3740', () => {
    const r = buildInvoicePaymentClearingLines(sek(17176), roundedDown, 'Inbetalning', undefined, '1930')
    expect(r.arSek).toBe(17176)
    expect(r.oreRoundingSek).toBe(0)
    expect(r.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 17176, 0],
      ['1510', 0, 17176],
    ])
  })

  it('the exact total: 3740 gives back the öre the issue verifikat took', () => {
    const r = buildInvoicePaymentClearingLines(sek(17176.25), roundedDown, 'Inbetalning', undefined, '1930')
    expect(r.arSek).toBe(17176)
    expect(net(r.lines, '3740')).toBe(-0.25)
  })

  it('rounded up at issue (3 063,75 on 3 064): the rounded payment books no 3740', () => {
    const roundedUp = { currency: 'SEK', exchange_rate: null, remaining_amount: 3063.75, total: 3063.75, paid_amount: 0, carried_sek: 3064 }
    const r = buildInvoicePaymentClearingLines(sek(3064), roundedUp, 'Inbetalning', undefined, '1930')
    expect(r.arSek).toBe(3064)
    expect(r.lines).toHaveLength(2)
  })

  it('a part payment clears its own kronor; the gap waits for the settlement', () => {
    const part = buildInvoicePaymentClearingLines(sek(5000), roundedDown, 'Inbetalning', undefined, '1930')
    expect(part.arSek).toBe(5000)
    expect(part.lines).toHaveLength(2)
    const rest = buildInvoicePaymentClearingLines(
      sek(12176),
      { ...roundedDown, remaining_amount: 12176.25, paid_amount: 5000, carried_sek: 12176 },
      'Inbetalning', undefined, '1930',
    )
    expect(rest.arSek).toBe(12176)
    expect(rest.lines).toHaveLength(2)
  })

  it('an overpayment to 2420: 1510 clears what it carries and 3740 returns the issue öre', () => {
    const r = buildInvoicePaymentClearingLines(sek(17200), roundedDown, 'Inbetalning', undefined, '1930', '2420')
    expect(r.arSek).toBe(17176)
    expect(r.overpaymentSek).toBe(23.75)
    expect(net(r.lines, '3740')).toBe(-0.25)
    expect(net(r.lines, '1930') + net(r.lines, '1510') + net(r.lines, '2420') + net(r.lines, '3740')).toBe(0)
  })

  it('without a ledger figure, or a gap of a krona or more, nothing changes', () => {
    const plain = buildInvoicePaymentClearingLines(sek(17176), { ...roundedDown, carried_sek: null }, 'Inbetalning', undefined, '1930')
    expect(plain.arSek).toBe(17176.25)
    expect(net(plain.lines, '3740')).toBe(0.25)
    const far = buildInvoicePaymentClearingLines(sek(17176), { ...roundedDown, carried_sek: 17000 }, 'Inbetalning', undefined, '1930')
    expect(far.arSek).toBe(17176.25)
  })
})

describe('foreign figures on the 1510 leg (crm#1590)', () => {
  it('EUR invoice settled by a EUR row: 1510 carries the EUR it clears; the bank line is left to the engine', () => {
    const result = buildInvoicePaymentClearingLines(
      { amount: 2200, amount_sek: 24470.6, currency: 'EUR', exchange_rate: 11.123 },
      { currency: 'EUR', exchange_rate: 11.1765, remaining_amount: 2200, total: 2200, paid_amount: 0 },
      'Inbetalning kundfaktura 1001', undefined, '1940',
    )
    expect(result.lines).toEqual([
      { account_number: '1940', debit_amount: 24470.6, credit_amount: 0, line_description: 'Inbetalning kundfaktura 1001' },
      {
        account_number: '1510', debit_amount: 0, credit_amount: 24588.3, line_description: 'Inbetalning kundfaktura 1001',
        currency: 'EUR', amount_in_currency: 2200, exchange_rate: 11.1765,
      },
      expect.objectContaining({ account_number: '7960', debit_amount: 117.7, credit_amount: 0 }),
    ])
    expect(result.lines[2]).not.toHaveProperty('currency')
  })

  it('cross-currency with paidInInvoiceCurrency: 1510 carries those units', () => {
    const result = buildInvoicePaymentClearingLines(
      { amount: 5000, amount_sek: null, currency: 'SEK', exchange_rate: null },
      { currency: 'USD', exchange_rate: 10, remaining_amount: 1000, total: 1000, paid_amount: 0 },
      'x', 480, '1930',
    )
    expect(result.lines[1]).toMatchObject({ account_number: '1510', currency: 'USD', amount_in_currency: 480 })
    expect(result.lines[0]).not.toHaveProperty('currency')
  })

  it('fallback full clear carries the remaining; a deferred partial carries nothing', () => {
    const full = buildInvoicePaymentClearingLines(
      { amount: 11000, amount_sek: null, currency: 'SEK', exchange_rate: null },
      { currency: 'USD', exchange_rate: 10, remaining_amount: 1000, total: 1000, paid_amount: 0 },
      'x', undefined, '1930',
    )
    expect(full.lines[1]).toMatchObject({ currency: 'USD', amount_in_currency: 1000 })
    const deferred = buildInvoicePaymentClearingLines(
      { amount: 4000, amount_sek: null, currency: 'SEK', exchange_rate: null },
      { currency: 'USD', exchange_rate: 10, remaining_amount: 1000, total: 1000, paid_amount: 0 },
      'x', undefined, '1930',
    )
    expect(deferred.lines[1]).not.toHaveProperty('currency')
    expect(deferred.lines[1]).not.toHaveProperty('amount_in_currency')
  })

  it('SEK invoices carry no currency keys, from a SEK or a EUR account', () => {
    const sek = buildInvoicePaymentClearingLines(
      { amount: 1250, amount_sek: null, currency: 'SEK', exchange_rate: null },
      { currency: 'SEK', exchange_rate: null, remaining_amount: 1250, total: 1250, paid_amount: 0 },
      'x', undefined, '1930',
    )
    expect(sek.lines).toEqual([
      { account_number: '1930', debit_amount: 1250, credit_amount: 0, line_description: 'x' },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250, line_description: 'x' },
    ])
    const fromEur = buildInvoicePaymentClearingLines(
      { amount: 100, amount_sek: 1150, currency: 'EUR', exchange_rate: 11.5 },
      { currency: 'SEK', exchange_rate: null, remaining_amount: 1150, total: 1150, paid_amount: 0 },
      'x', undefined, '1940',
    )
    expect(fromEur.lines[1]).not.toHaveProperty('currency')
  })
})
