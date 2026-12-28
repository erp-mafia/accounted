import { describe, it, expect } from 'vitest'
import { buildSummaryVatLines, zeroVatReason } from '../summary-vat'

describe('zeroVatReason', () => {
  it('names reverse charge and export, and calls any other 0 % momsfri', () => {
    expect(zeroVatReason('reverse_charge')).toBe('reverse_charge')
    expect(zeroVatReason('reverse_charge_domestic')).toBe('reverse_charge_domestic')
    expect(zeroVatReason('export')).toBe('export')
    expect(zeroVatReason('outside_scope')).toBe('outside_scope')
    expect(zeroVatReason('standard_25')).toBe('exempt')
    expect(zeroVatReason('exempt')).toBe('exempt')
  })

  it('names the kind of sale under a VAT registration in another country, which its treatment does not', () => {
    expect(zeroVatReason('foreign_registration', 'sales_reverse_charge')).toBe('buyer_accounts')
    expect(zeroVatReason('foreign_registration', 'sales_eu')).toBe('other_eu_country')
    expect(zeroVatReason('foreign_registration', 'sales_export')).toBe('export')
  })
})

describe('buildSummaryVatLines', () => {
  it("shows the other country's rates one by one, and why a sale there has no VAT", () => {
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'foreign_registration',
        registrationSale: 'sales_local',
        groups: [{ rate: 21, base: 1000, vat: 210 }, { rate: 9, base: 100, vat: 9 }],
      }),
    ).toEqual([
      { kind: 'net', rate: 21, amount: 1000 },
      { kind: 'vat', rate: 21, amount: 210, reason: null },
      { kind: 'net', rate: 9, amount: 100 },
      { kind: 'vat', rate: 9, amount: 9, reason: null },
    ])
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'foreign_registration',
        registrationSale: 'sales_reverse_charge',
        groups: [{ rate: 0, base: 1000, vat: 0 }],
      }),
    ).toEqual([{ kind: 'vat', rate: 0, amount: 0, reason: 'buyer_accounts' }])
  })

  it('shows one Moms line for a domestic invoice at one rate', () => {
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'standard_25',
        groups: [{ rate: 25, base: 1000, vat: 250 }],
      }),
    ).toEqual([{ kind: 'vat', rate: 25, amount: 250, reason: null }])
  })

  it('shows Moms 0 % with omvänd skattskyldighet on a reverse-charge invoice', () => {
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'reverse_charge',
        groups: [{ rate: 0, base: 4200, vat: 0 }],
      }),
    ).toEqual([{ kind: 'vat', rate: 0, amount: 0, reason: 'reverse_charge' }])
  })

  it('shows Moms 0 % with omvänd betalningsskyldighet on a construction services invoice (crm#1007)', () => {
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'reverse_charge_domestic',
        groups: [{ rate: 0, base: 50000, vat: 0 }],
      }),
    ).toEqual([{ kind: 'vat', rate: 0, amount: 0, reason: 'reverse_charge_domestic' }])
  })

  it('shows Moms without a rate, outside Swedish VAT, on a räntefaktura: no rate, not even 0 %', () => {
    expect(
      buildSummaryVatLines({ vatRegistered: true, treatment: 'outside_scope', groups: [{ rate: 0, base: 68.49, vat: 0 }] }),
    ).toEqual([{ kind: 'vat', rate: null, amount: 0, reason: 'outside_scope' }])
  })

  it('names export and momsfri for their 0 % lines', () => {
    expect(
      buildSummaryVatLines({ vatRegistered: true, treatment: 'export', groups: [{ rate: 0, base: 900, vat: 0 }] }),
    ).toEqual([{ kind: 'vat', rate: 0, amount: 0, reason: 'export' }])
    expect(
      buildSummaryVatLines({ vatRegistered: true, treatment: 'standard_25', groups: [{ rate: 0, base: 900, vat: 0 }] }),
    ).toEqual([{ kind: 'vat', rate: 0, amount: 0, reason: 'exempt' }])
  })

  it('gives no VAT line at all when the seller is not VAT registered', () => {
    expect(
      buildSummaryVatLines({ vatRegistered: false, treatment: 'exempt', groups: [{ rate: 0, base: 900, vat: 0 }] }),
    ).toEqual([])
  })

  it('splits a mixed invoice per rate, highest first, keeping the 0 % reason', () => {
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'reverse_charge',
        groups: [
          { rate: 0, base: 2000, vat: 0 },
          { rate: 12, base: 1000, vat: 120 },
        ],
      }),
    ).toEqual([
      { kind: 'net', rate: 12, amount: 1000 },
      { kind: 'vat', rate: 12, amount: 120, reason: null },
      { kind: 'net', rate: 0, amount: 2000 },
      { kind: 'vat', rate: 0, amount: 0, reason: 'reverse_charge' },
    ])
  })

  it('ignores a rate only an empty row carries', () => {
    expect(
      buildSummaryVatLines({
        vatRegistered: true,
        treatment: 'standard_25',
        groups: [
          { rate: 25, base: 1000, vat: 250 },
          { rate: 0, base: 0, vat: 0 },
        ],
      }),
    ).toEqual([{ kind: 'vat', rate: 25, amount: 250, reason: null }])
  })

  it('keeps a plain Moms 0 line while nothing is priced yet', () => {
    expect(buildSummaryVatLines({ vatRegistered: true, treatment: 'standard_25', groups: [] })).toEqual([
      { kind: 'vat', rate: null, amount: 0, reason: null },
    ])
    expect(
      buildSummaryVatLines({ vatRegistered: true, treatment: 'standard_25', groups: [{ rate: 25, base: 0, vat: 0 }] }),
    ).toEqual([{ kind: 'vat', rate: null, amount: 0, reason: null }])
  })

  it('shows the 0 % reason before any price on a reverse-charge invoice', () => {
    expect(
      buildSummaryVatLines({ vatRegistered: true, treatment: 'reverse_charge', groups: [{ rate: 0, base: 0, vat: 0 }] }),
    ).toEqual([{ kind: 'vat', rate: 0, amount: 0, reason: 'reverse_charge' }])
  })

  it('shows negative VAT (a credit-like row) rather than hiding it', () => {
    expect(
      buildSummaryVatLines({ vatRegistered: true, treatment: 'standard_25', groups: [{ rate: 25, base: -400, vat: -100 }] }),
    ).toEqual([{ kind: 'vat', rate: 25, amount: -100, reason: null }])
  })
})
