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

  it('says when the dates read both ways, and reads them as PayPal writes English', () => {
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

  it('reads the decimal comma and day-first dates', () => {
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
