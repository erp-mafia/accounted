import { describe, expect, it } from 'vitest'
import { kontoplanCsv, kontoplanExportRows, type KontoplanExportAccount } from '../kontoplan-export'
import { kontoplanToCsv } from '../archive-csv'
import { rutorFromTotals } from '../vat-declaration'
import { dynamicVatAccountsFromRows } from '../vat-revenue-accounts'

function account(
  account_number: string,
  overrides: Partial<KontoplanExportAccount> = {},
): KontoplanExportAccount {
  return {
    account_number,
    account_name: `Konto ${account_number}`,
    account_class: Number(account_number.charAt(0)),
    is_active: true,
    sru_code: null,
    default_vat_rate: null,
    default_vat_treatment: null,
    vat_box: null,
    ...overrides,
  }
}

const rutaOf = (accounts: KontoplanExportAccount[], number: string) =>
  kontoplanExportRows(accounts).find((row) => row.account_number === number)?.vat_ruta

describe('kontoplanExportRows: the ruta each account reports to', () => {
  it('gives a BAS moms or sales account the ruta of its number', () => {
    const chart = [account('2611'), account('3001'), account('3108')]
    expect(rutaOf(chart, '2611')).toBe('10')
    expect(rutaOf(chart, '3001')).toBe('05')
    expect(rutaOf(chart, '3108')).toBe('35')
  })

  it('follows a momsruta set on a 26xx account over the BAS number', () => {
    // BAS reads 2615 as import (ruta 60); a chart that books EU-förvärv there routes it to 30.
    const chart = [account('2615', { vat_box: '30' }), account('2617', { vat_box: '31' })]
    expect(rutaOf(chart, '2615')).toBe('30')
    expect(rutaOf(chart, '2617')).toBe('31')
  })

  it('names no ruta for a 26xx number BAS does not know and nobody routed', () => {
    expect(rutaOf([account('2617')], '2617')).toBeNull()
  })

  it('follows the momskod on a purchase account outside BAS, the ruta 20 the declaration reads', () => {
    const chart = [account('4519', { default_vat_treatment: 'reverse_charge_eu_goods', default_vat_rate: 0.25 })]
    expect(rutaOf(chart, '4519')).toBe('20')
  })

  it('lets a momskod move a BAS sales account to another ruta', () => {
    expect(rutaOf([account('3001', { default_vat_treatment: 'exempt' })], '3001')).toBe('42')
  })

  it('puts an own sales account with a Swedish momssats in ruta 05, and one without any moms setting nowhere', () => {
    const chart = [account('3011', { default_vat_rate: 0.25 }), account('3099')]
    expect(rutaOf(chart, '3011')).toBe('05')
    expect(rutaOf(chart, '3099')).toBeNull()
  })

  it('names no ruta for OSS sales, which the momsdeklaration does not carry', () => {
    expect(rutaOf([account('3105', { default_vat_treatment: 'oss' })], '3105')).toBeNull()
  })

  it('names no ruta for an account outside the declaration', () => {
    expect(rutaOf([account('1930'), account('7010')], '1930')).toBeNull()
  })

  it('agrees with the filed rutor: a balance on each account lands in the ruta the export names', () => {
    const chart = [
      account('2615', { vat_box: '30' }),
      account('3011', { default_vat_rate: 0.25 }),
      account('4519', { default_vat_treatment: 'reverse_charge_eu_goods', default_vat_rate: 0.25 }),
    ]
    const rows = kontoplanExportRows(chart)
    const rutor = rutorFromTotals(
      new Map([
        ['2615', { debit: 0, credit: 250 }],
        ['3011', { debit: 0, credit: 1000 }],
        ['4519', { debit: 400, credit: 0 }],
      ]),
      dynamicVatAccountsFromRows(chart),
    )
    expect(rows.map((row) => row.vat_ruta)).toEqual(['30', '05', '20'])
    expect(rutor.ruta30).toBe(250)
    expect(rutor.ruta05).toBe(1000)
    expect(rutor.ruta20).toBe(400)
  })

  it('keeps the order, the active flag, the moms setting and the SRU code', () => {
    const rows = kontoplanExportRows([
      account('1930', { is_active: true, sru_code: '7281' }),
      account('3001', { is_active: false, default_vat_treatment: 'standard_25', default_vat_rate: '0.25' }),
    ])
    expect(rows).toEqual([
      { account_number: '1930', account_name: 'Konto 1930', is_active: true, vat_treatment: null, vat_rate: null, vat_ruta: null, sru_code: '7281' },
      { account_number: '3001', account_name: 'Konto 3001', is_active: false, vat_treatment: 'standard_25', vat_rate: 0.25, vat_ruta: '05', sru_code: null },
    ])
  })
})

describe('kontoplanToCsv', () => {
  it('writes Swedish Excel CSV: BOM, semicolons, CRLF, the moms setting in words', () => {
    const csv = kontoplanToCsv(
      [
        { account_number: '3001', account_name: 'Försäljning; Sverige', is_active: true, vat_treatment: 'standard_25', vat_rate: 0.25, vat_ruta: '05', sru_code: '7410' },
        { account_number: '3004', account_name: 'Momsfri försäljning', is_active: false, vat_treatment: null, vat_rate: 0, vat_ruta: null, sru_code: null },
      ],
      (treatment) => `namn:${treatment}`,
    )
    expect(csv.startsWith('﻿')).toBe(true)
    expect(csv.slice(1).split('\r\n')).toEqual([
      'Konto;Benämning;Status;Momskod;Standard moms;Momsruta;SRU-kod',
      '3001;"Försäljning; Sverige";Aktiv;namn:standard_25;25 %;05;7410',
      '3004;Momsfri försäljning;Inaktiv;;Ingen moms;;',
      '',
    ])
  })

  it('writes an account name Excel would run as a formula as text', () => {
    const csv = kontoplanToCsv(
      [{ account_number: '9999', account_name: '=HYPERLINK("x")', is_active: true, vat_treatment: null, vat_rate: null, vat_ruta: null, sru_code: null }],
      (treatment) => treatment,
    )
    expect(csv).toContain(`9999;"'=HYPERLINK(""x"")";Aktiv`)
  })

  it('guards every text cell, not only the name: the SRU code, the account number and an unnamed momskod', () => {
    const csv = kontoplanToCsv(
      [{ account_number: '+9999', account_name: 'Konto', is_active: true, vat_treatment: '@x', vat_rate: null, vat_ruta: null, sru_code: '-2+3' }],
      // No name for the code: the stored momskod itself is written.
      (treatment) => treatment,
    )
    expect(csv.slice(1).split('\r\n')[1]).toBe(`'+9999;Konto;Aktiv;'@x;;;'-2+3`)
  })

  it('leaves ordinary cells as they are', () => {
    const csv = kontoplanToCsv(
      [{ account_number: '3001', account_name: 'Försäljning', is_active: true, vat_treatment: 'standard_25', vat_rate: 0.25, vat_ruta: '05', sru_code: '7410' }],
      () => 'Försäljning Sverige, 25 % (ruta 05)',
    )
    expect(csv.slice(1).split('\r\n')[1]).toBe('3001;Försäljning;Aktiv;Försäljning Sverige, 25 % (ruta 05);25 %;05;7410')
  })
})

describe('kontoplanCsv', () => {
  it('names the momskod as the account dialog does', async () => {
    const csv = await kontoplanCsv([account('3001', { default_vat_treatment: 'standard_25', default_vat_rate: 0.25 })])
    expect(csv).toContain('3001;Konto 3001;Aktiv;Försäljning Sverige, 25 % (ruta 05);25 %;05;')
  })
})
