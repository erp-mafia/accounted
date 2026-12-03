import { describe, expect, it } from 'vitest'
import { buildOrderBooking } from '../booking-lines'
import {
  KUSTOM_SETTLEMENT_MAX_PAYOUTS,
  KUSTOM_SETTLEMENT_MAX_ROWS,
  kustomCaptureExternalId,
  kustomImport,
  kustomOrderNumbers,
  kustomPayoutRecord,
  kustomRefundExternalId,
  parseKustomSettlementReport,
} from '../kustom-settlement'
import { planPayoutVoucher } from '../payouts'
import { sumOre } from '@/lib/money'

const SUMMARY_HEADER =
  'total_sale_amount;total_fee_amount;total_return_amount;total_reversal_amount;total_commission_amount;total_holdback_amount;total_repay_amount;total_release_amount;total_fee_correction_amount;total_settlement_amount;total_tax_amount;payment_reference;settlement_currency;payout_date;merchant_id;merchant_settlement_type'
const TX_HEADER =
  'type;capture_date;sale_date;order_id;short_order_id;capture_id;merchant_reference1;merchant_reference2;amount;posting_currency;refund_id;purchase_country;tax_rate_1;tax_amount_1;tax_rate_2;tax_amount_2;shipping_address_country;ipp_device_id'

interface Tx {
  type: string
  capture: string
  sale?: string
  order: string
  captureId?: string
  ref?: string
  amount: string
  refundId?: string
  country?: string
  shipTo?: string
  device?: string
  vat?: Array<[string, string]>
  currency?: string
}

function tx(t: Tx): string {
  const vat = t.vat ?? []
  return [
    t.type,
    t.capture,
    t.sale ?? t.capture,
    t.order,
    `${t.order.slice(0, 4).toUpperCase()}-1`,
    t.captureId ?? '',
    t.ref ?? '',
    '',
    t.amount,
    t.currency ?? 'SEK',
    t.refundId ?? '',
    t.country ?? 'SE',
    vat[0]?.[0] ?? '',
    vat[0]?.[1] ?? '',
    vat[1]?.[0] ?? '',
    vat[1]?.[1] ?? '',
    t.shipTo ?? '',
    t.device ?? '',
  ].join(';')
}

/** The summary of a payout of only `sales` and `returns`, nothing else. */
function summaryOf(sales: string, returns: string, settlement: string): string {
  return `${sales};0.00;${returns};0.00;0.00;0.00;0.00;0.00;0.00;${settlement};0.00;PAY9;SEK;2026-11-19T00:00:00.000Z;M100;NET`
}

const sale = (t: Partial<Tx> & { captureId: string; amount: string }): string =>
  tx({ type: 'SALE', capture: '2026-11-18T09:00:00.000Z', order: `o-${t.captureId}`, ref: `R-${t.captureId}`, ...t })

const ret = (t: Partial<Tx> & { refundId: string; amount: string }): string =>
  tx({ type: 'RETURN', capture: '2026-11-18T09:00:00.000Z', order: `o-${t.refundId}`, ref: `R-${t.refundId}`, ...t })

/**
 * An invented payout: two sales (one 25 %, one 25 % + 12 %), one return, two
 * fees. 1250.00 + 612.00 - 300.00 - 18.10 - 4.53 = 1539.37.
 */
function report(overrides: { summary?: string; header?: string; rows?: string[] } = {}): string {
  const rows = overrides.rows ?? [
    tx({
      type: 'SALE',
      capture: '2026-11-18T09:00:00.000Z',
      sale: '2026-11-17T20:00:00.000Z',
      order: 'aaaa1111',
      captureId: 'cap-1',
      ref: 'REFA',
      amount: '1250.00',
      vat: [['2500', '250.00']],
    }),
    tx({ type: 'FEE', capture: '2026-11-18T09:00:00.000Z', order: 'aaaa1111', captureId: 'cap-1', amount: '12.50' }),
    tx({
      type: 'SALE',
      capture: '2026-11-18T23:30:00.000Z',
      order: 'bbbb2222',
      captureId: 'cap-2',
      ref: 'REFB',
      amount: '612.00',
      vat: [['2500', '100.00'], ['1200', '12.00']],
    }),
    tx({ type: 'FEE', capture: '2026-11-18T23:30:00.000Z', order: 'bbbb2222', captureId: 'cap-2', amount: '5.60' }),
    tx({
      type: 'RETURN',
      capture: '2026-11-18T07:00:00.000Z',
      sale: '2026-10-02T10:00:00.000Z',
      order: 'cccc3333',
      ref: 'REFC',
      amount: '300.00',
      refundId: 'ref-1',
      vat: [['2500', '60.00']],
    }),
  ]
  const summary =
    overrides.summary ??
    '1862.00;18.10;300.00;0.00;0.00;0.00;0.00;0.00;0.00;1539.37;4.53;PAY123;SEK;2026-11-19T00:00:00.000Z;M100;NET'
  return [SUMMARY_HEADER, summary, overrides.header ?? TX_HEADER, ...rows].join('\n')
}

