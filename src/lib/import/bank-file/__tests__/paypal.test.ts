/**
 * PayPal's activity download in the two languages a Swedish company meets:
 * the English export (US dates month first, decimal point, thousands comma)
 * and the Swedish one (Datum, Valuta, Brutto, Avgift, Netto, decimal comma).
 * The columns are the ones PayPal lists for its Activity Download report.
 * Synthetic rows only: no real names, ids or amounts.
 */
import { describe, it, expect } from 'vitest'
import { detectFileFormat, generateExternalId, parseBankFile, unreadRows } from '../parser'
import { summarizeByCurrency } from '../currency-summary'
import type { ParsedBankTransaction } from '../types'
import { roundOre, sumOre } from '@/lib/money'
import { dayEndBalance } from '@/lib/reconciliation/bank-balance-check'

const EN_HEADER = [
  'Date', 'Time', 'TimeZone', 'Name', 'Type', 'Status', 'Currency', 'Gross', 'Fee', 'Net',
  'From Email Address', 'To Email Address', 'Transaction ID', 'Item Title', 'Reference Txn ID',
  'Invoice Number', 'Receipt ID', 'Balance', 'Balance Impact',
]

type EnRow = {
  date: string
  name?: string
  type: string
  status?: string
  currency: string
  gross: string
  fee?: string
  net: string
  id: string
  ref?: string
  invoice?: string
  balance?: string
  impact?: string
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function enRow(row: EnRow): string {
  const cells: Record<string, string> = {
    Date: row.date,
    Time: '09:14:02',
    TimeZone: 'PDT',
    Name: row.name ?? '',
    Type: row.type,
    Status: row.status ?? 'Completed',
    Currency: row.currency,
    Gross: row.gross,
    Fee: row.fee ?? '0.00',
    Net: row.net,
    'From Email Address': 'kund@example.com',
    'To Email Address': 'saljare@example.com',
    'Transaction ID': row.id,
    'Item Title': '',
    'Reference Txn ID': row.ref ?? '',
    'Invoice Number': row.invoice ?? '',
    'Receipt ID': '',
    Balance: row.balance ?? '',
    'Balance Impact': row.impact ?? (row.net.startsWith('-') ? 'Debit' : 'Credit'),
  }
  return EN_HEADER.map((name) => csvCell(cells[name] ?? '')).join(',')
}

const EN_ROWS: EnRow[] = [
  {
    date: '10/03/2026', name: 'Testkund Inc', type: 'Express Checkout Payment', status: 'Partially Refunded',
    currency: 'USD', gross: '1,250.00', fee: '-43.88', net: '1,206.12', id: 'TEST0000000000001', invoice: 'F-1001', balance: '1,206.12',
  },
  // A currency conversion: minus in one currency, plus in the other.
  { date: '10/05/2026', type: 'General Currency Conversion', currency: 'SEK', gross: '-500.00', net: '-500.00', id: 'TEST0000000000002', balance: '1,000.00' },
  { date: '10/05/2026', type: 'General Currency Conversion', currency: 'USD', gross: '47.10', net: '47.10', id: 'TEST0000000000003', balance: '1,253.22' },
  { date: '10/14/2026', name: 'Molntjanst Ltd', type: 'PreApproved Payment Bill User Payment', currency: 'EUR', gross: '-29.00', net: '-29.00', id: 'TEST0000000000004', balance: '71.00' },
  // Not moved yet: a pending payment and an authorization.
  { date: '10/20/2026', name: 'Testkund Inc', type: 'Express Checkout Payment', status: 'Pending', currency: 'USD', gross: '300.00', fee: '-10.77', net: '289.23', id: 'TEST0000000000005', impact: 'Memo' },
  { date: '10/21/2026', type: 'General Authorization', status: 'Pending', currency: 'USD', gross: '-15.00', net: '-15.00', id: 'TEST0000000000006', impact: 'Memo' },
  { date: '10/25/2026', name: 'Testkund Inc', type: 'Payment Refund', currency: 'USD', gross: '-100.00', fee: '3.51', net: '-96.49', id: 'TEST0000000000007', ref: 'TEST0000000000001', balance: '1,156.73' },
]

const EN_CSV = [EN_HEADER.map(csvCell).join(','), ...EN_ROWS.map(enRow)].join('\r\n')

const SV_HEADER = [
  'Datum', 'Tid', 'Tidszon', 'Namn', 'Typ', 'Status', 'Valuta', 'Brutto', 'Avgift', 'Netto',
  'Från e-postadress', 'Till e-postadress', 'Transaktions-ID', 'Fakturanummer', 'Saldo',
]

const SV_CSV = [
  SV_HEADER.map((cell) => `"${cell}"`).join(','),
  '"15/10/2026","10:02:11","CEST","Testkund AB","Betalning via Express Checkout","Slutförd","SEK","1 250,00","-43,88","1 206,12","kund@example.com","saljare@example.com","TESTSV00000000001","F-2001","1 206,12"',
  '"16/10/2026","11:30:00","CEST","","Allmän valutaomräkning","Slutförd","SEK","-500,00","0,00","-500,00","","","TESTSV00000000002","","706,12"',
  '"16/10/2026","11:30:00","CEST","","Allmän valutaomräkning","Slutförd","EUR","43,10","0,00","43,10","","","TESTSV00000000003","","43,10"',
  '"20/10/2026","08:00:00","CEST","Testkund AB","Betalning via Express Checkout","Väntande","SEK","200,00","-6,98","193,02","kund@example.com","saljare@example.com","TESTSV00000000004","","706,12"',
].join('\n')

describe('PayPal: the English activity download', () => {
  it('is recognized without a column mapping', () => {
    expect(detectFileFormat(EN_CSV, 'Download.CSV')?.id).toBe('paypal')
  })

  it('reads Net as the row amount, with the gross and the fee in the description', () => {
    const result = parseBankFile(EN_CSV, 'Download.CSV')
    const payment = result.transactions[0]

    expect(result.format).toBe('paypal')
    expect(payment).toMatchObject({
      date: '2026-10-03',
      amount: 1206.12,
      currency: 'USD',
      balance: 1206.12,
      counterparty: 'Testkund Inc',
      reference: 'F-1001',
      provider_transaction_id: 'TEST0000000000001',
    })
    expect(payment.description).toBe('Express Checkout Payment - Testkund Inc - brutto 1 250,00 USD, PayPal-avgift 43,88 USD')
  })

  it('reads US dates month first', () => {
    const result = parseBankFile(EN_CSV, 'Download.CSV')
    expect(result.transactions.map((t) => t.date)).toEqual([
      '2026-10-03', '2026-10-05', '2026-10-05', '2026-10-14', '2026-10-25',
    ])
    expect(result.issues.filter((issue) => issue.severity === 'warning')).toEqual([])
  })

  it('keeps both legs of a currency conversion, each in its own currency', () => {
    const conversion = parseBankFile(EN_CSV, 'Download.CSV').transactions
      .filter((t) => t.description === 'General Currency Conversion')
      .map((t) => [t.currency, t.amount])
    expect(conversion).toEqual([['SEK', -500], ['USD', 47.1]])
  })

  it('leaves out what has not moved the balance as info, never as an unread row', () => {
    const result = parseBankFile(EN_CSV, 'Download.CSV')

    expect(result.transactions.map((t) => t.provider_transaction_id)).not.toContain('TEST0000000000005')
    expect(result.transactions.map((t) => t.provider_transaction_id)).not.toContain('TEST0000000000006')
    expect(result.stats.skipped_rows).toBe(2)
    expect(unreadRows(result)).toEqual([])
  })

  it('keeps a payment that was later refunded, and the refund itself', () => {
    const ids = parseBankFile(EN_CSV, 'Download.CSV').transactions.map((t) => [t.provider_transaction_id, t.amount])
    expect(ids).toContainEqual(['TEST0000000000001', 1206.12])
    expect(ids).toContainEqual(['TEST0000000000007', -96.49])
  })

  it('holds every currency of the account, each row in its own', () => {
    const totals = summarizeByCurrency(parseBankFile(EN_CSV, 'Download.CSV').transactions)
    expect(totals).toEqual([
      { currency: 'EUR', total_income: 0, total_expenses: -29 },
      { currency: 'SEK', total_income: 0, total_expenses: -500 },
      { currency: 'USD', total_income: 1253.22, total_expenses: -96.49 },
    ])
  })

  it('names each row by its transaction id and currency, so an overlapping download dedups exactly', () => {
    const first = parseBankFile(EN_CSV, 'Download.CSV').transactions
    // The next month's download starts with the same refund, at another row.
    const overlapping = parseBankFile(
      [EN_HEADER.join(','), enRow(EN_ROWS[6]), enRow(EN_ROWS[1])].join('\n'),
      'Download (1).CSV',
    ).transactions

    const refund = first.find((t) => t.provider_transaction_id === 'TEST0000000000007')!
    expect(generateExternalId(refund, 'paypal', 4)).toBe('paypal_TEST0000000000007:USD')
    expect(generateExternalId(overlapping[0], 'paypal', 0)).toBe(generateExternalId(refund, 'paypal', 4))
  })

  it('says when the dates read both ways, and reads them month first, as PayPal writes them', () => {
    const early = [EN_HEADER.join(','), enRow({ ...EN_ROWS[3], date: '03/04/2026' })].join('\n')
    const result = parseBankFile(early, 'Download.CSV')

    expect(result.transactions[0].date).toBe('2026-03-04')
    expect(result.issues).toContainEqual(expect.objectContaining({ row: 0, severity: 'warning' }))
  })

  it('names a row with no currency as unread', () => {
    const missing = [EN_HEADER.join(','), enRow({ ...EN_ROWS[3], currency: '' })].join('\n')
    const result = parseBankFile(missing, 'Download.CSV')

    expect(result.transactions).toEqual([])
    expect(unreadRows(result)).toEqual([expect.objectContaining({ row: 2 })])
  })

  it('refuses a download cut inside a quoted field', () => {
    const row = enRow(EN_ROWS[0])
    const cut = `${EN_HEADER.join(',')}\n${row.slice(0, row.indexOf('"1,250') + 3)}`
    const result = parseBankFile(cut, 'Download.CSV', 'paypal')

    expect(result.transactions).toEqual([])
    expect(result.issues[0].severity).toBe('error')
  })
})

describe('PayPal: the Swedish activity download', () => {
  it('is recognized by its Swedish header', () => {
    expect(detectFileFormat(SV_CSV, 'Ladda ner.csv')?.id).toBe('paypal')
  })

  it('reads the decimal comma, and day-first dates when the dates show it', () => {
    const result = parseBankFile(SV_CSV, 'Ladda ner.csv')

    expect(result.transactions.map((t) => [t.date, t.currency, t.amount, t.balance])).toEqual([
      ['2026-10-15', 'SEK', 1206.12, 1206.12],
      ['2026-10-16', 'SEK', -500, 706.12],
      ['2026-10-16', 'EUR', 43.1, 43.1],
    ])
    expect(result.transactions[0].description).toBe(
      'Betalning via Express Checkout - Testkund AB - brutto 1 250,00 SEK, PayPal-avgift 43,88 SEK',
    )
  })

  it('reads dates that read both ways month first: a Swedish export writes them as the English one does', () => {
    // A Swedish-header download as PayPal writes it: English type names, US
    // dates. Every row falls on 6 December, which day first reads as 12 June.
    const withdrawal = [
      SV_HEADER.map((cell) => `"${cell}"`).join(','),
      '"12/06/2026","10:00:00","CET","Testkund Inc","Mass Pay Payment","Slutförd","USD","100,00","0,00","100,00","","","TESTSVUS000000001","","100,00"',
      '"12/06/2026","10:05:00","CET","","General Currency Conversion","Slutförd","USD","-100,00","0,00","-100,00","","","TESTSVUS000000002","","0,00"',
      '"12/06/2026","10:05:00","CET","","General Currency Conversion","Slutförd","SEK","950,00","0,00","950,00","","","TESTSVUS000000003","","950,00"',
      '"12/06/2026","10:06:00","CET","","General Card Withdrawal","Slutförd","SEK","-940,00","-10,00","-950,00","","","TESTSVUS000000004","","0,00"',
    ].join('\n')
    const result = parseBankFile(withdrawal, 'Ladda ner.csv')

    expect(result.format).toBe('paypal')
    expect(result.transactions.map((t) => t.date)).toEqual(['2026-12-06', '2026-12-06', '2026-12-06', '2026-12-06'])
    expect(result.issues).toContainEqual(expect.objectContaining({ row: 0, severity: 'warning' }))
  })

  it('leaves out a payment that is still Väntande', () => {
    const result = parseBankFile(SV_CSV, 'Ladda ner.csv')

    expect(result.transactions.map((t) => t.provider_transaction_id)).not.toContain('TESTSV00000000004')
    expect(result.issues).toContainEqual(expect.objectContaining({ row: 5, severity: 'info' }))
    expect(unreadRows(result)).toEqual([])
  })

  it('names the columns it needs when the file is not a PayPal download', () => {
    const result = parseBankFile('Datum;Belopp\n2026-10-01;100,00', 'fil.csv', 'paypal')
    expect(result.transactions).toEqual([])
    expect(result.unrecognized_columns?.expected.amount).toEqual(['Net', 'Netto'])
  })
})

/**
 * A purchase PayPal first holds and then charges: the hold for the open
 * authorization (Pending, yet Balance Impact Debit: it takes the amount off
 * the balance), the payment itself, and the Reversal of General Account Hold
 * that gives the held amount back, whose Reference Txn ID names the hold.
 * Balance is PayPal's running balance: the previous balance plus Net, as
 * PayPal documents the column. The authorization itself is a Memo.
 */
const HOLD_ROWS: EnRow[] = [
  { date: '11/02/2026', name: 'Testkund AB', type: 'General Payment', currency: 'SEK', gross: '500.00', net: '500.00', id: 'TESTHOLD000000001', balance: '500.00', impact: 'Credit' },
  { date: '11/05/2026', name: 'Testleverantor AB', type: 'General Authorization', status: 'Pending', currency: 'SEK', gross: '-62.50', net: '-62.50', id: 'TESTAUTH000000001', impact: 'Memo' },
  { date: '11/05/2026', name: 'Testleverantor AB', type: 'Account Hold for Open Authorization', status: 'Pending', currency: 'SEK', gross: '-62.50', net: '-62.50', id: 'TESTHOLD000000002', ref: 'TESTAUTH000000001', balance: '437.50', impact: 'Debit' },
  { date: '11/05/2026', name: 'Testleverantor AB', type: 'Express Checkout Payment', currency: 'SEK', gross: '-62.50', net: '-62.50', id: 'TESTHOLD000000003', ref: 'TESTAUTH000000001', balance: '375.00', impact: 'Debit' },
  { date: '11/05/2026', type: 'Reversal of General Account Hold', currency: 'SEK', gross: '62.50', net: '62.50', id: 'TESTHOLD000000004', ref: 'TESTHOLD000000002', balance: '437.50', impact: 'Credit' },
  { date: '11/09/2026', name: 'Testleverantor AB', type: 'Express Checkout Payment', currency: 'SEK', gross: '-100.00', net: '-100.00', id: 'TESTHOLD000000005', balance: '337.50', impact: 'Debit' },
]

const HOLD_EN_CSV = [EN_HEADER.map(csvCell).join(','), ...HOLD_ROWS.map(enRow)].join('\r\n')

/** PayPal's own closing balance: the Balance after the file's last row. */
const PAYPAL_CLOSING_BALANCE = 337.5

/** Every read row's Balance is the read row before it plus its own Net: PayPal's rule for the column. */
function balanceGaps(transactions: ParsedBankTransaction[]): string[] {
  return transactions.slice(1).flatMap((row, i) => {
    const expected = roundOre((transactions[i].balance ?? 0) + row.amount)
    return row.balance === expected ? [] : [`${row.provider_transaction_id}: ${row.balance} after ${transactions[i].balance}${row.amount >= 0 ? '+' : ''}${row.amount}`]
  })
}

describe('PayPal: an account hold for an open authorization and its reversal', () => {
  it('imports rows that sum to the balance PayPal closes on', () => {
    const result = parseBankFile(HOLD_EN_CSV, 'Download.CSV')

    // The account was empty before the first row.
    expect(sumOre(result.transactions.map((t) => t.amount))).toBe(PAYPAL_CLOSING_BALANCE)
  })

  it('reads the hold and its reversal alike, and still leaves the authorization out', () => {
    const result = parseBankFile(HOLD_EN_CSV, 'Download.CSV')
    const amounts = Object.fromEntries(result.transactions.map((t) => [t.provider_transaction_id, t.amount]))

    expect(amounts).toEqual({
      TESTHOLD000000001: 500,
      TESTHOLD000000002: -62.5,
      TESTHOLD000000003: -62.5,
      TESTHOLD000000004: 62.5,
      TESTHOLD000000005: -100,
    })
    expect(result.issues).toContainEqual(expect.objectContaining({ row: 3, severity: 'info' }))
    expect(unreadRows(result)).toEqual([])
  })

  it('keeps every row on PayPal\'s running balance, so the day ends where PayPal says', () => {
    const transactions = parseBankFile(HOLD_EN_CSV, 'Download.CSV').transactions

    expect(balanceGaps(transactions)).toEqual([])
    const holdDay = transactions.filter((t) => t.date === '2026-11-05').map((t) => ({ amount: t.amount, balance_after: t.balance }))
    expect(dayEndBalance(holdDay)).toBe(437.5)
  })

  it('reads a hold and its reversal in two downloads once each', () => {
    const header = EN_HEADER.map(csvCell).join(',')
    const november = parseBankFile([header, ...HOLD_ROWS.slice(0, 3).map(enRow)].join('\n'), 'Download.CSV').transactions
    const december = parseBankFile([header, ...HOLD_ROWS.slice(3).map(enRow)].join('\n'), 'Download (1).CSV').transactions
    const ids = [...november, ...december].map((t, i) => generateExternalId(t, 'paypal', i))

    expect(new Set(ids).size).toBe(ids.length)
    expect(sumOre([...november, ...december].map((t) => t.amount))).toBe(PAYPAL_CLOSING_BALANCE)
  })

  it('falls back to the status when the Balance Impact is blank or a word it does not know', () => {
    const rows: EnRow[] = [
      { ...HOLD_ROWS[2], id: 'TESTBLANK00000001', impact: '' },
      { ...HOLD_ROWS[2], id: 'TESTBLANK00000002', impact: 'Unknown' },
      { ...HOLD_ROWS[3], id: 'TESTBLANK00000003', impact: '' },
    ]
    const result = parseBankFile([EN_HEADER.map(csvCell).join(','), ...rows.map(enRow)].join('\n'), 'Download.CSV')

    expect(result.transactions.map((t) => t.provider_transaction_id)).toEqual(['TESTBLANK00000003'])
    expect(result.stats.skipped_rows).toBe(2)
  })

  it('does the same for a Swedish export', () => {
    const header = [...SV_HEADER, 'Saldopåverkan']
    const svHold = [
      header.map((cell) => `"${cell}"`).join(','),
      '"11/02/2026","09:00:00","CET","Testkund AB","Allmän betalning","Slutförd","SEK","500,00","0,00","500,00","kund@example.com","saljare@example.com","TESTSVHOLD0000001","","500,00","Kredit"',
      '"11/05/2026","10:00:00","CET","Testleverantör AB","Allmän auktorisering","Väntande","SEK","-62,50","0,00","-62,50","","","TESTSVAUTH0000001","","","Memo"',
      '"11/05/2026","10:00:01","CET","Testleverantör AB","Spärr för öppen auktorisering","Väntande","SEK","-62,50","0,00","-62,50","","","TESTSVHOLD0000002","","437,50","Debet"',
      '"11/05/2026","10:00:02","CET","Testleverantör AB","Betalning via Express Checkout","Slutförd","SEK","-62,50","0,00","-62,50","","","TESTSVHOLD0000003","","375,00","Debet"',
      '"11/05/2026","10:00:03","CET","","Återföring av allmän spärr","Slutförd","SEK","62,50","0,00","62,50","","","TESTSVHOLD0000004","","437,50","Kredit"',
    ].join('\n')
    const result = parseBankFile(svHold, 'Ladda ner.csv')

    expect(result.format).toBe('paypal')
    expect(result.transactions.map((t) => t.amount)).toEqual([500, -62.5, -62.5, 62.5])
    expect(sumOre(result.transactions.map((t) => t.amount))).toBe(437.5)
    expect(balanceGaps(result.transactions)).toEqual([])
  })
})
