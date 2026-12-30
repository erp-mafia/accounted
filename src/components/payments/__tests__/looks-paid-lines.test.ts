/**
 * What looks paid already, as the person reads it before they sign or make a
 * payment file (../LooksPaidLines.tsx), under both catalogues.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { looksSwedish } from '@/scripts/checks/swedish-ui-literal.mjs'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { formatCurrency } from '@/lib/utils'
import { LooksPaidLines, stagedLooksPaid, type PaymentToMake } from '../LooksPaidLines'

const money = (amount: number, currency = 'SEK') => formatCurrency(amount, currency).replace(/\s+/g, ' ')
const said = (locale: 'sv' | 'en', ...payments: PaymentToMake[]) => visibleText(renderInLocale(createElement(LooksPaidLines, { payments }), locale))

const row = (date: string, text = 'INTERNET BET 1') => ({ code: 'unmatched_bank_row' as const, date, text })
const invoice = (payee_name: string, amount: number, looks_paid = [row('2026-12-23')], currency?: string): PaymentToMake => ({ id: payee_name, payee_name, amount, currency, looks_paid })
const salary = (payee_name: string, amount: number): PaymentToMake => ({
  id: payee_name, payee_name, amount, looks_paid: [{ code: 'bank_row', date: '2026-12-22' }, { code: 'run_paid' }],
})
const tax = (id: string, amount: number): PaymentToMake => ({ id, payee_name: 'Skatteverket', amount, looks_paid: [{ code: 'same_ocr_bank_row', date: '2026-12-14' }] })
const waiting: PaymentToMake = { id: 'waiting', payee_name: 'Fabrikam Inc', amount: 900 }

describe('LooksPaidLines', () => {
  it('says nothing of payments nothing speaks for', () => {
    expect(said('sv')).toEqual([])
    expect(said('sv', waiting, { ...waiting, looks_paid: [] })).toEqual([])
  })

  it('names a supplier invoice with the row it looks paid by: the amount, the day, the text, and that it is not matched', () => {
    expect(said('sv', invoice('Northwind Traders', 575), waiting)).toEqual([
      `Fakturan från Northwind Traders verkar redan vara betald: ${money(575)} drogs 2026-12-23 med texten ”INTERNET BET 1”, och bankraden är inte kopplad till någon faktura. Kontrollera i banken innan du betalar.`,
    ])
    expect(said('en', invoice('Northwind Traders', 575, [row('2026-12-23')], 'EUR'))).toEqual([
      `The invoice from Northwind Traders looks paid already: ${money(575, 'EUR')} was debited on 2026-12-23 with the text "INTERNET BET 1", and the bank row is not matched to any invoice. Check in the bank before you pay.`,
    ])
  })

  it('names every row that may be the payment, also one the bank gave no text', () => {
    const rows = [row('2026-12-18', ''), row('2026-12-20', 'BG 1'), row('2026-12-23')]
    expect(said('sv', invoice('Northwind Traders', 575, rows))[0]).toContain(
      `${money(575)} drogs 2026-12-18, 2026-12-20 med texten ”BG 1” och 2026-12-23 med texten ”INTERNET BET 1”, och bankraderna är inte kopplade till någon faktura.`,
    )
    expect(said('en', invoice('Northwind Traders', 575, rows.slice(0, 2)))[0]).toContain(
      `${money(575)} was debited on 2026-12-18 and 2026-12-20 with the text "BG 1", and the bank rows are not matched to any invoice.`,
    )
  })

  // One bank row may be named for two of them, and has paid one: what is said of them together holds then too.
  it('counts several, with a row for each', () => {
    expect(said('sv', invoice('Northwind Traders', 575), invoice('Contoso Ltd', 90, [row('2026-12-18', ''), row('2026-12-23', '')]))).toEqual([
      '2 fakturor kan redan vara betalda: det finns bankrader på samma belopp som inte är kopplade till någon faktura. Kontrollera i banken innan du betalar.',
      `Northwind Traders, ${money(575)}: 2026-12-23 med texten ”INTERNET BET 1”`,
      `Contoso Ltd, ${money(90)}: 2026-12-18 och 2026-12-23`,
    ])
  })

  it('keeps the salaries of the same signing in their own words', () => {
    const text = said('sv', salary('Alex Example', 28000), invoice('Northwind Traders', 575))
    expect(text).toHaveLength(2)
    expect(text[0]).toBe(
      `Lönen till Alex Example på ${money(28000)} verkar redan vara betald: samma belopp lämnade kontot 2026-12-22 och lönekörningen är markerad som betald eller bokförd. Kontrollera i banken innan den signeras.`,
    )
    expect(text[1]).toContain('Fakturan från Northwind Traders')
    expect(said('sv', salary('Alex Example', 28000), salary('Kim Example', 27000))[0]).toBe('2 löner verkar redan vara betalda. Kontrollera i banken innan de signeras.')
  })

  it('names a tax payment with the day the same amount left with the same OCR number, and counts several', () => {
    expect(said('sv', tax('t1', 12345))).toEqual([
      `Skattebetalningen på ${money(12345)} verkar redan vara gjord: samma belopp med samma OCR-nummer drogs 2026-12-14. Kontrollera i banken innan den signeras.`,
    ])
    expect(said('en', tax('t1', 12345))).toEqual([
      `The tax payment of ${money(12345)} looks made already: the same amount with the same OCR number was debited on 2026-12-14. Check in the bank before it is signed.`,
    ])
    expect(said('sv', tax('t1', 12345), tax('t2', 500), salary('Alex Example', 28000)).slice(1)).toEqual([
      '2 skattebetalningar kan redan vara gjorda. Kontrollera i banken innan de signeras.',
      `Skatteverket, ${money(12345)}: samma belopp med samma OCR-nummer drogs 2026-12-14`,
      `Skatteverket, ${money(500)}: samma belopp med samma OCR-nummer drogs 2026-12-14`,
    ])
  })

  it('reads nothing Swedish under the English catalogue', () => {
    const text = said('en', salary('Alex Example', 28000), invoice('Northwind Traders', 575), invoice('Contoso Ltd', 90), tax('t1', 12345))
    expect(text).toHaveLength(5)
    expect(text.filter((line) => looksSwedish(line))).toEqual([])
  })
})

describe('stagedLooksPaid', () => {
  const sign = { ...row('2026-12-23'), transaction_id: 'tx-1' }
  const line = { supplier_invoice_id: 'inv-1', supplier_name: 'Northwind Traders', amount: 575, currency: 'SEK', looks_paid: [sign, { ...sign, date: '2026-12-18' }] }

  it('reads the lines of a staged bank payment and the items of a staged payment file, with every row', () => {
    const named = { id: 'inv-1', payee_name: 'Northwind Traders', amount: 575, looks_paid: [row('2026-12-23'), row('2026-12-18')] }
    expect(stagedLooksPaid([line, { ...line, supplier_invoice_id: 'inv-2', looks_paid: [] }])).toEqual([{ ...named, currency: 'SEK' }])
    expect(stagedLooksPaid([{ supplier_invoice_id: 'inv-1', payee_name: 'Northwind Traders', amount: 575, looks_paid: line.looks_paid }])).toEqual([named])
  })

  it('is empty for a proposal staged before the check, of something else, or not stated whole', () => {
    for (const lines of [undefined, null, 'x', [], [null], [{ ...line, looks_paid: undefined }], [{ ...line, amount: '575' }], [{ ...line, looks_paid: [{ ...sign, text: undefined }] }], [{ ...line, looks_paid: [{ code: 'bank_row', date: '2026-12-23' }] }]]) {
      expect(stagedLooksPaid(lines)).toEqual([])
    }
  })
})