function readAll(content: string) {
  const outcome = parseKustomSettlementReport(content)
  if (!outcome.ok) throw new Error(`refused: ${outcome.code}`)
  return outcome.files
}

function read(content: string) {
  const files = readAll(content)
  expect(files).toHaveLength(1)
  return files[0]
}

function imported(content: string, knownElsewhere?: Set<string>) {
  return kustomImport(read(content), knownElsewhere)
}

const refusal = (content: string) => {
  const outcome = parseKustomSettlementReport(content)
  return outcome.ok ? 'ok' : outcome.code
}

describe('parseKustomSettlementReport', () => {
  it('reads the payout summary for booking the bank row', () => {
    expect(read(report()).payout).toEqual({
      reference: 'PAY123',
      merchantId: 'M100',
      payoutDate: '2026-11-19',
      currency: 'SEK',
      sales: 1862,
      returns: 300,
      reversals: 0,
      fees: 18.1,
      feeVat: 4.53,
      holdback: 0,
      release: 0,
      other: 0,
      settlement: 1539.37,
    })
  })

  it('names reversals, holdbacks and releases on their own, and nets the rest as other', () => {
    // 1862 - 300 - 50 (reversal) - 18.10 - 4.53 - 100 (holdback) + 40 (release)
    // = 1429.37; a correction of -9.37 makes the payout 1420.00.
    const { payout } = read(
      report({
        summary: '1862.00;18.10;300.00;50.00;0.00;100.00;0.00;40.00;0.00;1420.00;4.53;PAY123;SEK;2026-11-19T00:00:00.000Z;M100;NET',
      }),
    )
    expect(payout).toMatchObject({ reversals: 50, holdback: 100, release: 40, other: -9.37, settlement: 1420 })
  })

  it('makes every SALE an order and every RETURN a refund; fees stay off the Orders page', () => {
    const { rows } = imported(report())
    expect(rows.map((r) => [r.row_type, r.external_id, r.total])).toEqual([
      ['order', kustomCaptureExternalId('M100', 'cap-1'), 1250],
      ['order', kustomCaptureExternalId('M100', 'cap-2'), 612],
      ['refund', kustomRefundExternalId('M100', 'ref-1'), -300],
    ])
    expect(rows.every((r) => r.platform === 'kustom' && r.store_scope === 'M100')).toBe(true)
    expect(rows[0]).toMatchObject({
      order_number: 'REFA',
      payment_method: 'kustom',
      payment_method_title: 'Kustom',
      gateway_reference: 'PAY123',
      customer_country: 'SE',
      currency: 'SEK',
      is_paid: true,
      status: 'paid',
    })
    expect(rows[2]).toMatchObject({ status: 'refund', is_paid: true })
  })

  it('dates a sale by the Swedish day it was captured, not the payout or the UTC day', () => {
    const { rows } = imported(report())
    expect(rows[0]).toMatchObject({ order_date: '2026-11-17', paid_date: '2026-11-18' })
    // 23:30 UTC on the 18th is 00:30 on the 19th in Stockholm.
    expect(rows[1]).toMatchObject({ order_date: '2026-11-19', paid_date: '2026-11-19' })
    // A return is dated when it was registered, not by the original sale.
    expect(rows[2]).toMatchObject({ order_date: '2026-11-18', paid_date: '2026-11-18' })
  })

  it('reads a timestamp without an offset as UTC, as Kustom writes it', () => {
    const rows_ = [sale({ captureId: 'cap-1', amount: '125.00', capture: '2026-12-31T23:30:00', vat: [['2500', '25.00']] })]
    const { rows } = imported(report({ rows: rows_, summary: summaryOf('125.00', '0.00', '125.00') }))
    // New Year's Eve 23:30 UTC is New Year's Day in Sweden: the next year.
    expect(rows[0].paid_date).toBe('2027-01-01')
  })

  it('splits VAT per rate so net plus VAT is the amount', () => {
    const { rows } = imported(report())
    expect(rows[0].vat_breakdown).toEqual([{ rate: 25, net: 1000, tax: 250 }])
    expect(rows[0].total_tax).toBe(250)
    expect(rows[1].vat_breakdown).toEqual([
      { rate: 25, net: 400, tax: 100 },
      { rate: 12, net: 100, tax: 12 },
    ])
    // A refund's total is negative; its buckets are signed against the row.
    expect(rows[2].vat_breakdown).toEqual([{ rate: 25, net: 240, tax: 60 }])
    expect(rows[2].total_tax).toBe(-60)
  })

  it('books every row it imports, balanced and with no gap, through the real booking builder', () => {
    const { rows } = imported(report())
    const booked = rows.map((row) => {
      const { lines, gap } = buildOrderBooking({
        order: { ...row, total_sek: row.total, exchange_rate: 1, ships_nothing: false },
        settings: null,
      })
      return { gap, lines: lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount]) }
    })
    expect(booked).toEqual([
      { gap: null, lines: [['1686', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]] },
      { gap: null, lines: [['1686', 612, 0], ['3001', 0, 400], ['2611', 0, 100], ['3002', 0, 100], ['2621', 0, 12]] },
      // The return reverses revenue and output VAT against the receivable.
      { gap: null, lines: [['1686', 0, 300], ['3001', 240, 0], ['2611', 60, 0]] },
    ])
  })

  it('gives the rounding öre to the largest bucket', () => {
    // 33.37 at 25 %: VAT 6.67, 6.67 / 0.25 = 26.68, so 0.02 is rounding.
    const rows_ = [sale({ captureId: 'cap-4', amount: '33.37', vat: [['2500', '6.67']] })]
    const { rows } = imported(report({ rows: rows_, summary: summaryOf('33.37', '0.00', '33.37') }))
    expect(rows[0].vat_breakdown).toEqual([{ rate: 25, net: 26.7, tax: 6.67 }])
  })

  it('takes two öre of VAT rounding per rate, carried into the net, and no more', () => {
    const rows_ = [
      // 25.02 on 125.00 is two öre off 25.00: net 100.08 and the sum misses
      // by 0.10 kr, which is still rounding.
      sale({ captureId: 'cap-r2', amount: '125.00', vat: [['2500', '25.02']] }),
      // Three öre off is not.
      sale({ captureId: 'cap-r3', amount: '125.00', vat: [['2500', '25.03']] }),
      // Two öre of VAT on nothing is within the tolerance but leaves no
      // revenue under the VAT.
      sale({ captureId: 'cap-r0', amount: '0.00', vat: [['2500', '0.02']] }),
    ]
    const { rows } = imported(report({ rows: rows_, summary: summaryOf('250.00', '0.00', '250.00') }))
    expect(rows.map((r) => [r.is_paid, r.vat_breakdown])).toEqual([
      [true, [{ rate: 25, net: 99.98, tax: 25.02 }]],
      [false, []],
      [false, []],
    ])
  })

  it('holds a sale whose VAT does not add up, and imports such a return without a split', () => {
    const rows_ = [
      // 25 % VAT of 100.00 would be 20.00: half the amount carries no VAT the
      // report explains (a gift card, a 0 % line), so the split is a guess.
      sale({ captureId: 'cap-5', amount: '200.00', vat: [['2500', '20.00']] }),
      // 0.40 kr off at 25 % is more than rounding (at most 0.10 kr).
      sale({ captureId: 'cap-6', amount: '125.40', vat: [['2500', '25.00']] }),
      // No VAT on the row at all.
      sale({ captureId: 'cap-7', amount: '50.00' }),
      ret({ refundId: 'ref-7', amount: '80.00' }),
    ]
    const result = imported(report({ rows: rows_, summary: summaryOf('375.40', '80.00', '295.40') }))
    expect(result.rows.map((r) => [r.external_id, r.is_paid, r.status, r.vat_breakdown])).toEqual([
      [kustomCaptureExternalId('M100', 'cap-5'), false, 'needs_review', []],
      [kustomCaptureExternalId('M100', 'cap-6'), false, 'needs_review', []],
      [kustomCaptureExternalId('M100', 'cap-7'), false, 'needs_review', []],
      // A refund row is bookable whatever its status: without a split, bulk
      // and day booking refuse it and a person books it from the dialog.
      [kustomRefundExternalId('M100', 'ref-7'), true, 'refund', []],
    ])
    expect(result.rows[0].payment_method_title).toMatch(/momsen/)
    expect(result.salesHeld).toBe(3)
    expect(result.returnsHeld).toBe(1)
    expect(result.returnsLeftOut).toEqual({ count: 0, total: 0 })
  })

  it('holds a sale shipped outside Sweden: the Orders page books it as Swedish VAT otherwise', () => {
    const rows_ = [
      sale({ captureId: 'cap-dk', amount: '125.00', shipTo: 'DK', vat: [['2500', '25.00']] }),
      // No shipping country: the purchase country decides Sweden-or-not.
      sale({ captureId: 'cap-no', amount: '125.00', country: 'NO', vat: [['2500', '25.00']] }),
      ret({ refundId: 'ref-dk', amount: '125.00', shipTo: 'DK', vat: [['2500', '25.00']] }),
    ]
    const result = imported(report({ rows: rows_, summary: summaryOf('250.00', '125.00', '125.00') }))
    expect(result.rows.map((r) => [r.customer_country, r.is_paid, r.status, r.vat_breakdown.length])).toEqual([
      ['DK', false, 'needs_review', 1],
      ['NO', false, 'needs_review', 1],
      ['DK', true, 'refund', 0],
    ])
    expect(result.rows[0].payment_method_title).toMatch(/utanför Sverige/)
    expect(result.salesHeld).toBe(2)
    expect(result.returnsHeld).toBe(1)
  })

  it('holds an in-store sale and leaves its return out: the till books those', () => {
    const rows_ = [
      sale({ captureId: 'cap-shop', amount: '125.00', device: 'T-1', vat: [['2500', '25.00']] }),
      ret({ refundId: 'ref-shop', amount: '25.00', device: 'T-1', vat: [['2500', '5.00']] }),
    ]
    const result = imported(report({ rows: rows_, summary: summaryOf('125.00', '25.00', '100.00') }))
    expect(result.rows.map((r) => [r.row_type, r.is_paid, r.payment_method_title])).toEqual([
      ['order', false, 'Kustom: köp i butik, bokför manuellt'],
    ])
    expect(result.returnsLeftOut).toEqual({ count: 1, total: 25 })
  })

  it('holds a sale the shop feed already has, and leaves its return out', () => {
    const file = read(report())
    expect(kustomOrderNumbers(file)).toEqual(['REFA', 'REFB', 'REFC'])
    const result = kustomImport(file, new Set(['REFA', 'REFC']))
    expect(result.rows.map((r) => [r.order_number, r.is_paid, r.status])).toEqual([
      ['REFA', false, 'needs_review'],
      ['REFB', true, 'paid'],
    ])
    expect(result.rows[0].payment_method_title).toMatch(/bokför inte två gånger/)
    expect(result.salesHeld).toBe(1)
    expect(result.returnsLeftOut).toEqual({ count: 1, total: 300 })
  })

  it('leaves out a return the shop feed has also when it shipped abroad', () => {
    const rows_ = [
      sale({ captureId: 'cap-dk', amount: '125.00', shipTo: 'DK', ref: 'WOO-7', vat: [['2500', '25.00']] }),
      ret({ refundId: 'ref-dk', amount: '125.00', shipTo: 'DK', ref: 'WOO-7', vat: [['2500', '25.00']] }),
      ret({ refundId: 'ref-dk2', amount: '25.00', shipTo: 'DK', ref: 'OWN-8', vat: [['2500', '5.00']] }),
    ]
    const result = imported(report({ rows: rows_, summary: summaryOf('125.00', '150.00', '-25.00') }), new Set(['WOO-7']))
    // The shop feed's sale and return are not imported again; the return the
    // feed does not have stays for a person, without a split.
    expect(result.rows.map((r) => [r.order_number, r.row_type, r.payment_method_title, r.vat_breakdown.length])).toEqual([
      ['WOO-7', 'order', 'Kustom: ordern finns redan från butiken, bokför inte två gånger', 1],
      ['OWN-8', 'refund', 'Kustom: levererad utanför Sverige, bokför manuellt', 0],
    ])
    expect(result.returnsLeftOut).toEqual({ count: 1, total: 125 })
  })

  it('refuses a report without consumer VAT, also in the default layout that has no refund_id', () => {
    const header = 'type;capture_date;sale_date;order_id;short_order_id;capture_id;merchant_reference1;amount;posting_currency;purchase_country'
    const rows = ['SALE;2026-11-18T09:00:00.000Z;2026-11-18T09:00:00.000Z;aaaa1111;AAAA-1;cap-1;REFA;1250.00;SEK;SE']
    expect(refusal(report({ header, rows, summary: summaryOf('1250.00', '0.00', '1250.00') }))).toBe(
      'KUSTOM_SETTLEMENT_NO_CONSUMER_VAT',
    )
  })

  it('refuses a report whose returns have no refund_id: they would have no key', () => {
    const header = TX_HEADER.replace(';refund_id', '')
    const rows = [ret({ refundId: 'x', amount: '25.00', vat: [['2500', '5.00']] }).replace(';x;', ';')]
    expect(refusal(report({ header, rows, summary: summaryOf('0.00', '25.00', '-25.00') }))).toBe(
      'KUSTOM_SETTLEMENT_ID_COLUMNS_MISSING',
    )
  })

  it('refuses the same capture twice in one file', () => {
    const one = sale({ captureId: 'cap-1', amount: '125.00', vat: [['2500', '25.00']] })
    expect(refusal(report({ rows: [one, one], summary: summaryOf('250.00', '0.00', '250.00') }))).toBe(
      'KUSTOM_SETTLEMENT_DUPLICATE_ROW',
    )
  })

  it('refuses amounts in minor units rather than reading öre as kronor', () => {
    expect(refusal(report().replace(/(\d+)\.(\d{2})/g, '$1$2'))).toBe('KUSTOM_SETTLEMENT_AMOUNT_FORMAT')
  })

  it('refuses a file whose rows do not add up to its summary (cut or edited)', () => {
    const rows = report().split('\n')
    expect(refusal(rows.slice(0, -1).join('\n'))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
  })

  it('refuses a file cut inside a quoted field or between two fields, even when its totals add up', () => {
    // Cut right after the opening quote of shipping_address_country: the
    // field reads empty, purchase_country SE stands in, and a sale shipped
    // abroad would read as Swedish.
    const inQuote = [sale({ captureId: 'cap-dk', amount: '125.00', vat: [['2500', '25.00']] }).replace(/;;$/, ';"')]
    expect(refusal(report({ rows: inQuote, summary: summaryOf('125.00', '0.00', '125.00') }))).toBe(
      'KUSTOM_SETTLEMENT_CUT_SHORT',
    )
    // Unquoted, cut after the VAT columns: the last record is narrower than
    // the header and has lost the same column.
    const between = [sale({ captureId: 'cap-dk', amount: '125.00', vat: [['2500', '25.00']] }).replace(/;;;;$/, ';;')]
    expect(refusal(report({ rows: between, summary: summaryOf('125.00', '0.00', '125.00') }))).toBe(
      'KUSTOM_SETTLEMENT_CUT_SHORT',
    )
    // A quoted field that closes is read as usual.
    const quoted = [sale({ captureId: 'cap-q', amount: '125.00', vat: [['2500', '25.00']] }).replace(/;;$/, ';"SE";')]
    expect(refusal(report({ rows: quoted, summary: summaryOf('125.00', '0.00', '125.00') }))).toBe('ok')
  })

  it('reads a report at the row cap and refuses one above it, counting sales and returns only', () => {
    const sales = (n: number) =>
      Array.from({ length: n }, (_, i) => sale({ captureId: `cap-${i}`, amount: '1.00', vat: [['2500', '0.20']] }))
    const fee = tx({ type: 'FEE', capture: '2026-11-18T09:00:00.000Z', order: 'o-cap-0', amount: '0.10' })
    const atCap = [...sales(KUSTOM_SETTLEMENT_MAX_ROWS), fee]
    const total = `${KUSTOM_SETTLEMENT_MAX_ROWS}.00`
    expect(read(report({ rows: atCap, summary: summaryOf(total, '0.00', total) })).entries).toHaveLength(
      KUSTOM_SETTLEMENT_MAX_ROWS,
    )
    const over = `${KUSTOM_SETTLEMENT_MAX_ROWS + 1}.00`
    expect(
      refusal(report({ rows: sales(KUSTOM_SETTLEMENT_MAX_ROWS + 1), summary: summaryOf(over, '0.00', over) })),
    ).toBe('KUSTOM_SETTLEMENT_TOO_MANY_ROWS')
  })

  it('finds an in-store mark in a far column of a wide header', () => {
    // The header's width is the file's to choose: thousands of extra and
    // in-store columns over hundreds of rows.
    const extra = Array.from({ length: 5000 }, (_, i) => `x_${i}`).join(';')
    const ipp = Array.from({ length: 5000 }, (_, i) => `ipp_${i}`).join(';')
    const header = `${TX_HEADER};${extra};${ipp}`
    const fees = Array.from({ length: 500 }, () => 'FEE;2026-11-18T09:00:00.000Z;;o;O;c;;;1.00;SEK')
    const inStore = sale({ captureId: 'cap-t', amount: '125.00', vat: [['2500', '25.00']] }) + ';'.repeat(10000) + 'T-9'
    const rows_ = [sale({ captureId: 'cap-w', amount: '125.00', vat: [['2500', '25.00']] }), ...fees, inStore]
    const result = imported(report({ header, rows: rows_, summary: summaryOf('250.00', '0.00', '250.00') }))
    expect(result.rows.map((r) => [r.external_id, r.is_paid])).toEqual([
      [kustomCaptureExternalId('M100', 'cap-w'), true],
      [kustomCaptureExternalId('M100', 'cap-t'), false],
    ])
    expect(result.rows[1].payment_method_title).toMatch(/i butik/)
  })

  it('refuses a file that is not a Kustom settlement report', () => {
    expect(refusal('Datum;Text;Belopp\n2026-11-18;Insättning;100,00')).toBe('KUSTOM_SETTLEMENT_NOT_RECOGNIZED')
  })

  it('refuses a capture date without its time: the UTC day is not the Swedish one', () => {
    expect(refusal(report().replace('2026-11-18T09:00:00.000Z;2026-11-17T20:00:00.000Z', '2026-11-18;2026-11-17'))).toBe(
      'KUSTOM_SETTLEMENT_DATE_FORMAT',
    )
    expect(refusal(report().replace('2026-11-18T09:00:00.000Z;2026-11-17T20:00:00.000Z', '18/11/2026;17/11/2026'))).toBe(
      'KUSTOM_SETTLEMENT_DATE_FORMAT',
    )
  })

  it('reads a comma-delimited export with a BOM and CRLF line ends', () => {
    const content = '﻿' + report().replaceAll(';', ',').replaceAll('\n', '\r\n')
    expect(imported(content).rows).toHaveLength(3)
  })

  it('reads the signed export (minus signs on) the same way', () => {
    const content = report().replace(';300.00;SEK;ref-1', ';-300.00;SEK;ref-1').replace(';60.00', ';-60.00')
    const { rows } = imported(content)
    expect(rows[2]).toMatchObject({ total: -300, total_tax: -60 })
    expect(rows[2].vat_breakdown).toEqual([{ rate: 25, net: 240, tax: 60 }])
  })
})

