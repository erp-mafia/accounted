import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  MATCH_INVOICE_BOOKING_RATE_MISSING,
  isInvoiceBookingRateMissing,
  previewedFxGainSek,
} from '../invoice-match-fx'

/**
 * The approval gate of the invoice-match dialog.
 *
 * The bug: the Valutaomräkning section computed its own kursvinst/kursförlust
 * from `potential_invoice.exchange_rate ?? 0` behind a `> 0` guard. An invoice
 * with no booked rate therefore previewed "no FX result", while the verifikat
 * built from the same screen posted a real gain (a 1 000 EUR invoice settled
 * by an 11 496,70 kr deposit produced a 10 496,70 kr kursvinst, because the
 * line builder fell back to rate 1). The user approved one number and got
 * another.
 *
 * buildInvoicePaymentClearingLines now throws
 * MATCH_INVOICE_BOOKING_RATE_MISSING instead of inventing the rate, and the
 * match-invoice preview GET and commit POST both surface that refusal, so the
 * dialog has to represent a refusal rather than a zero.
 *
 * The decision lives in ../invoice-match-fx.ts precisely so it can be tested:
 * this repo runs Vitest in the `node` environment and never renders
 * components, so a rule embedded in JSX is unverifiable by construction. These
 * tests therefore pin the helper's behaviour. Two file-level assertions remain
 * at the bottom for the two things a pure function cannot cover: that the
 * dialog no longer carries the defaulting expression that caused the bug, and
 * that the strings it renders exist in both locales.
 */

describe('isInvoiceBookingRateMissing', () => {
  it('believes the refusal of the preview', () => {
    expect(isInvoiceBookingRateMissing(MATCH_INVOICE_BOOKING_RATE_MISSING)).toBe(true)
  })

  it('does not block a previewed settlement, a preview in flight or another refusal', () => {
    // A booked invoice without a rate is previewed at the kronor its verifikat
    // holds on 1510: no refusal, so nothing to warn about.
    expect(isInvoiceBookingRateMissing(null)).toBe(false)
    expect(isInvoiceBookingRateMissing('MATCH_INVOICE_TX_FX_RATE_MISSING')).toBe(false)
  })
})

describe('previewedFxGainSek', () => {
  const bank = { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 }
  const ar = { account_number: '1510', debit_amount: 0, credit_amount: 11000 }

  it('reads a kursvinst off the previewed 3960 credit', () => {
    expect(
      previewedFxGainSek([
        bank,
        ar,
        { account_number: '3960', debit_amount: 0, credit_amount: 496.7 },
      ]),
    ).toBe(496.7)
  })

  it('reads a kursförlust off the previewed 7960 debit as a negative', () => {
    expect(
      previewedFxGainSek([
        bank,
        ar,
        { account_number: '7960', debit_amount: 496.7, credit_amount: 0 },
      ]),
    ).toBe(-496.7)
  })

  it('reports no FX result when the previewed entry has no 3960/7960 line', () => {
    expect(previewedFxGainSek([bank, ar])).toBe(0)
  })

  it('reports no FX result for an empty preview', () => {
    expect(previewedFxGainSek([])).toBe(0)
  })

  it('ignores öresavrundning (3740), which is not an FX result', () => {
    expect(
      previewedFxGainSek([
        bank,
        ar,
        { account_number: '3740', debit_amount: 0.3, credit_amount: 0 },
      ]),
    ).toBe(0)
  })

  it('surfaces the full gain the verifikat posts, however large', () => {
    // The reported case, had the server built lines for it: a 1 000 EUR
    // receivable valued at rate 1 against an 11 496,70 kr deposit books a
    // 10 496,70 kr kursvinst. The old screen recomputed its own figure and
    // showed 0. Reading the number off the previewed lines means the figure
    // approved is the figure booked, by construction.
    expect(
      previewedFxGainSek([
        { account_number: '1930', debit_amount: 11496.7, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 1000 },
        { account_number: '3960', debit_amount: 0, credit_amount: 10496.7 },
      ]),
    ).toBe(10496.7)
  })
})

describe('the dialog the helpers serve', () => {
  const SRC = fs.readFileSync(path.resolve(__dirname, '../InvoiceMatchDialog.tsx'), 'utf8')
  const readMessages = (locale: 'sv' | 'en') =>
    (
      JSON.parse(
        fs.readFileSync(path.resolve(__dirname, `../../../messages/${locale}.json`), 'utf8'),
      ) as Record<string, Record<string, string>>
    ).tx_invoice_match

  it('never defaults a missing exchange rate to a number', () => {
    // The literal shape of the bug. A pure function cannot see this, and a
    // reviewer reintroducing it would otherwise get a green suite: every
    // helper test above would still pass while the dialog quietly recomputed
    // its own zero.
    expect(SRC).not.toMatch(/exchange_rate\s*(\?\?|\|\|)\s*-?\d/)
  })

  it('ships the missing-rate strings in both locales, with the currency placeholder', () => {
    // No repo-wide sv/en parity check exists, and a key present in only one
    // file renders its own name at the user.
    for (const locale of ['sv', 'en'] as const) {
      const messages = readMessages(locale)
      expect(messages.fx_invoice_rate_missing_title).toBeTruthy()
      expect(messages.fx_invoice_rate_missing_description).toBeTruthy()
      // next-intl throws on an unsupplied placeholder, so the parameter name
      // has to match what the dialog passes.
      expect(messages.fx_invoice_rate_missing_description).toContain('{invoiceCurrency}')
    }
  })
})