/** The portal's report for a date range: its sums per currency, then each payout's block. */
const RANGE_HEADER =
  'summary_total_sale_amount;summary_total_fee_amount;summary_total_return_amount;summary_total_reversal_amount;summary_total_commission_amount;summary_total_holdback_amount;summary_total_repay_amount;summary_total_release_amount;summary_total_fee_correction_amount;summary_total_settlement_amount;summary_total_tax_amount;summary_settlement_currency;summary_payout_date_start;summary_payout_date_end'

function rangeRow(currency: string, sales: string, fees: string, returns: string, settlement: string, feeVat: string): string {
  return `${sales};${fees};${returns};0.00;0.00;0.00;0.00;0.00;0.00;${settlement};${feeVat};${currency};2026-10-31T23:00:00.000Z;2026-11-30T22:59:59.999Z`
}

/** An invented euro payout from a second merchant id: 100.00 - 1.10 - 0.28 = 98.62. */
const EURO_PAYOUT = [
  SUMMARY_HEADER,
  '100.00;1.10;0.00;0.00;0.00;0.00;0.00;0.00;0.00;98.62;0.28;PAY200;EUR;2026-11-20T00:00:00.000Z;M200;NET',
  TX_HEADER,
  tx({ type: 'SALE', capture: '2026-11-19T10:00:00.000Z', order: 'dddd4444', captureId: 'cap-9', ref: 'REFD', amount: '100.00', currency: 'EUR', vat: [['2500', '20.00']] }),
  tx({ type: 'FEE', capture: '2026-11-19T10:00:00.000Z', order: 'dddd4444', captureId: 'cap-9', amount: '1.10', currency: 'EUR' }),
].join('\n')

const SEK_ROW = rangeRow('SEK', '1862.00', '18.10', '300.00', '1539.37', '4.53')
const EUR_ROW = rangeRow('EUR', '100.00', '1.10', '0.00', '98.62', '0.28')

function rangeReport(sums: string[] = [SEK_ROW, EUR_ROW], payouts: string[] = [report(), EURO_PAYOUT]): string {
  return [RANGE_HEADER, ...sums, ...payouts].join('\n')
}

describe('parseKustomSettlementReport, a report for a date range', () => {
  it('reads each payout as its own report, in file order', () => {
    const files = readAll(rangeReport())
    expect(files.map((f) => f.payout)).toEqual([read(report()).payout, expect.objectContaining({
      reference: 'PAY200',
      merchantId: 'M200',
      payoutDate: '2026-11-20',
      currency: 'EUR',
      sales: 100,
      fees: 1.1,
      feeVat: 0.28,
      settlement: 98.62,
    })])
    expect(kustomImport(files[0])).toEqual(imported(report()))
    expect(kustomImport(files[1]).rows).toEqual([
      expect.objectContaining({
        external_id: kustomCaptureExternalId('M200', 'cap-9'),
        store_scope: 'M200',
        currency: 'EUR',
        total: 100,
        total_tax: 20,
        is_paid: true,
      }),
    ])
    expect(files.map((f) => kustomPayoutRecord(f.payout)?.external_id)).toEqual([
      'kustom_M100_payout_PAY123',
      'kustom_M200_payout_PAY200',
    ])
  })

  it('refuses a range report a payout is missing from, or whose sums the payouts do not make', () => {
    expect(refusal(rangeReport(undefined, [report()]))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
    expect(refusal(rangeReport([SEK_ROW]))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
    expect(refusal(rangeReport([SEK_ROW, EUR_ROW.replace('98.62', '98.61')]))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
    expect(refusal(rangeReport([SEK_ROW, EUR_ROW.replace('0.28;EUR', '0.29;EUR')]))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
    expect(refusal(rangeReport([SEK_ROW, EUR_ROW, rangeRow('DKK', '5.00', '0.00', '0.00', '5.00', '0.00')]))).toBe(
      'KUSTOM_SETTLEMENT_TOTALS_MISMATCH',
    )
  })

  it('refuses a summary that names a currency twice, and reads one a payout lacks only when it sums to nothing', () => {
    expect(refusal(rangeReport([SEK_ROW, EUR_ROW, SEK_ROW]))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
    expect(readAll(rangeReport([SEK_ROW, EUR_ROW, rangeRow('DKK', '0.00', '0.00', '0.00', '0.00', '0.00')]))).toHaveLength(2)
  })

  it('reads a range summary written in whole amounts', () => {
    const payout = report({
      rows: [sale({ captureId: 'cap-77', amount: '125.00', vat: [['2500', '25.00']] })],
      summary: summaryOf('125.00', '0.00', '125.00').replace('PAY9', 'PAY77'),
    })
    const whole = '125;0;0;0;0;0;0;0;0;125;0;SEK;2026-10-31T23:00:00.000Z;2026-11-30T22:59:59.999Z'
    expect(readAll(rangeReport([whole], [payout])).map((f) => f.payout.reference)).toEqual(['PAY77'])
    expect(refusal(rangeReport([whole.replace('125;0;0', '124;0;0')], [payout]))).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
  })

  it('refuses the whole file when one of its payouts cannot be read', () => {
    const noVat = EURO_PAYOUT.replace(TX_HEADER, TX_HEADER.replace('tax_rate_1;tax_amount_1;tax_rate_2;tax_amount_2;', ''))
    expect(refusal(rangeReport(undefined, [report(), noVat]))).toBe('KUSTOM_SETTLEMENT_NO_CONSUMER_VAT')
    const cut = rangeReport().split('\n').slice(0, -2).join('\n')
    expect(refusal(cut)).toBe('KUSTOM_SETTLEMENT_TOTALS_MISMATCH')
  })

  it('refuses a capture that two payouts both list', () => {
    const again = report().replace('PAY123', 'PAY124')
    const sums = [rangeRow('SEK', '3724.00', '36.20', '600.00', '3078.74', '9.06')]
    expect(refusal(rangeReport(sums, [report(), again]))).toBe('KUSTOM_SETTLEMENT_DUPLICATE_ROW')
  })

  it('counts the row cap over the whole file, not per payout', () => {
    const half = KUSTOM_SETTLEMENT_MAX_ROWS / 2
    const block = (from: number, reference: string) =>
      report({
        rows: Array.from({ length: half + 1 }, (_, i) =>
          sale({ captureId: `cap-${from + i}`, amount: '1.00', vat: [['2500', '0.20']] }),
        ),
        summary: summaryOf(`${half + 1}.00`, '0.00', `${half + 1}.00`).replace('PAY9', reference),
      })
    expect(refusal([block(0, 'PAY1'), block(half + 1, 'PAY2')].join('\n'))).toBe('KUSTOM_SETTLEMENT_TOO_MANY_ROWS')
  })

  it('reads a file at the payout cap and refuses one above it, payouts without a sale included', () => {
    const empty = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        report({ rows: [], summary: summaryOf('0.00', '0.00', '0.00').replace('PAY9', `PAY-E${i}`) }),
      ).join('\n')
    expect(readAll(empty(KUSTOM_SETTLEMENT_MAX_PAYOUTS))).toHaveLength(KUSTOM_SETTLEMENT_MAX_PAYOUTS)
    expect(refusal(empty(KUSTOM_SETTLEMENT_MAX_PAYOUTS + 1))).toBe('KUSTOM_SETTLEMENT_TOO_MANY_ROWS')
  })

  it('reads payouts one after another without a range summary', () => {
    const again = report({
      rows: [sale({ captureId: 'cap-77', amount: '125.00', vat: [['2500', '25.00']] })],
      summary: summaryOf('125.00', '0.00', '125.00').replace('PAY9', 'PAY77'),
    })
    expect(readAll([report(), again].join('\n')).map((f) => f.payout.reference)).toEqual(['PAY123', 'PAY77'])
  })
})

describe('kustomPayoutRecord', () => {
  it('stores the payout with its parts signed toward it, adding up to what Kustom paid out', () => {
    const record = kustomPayoutRecord(read(report()).payout)
    expect(record).toEqual({
      platform: 'kustom',
      store_scope: 'M100',
      external_id: 'kustom_M100_payout_PAY123',
      reference: 'PAY123',
      payout_date: '2026-11-19',
      currency: 'SEK',
      amount: 1539.37,
      lines: [
        { kind: 'sale', amount: 1862 },
        { kind: 'return', amount: -300 },
        { kind: 'fee', amount: -18.1 },
        { kind: 'fee_vat', amount: -4.53 },
      ],
    })
    expect(sumOre(record!.lines.map((l) => l.amount))).toBe(record!.amount)
  })

  it('keeps reversals, holdbacks, releases and the rest as their own parts; a part it cannot name is booked by a person', () => {
    const record = kustomPayoutRecord(
      read(
        report({
          summary: '1862.00;18.10;300.00;50.00;0.00;100.00;0.00;40.00;0.00;1420.00;4.53;PAY123;SEK;2026-11-19T00:00:00.000Z;M100;NET',
        }),
      ).payout,
    )!
    expect(record.lines).toEqual([
      { kind: 'sale', amount: 1862 },
      { kind: 'return', amount: -300 },
      { kind: 'reversal', amount: -50 },
      { kind: 'fee', amount: -18.1 },
      { kind: 'fee_vat', amount: -4.53 },
      { kind: 'holdback', amount: -100 },
      { kind: 'release', amount: 40 },
      { kind: 'adjustment', amount: -9.37 },
    ])
    expect(planPayoutVoucher({ payout: record, clearingAccount: '1686', vatRegistered: true })).toEqual({ ok: false, reason: 'adjustment' })

    // Without the unnamed part the payout is proposed: bank 1429.37 + fees
    // 18.10 + VAT 4.53 is the clearing credit, the holdback stays on 1686.
    const named = kustomPayoutRecord(
      read(
        report({
          summary: '1862.00;18.10;300.00;50.00;0.00;100.00;0.00;40.00;0.00;1429.37;4.53;PAY123;SEK;2026-11-19T00:00:00.000Z;M100;NET',
        }),
      ).payout,
    )!
    const planned = planPayoutVoucher({ payout: named, clearingAccount: '1686', vatRegistered: true })
    if (!planned.ok) throw new Error(planned.reason)
    expect(planned.plan.clearing).toBe(1452)
  })

  it('stores nothing for a payout that paid nothing or has no payout day', () => {
    const payout = read(report()).payout
    expect(kustomPayoutRecord({ ...payout, settlement: 0 })).toBeNull()
    expect(kustomPayoutRecord({ ...payout, settlement: -12 })).toBeNull()
    expect(kustomPayoutRecord({ ...payout, payoutDate: null })).toBeNull()
  })

  it('keys a payout without a reference by its day and amount', () => {
    const payout = read(report()).payout
    expect(kustomPayoutRecord({ ...payout, reference: null })?.external_id).toBe('kustom_M100_payout_2026-11-19_1539.37')
  })
})
