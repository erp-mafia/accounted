import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fortnoxVatCodeToTreatment } from '@/lib/providers/fortnox/vat-codes'
import { applyMappingOverride } from '../account-mapper'
import {
  applySourceVatCodes,
  applyVatTreatmentReview,
  enrichAccountMappingsWithVat,
  enrichChangedAccountMappingWithVat,
  vatRateForPickedMomskod,
  vatReviewToAsk,
} from '../account-vat-treatment'
import { resolveEffectiveVatRate } from '@/lib/reports/vat-revenue-accounts'
import { createdVatRate, seededVatRate } from '@/lib/vat/moms-box-mapping'
import { applySourceChartCsv } from '../source-chart/apply-source-chart'
import { buildSIEVatDefaults } from '../account-sync'
import type { AccountMapping } from '../types'

function mapping(account: string, name: string): AccountMapping {
  return {
    sourceAccount: account,
    sourceName: name,
    targetAccount: account,
    targetName: name,
    confidence: 1,
    matchType: 'exact',
    isOverride: false,
  }
}

function spirisChart(...rows: string[]): string {
  return '﻿' + ['IsActive;AccountNumber;AccountName;VatCodeAndPercent', ...rows].join('\r\n') + '\r\n'
}

/** What the mapping step shows for a row: its momskod and whether it asks. */
function outcome(row: AccountMapping) {
  return {
    treatment: row.defaultVatTreatment,
    inReviewList: Boolean(row.requiresVatTreatmentReview && !row.vatTreatmentReviewed),
  }
}

describe('a source momskod that disagrees with the company chart', () => {
  // One account, one input: the company chart says export, the source
  // system says EU goods (Fortnox VTEU, Spiris 35-0%, both ruta 35).
  const chart = [{ account_number: '3541', default_vat_treatment: 'export_goods', default_vat_rate: 0 }] as never
  const row = () => mapping('3541', 'Faktureringsavgifter, EU-land')

  // Fortnox migration: the server attaches the codes to fresh mappings, the
  // workspace enriches them against the chart afterwards.
  const viaFortnox = () => enrichAccountMappingsWithVat(
    applySourceVatCodes([row()], new Map([['3541', 'VTEU']]), fortnoxVatCodeToTreatment),
    chart,
  )[0]

  // Guided SIE import: the page enriches first, then the user adds the
  // source chart file.
  const viaChartFile = () => applySourceChartCsv(
    enrichAccountMappingsWithVat([row()], chart),
    spirisChart('True;3541;Faktureringsavgifter, EU-land;35-0%'),
    chart,
  ).mappings

  // ...and then points the row at another account and back.
  const viaChartFileThenRepoint = () => {
    let rows = viaChartFile()
    rows = enrichChangedAccountMappingWithVat(applyMappingOverride(rows, '3541', '3540', 'Annat'), '3541', chart)
    rows = enrichChangedAccountMappingWithVat(applyMappingOverride(rows, '3541', '3541', 'Faktureringsavgifter, EU-land'), '3541', chart)
    return rows[0]
  }

  it('gets the same answer from the Fortnox path and the chart-file path', () => {
    expect(viaFortnox().providerVatTreatment).toBe('reverse_charge_eu_goods')
    expect(viaChartFile()[0].providerVatTreatment).toBe('reverse_charge_eu_goods')
    expect(outcome(viaFortnox())).toEqual(outcome(viaChartFile()[0]))
  })

  it('keeps its answer when the user re-points the row and back', () => {
    expect(outcome(viaChartFileThenRepoint())).toEqual(outcome(viaChartFile()[0]))
  })
})

describe('a sales account created at another sats than the source sells at', () => {
  const CREATED = '2026-12-18T15:27:27.946985+00:00'
  const LATER = '2027-03-02T09:12:00.000000+00:00'
  const account = (number: string, rate: number | null, updated_at = CREATED) => ({
    account_number: number, default_vat_treatment: null, default_vat_rate: rate, created_at: CREATED, updated_at,
  }) as never
  // 3001-3004 are created at 25, 12, 6 and 0 % and without a momskod
  // (set_known_default_vat_rate).
  const CHART = [account('3001', 0.25), account('3002', 0.12), account('3003', 0.06), account('3004', 0)]
  const ROWS = [
    mapping('3001', 'Försäljning logi'),
    mapping('3002', 'Försäljning tjänster'),
    // No source code: the name states the sats.
    mapping('3003', 'Försäljning 25 %'),
    mapping('3004', 'Försäljning övrigt'),
  ]
  const EXPECTED = {
    '3001': { treatment: 'reduced_12', rate: 0.12 },
    '3002': { treatment: 'standard_25', rate: 0.25 },
    '3003': { treatment: 'standard_25', rate: 0.25 },
    '3004': { treatment: 'standard_25', rate: 0.25 },
  }
  /** The two orders: the provider's codes first (Fortnox), or a chart file added in the mapping step (Spiris). */
  const viaFortnox = (rows: AccountMapping[], codes: Array<[string, string]>, chart: never[]) =>
    vatReviewToAsk(enrichAccountMappingsWithVat(applySourceVatCodes(rows, new Map(codes), fortnoxVatCodeToTreatment), chart), true)
  const viaChartFile = (rows: AccountMapping[], lines: string[], chart: never[]) =>
    vatReviewToAsk(applySourceChartCsv(enrichAccountMappingsWithVat(rows, chart), spirisChart(...lines), chart).mappings, true)
  /** What the import writes to the kontoplan. */
  const stored = (rows: AccountMapping[]) => Object.fromEntries(buildSIEVatDefaults(rows))
  const isAsked = (row: AccountMapping) => Boolean(row.requiresVatTreatmentReview) && !row.vatTreatmentReviewed

  it('takes the stated momskod with its own sats, in both orders', () => {
    const fortnox = stored(viaFortnox(ROWS, [['3001', 'MP2'], ['3002', 'MP1'], ['3004', 'MP1']], CHART))
    expect(fortnox).toEqual(EXPECTED)
    expect(stored(viaChartFile(
      ROWS,
      ['True;3001;Försäljning logi;05-12%', 'True;3002;Försäljning tjänster;05-25%', 'True;3004;Försäljning övrigt;05-25%'],
      CHART,
    ))).toEqual(EXPECTED)
    // What a verifikat, an article and a webshop order then sell at.
    expect(resolveEffectiveVatRate({
      account_number: '3001',
      account_name: 'Försäljning logi',
      default_vat_treatment: fortnox['3001'].treatment,
      default_vat_rate: fortnox['3001'].rate,
    })).toBe(0.12)
  })

  it('also once the account was renamed or an earlier import wrote its sats back, and asks', () => {
    const rows = viaFortnox(
      [mapping('3001', 'Försäljning logi'), mapping('3003', 'Försäljning 25 %')],
      [['3001', 'MP2']],
      [account('3001', 0.25, LATER), account('3003', 0.06, LATER)],
    )
    expect(rows.map((row) => [row.defaultVatTreatment, row.defaultVatRate, isAsked(row)])).toEqual([
      ['reduced_12', 0.12, true],
      ['standard_25', 0.25, true],
    ])
  })

  it('keeps the sats where no momskod is stated, or one without a sats of its own', () => {
    expect(stored(viaFortnox([mapping('3001', 'Försäljning')], [], CHART))).toEqual({ '3001': { treatment: null, rate: 0.25 } })
    expect(stored(viaFortnox([mapping('3001', 'Försäljning')], [['3001', 'BVMB']], CHART))).toEqual({ '3001': { treatment: 'vmb', rate: 0.25 } })
    expect(stored(viaFortnox([mapping('3001', 'Försäljning VMB')], [], CHART))).toEqual({ '3001': { treatment: 'vmb', rate: 0.25 } })
    // The percent a chart file writes after ruta 07 is not one VMB has, and the row is left without.
    expect(stored(viaChartFile([mapping('3002', 'Försäljning')], ['True;3002;Försäljning;07-25%'], CHART))).toEqual({ '3002': { treatment: 'vmb', rate: null } })
    // The name states a sats for an uttag, which its momskod does not fix.
    expect(stored(viaFortnox([mapping('3001', 'Uttag varor 12 %')], [], CHART))).toEqual({ '3001': { treatment: 'own_use', rate: 0.12 } })
  })

  it('keeps a sats the company chose, in both orders', () => {
    const rows = [mapping('3001', 'Försäljning böcker'), mapping('3041', 'Försäljning 25 %'), mapping('4056', 'Inköp varor EU')]
    // 3041 and 4056 were added with their sats and never changed since.
    const chart = [account('3001', 0.06, LATER), account('3041', 0.12), account('4056', 0.12)]
    const shown = (asked: AccountMapping[]) => asked.map((row) => [row.defaultVatTreatment, row.defaultVatRate])
    const kept = [['reduced_12', 0.06], ['standard_25', 0.12], ['reverse_charge_eu_goods', 0.12]]
    expect(shown(viaFortnox(rows, [['3001', 'MP2'], ['3041', 'MP1'], ['4056', 'IVEU']], chart))).toEqual(kept)
    // The code of the purchase names no sats, another than the company's, or 0 %.
    for (const code of ['20', '20-25%', '20-0%']) {
      expect(shown(viaChartFile(
        rows,
        ['True;3001;Försäljning böcker;05-12%', 'True;3041;Försäljning 25 %;05-25%', `True;4056;Inköp varor EU;${code}`],
        chart,
      )), code).toEqual(kept)
    }
  })

  it('asks where the source\'s momskod says another sats than the company\'s, in both orders', () => {
    // Never changed since they were added, so nothing else would ask.
    const cases: Array<[number: string, name: string, own: number, fortnox: string, file: string, row: [string | null, number, boolean]]> = [
      ['3041', 'Försäljning', 0.12, 'MP1', '05-25%', ['standard_25', 0.12, true]],
      ['3041', 'Försäljning', 0.25, 'OTTU', '41-0%', ['reverse_charge_domestic', 0.25, true]],
      ['3740', 'Öresutjämning', 0, 'MP1', '05-25%', ['standard_25', 0, true]],
      // The supplier charges no moms. The buyer reports it, and never at 0 %.
      ['4056', 'Inköp varor EU', 0, 'IVEU', '20-25%', ['reverse_charge_eu_goods', 0.25, true]],
      ['4056', 'Inköp varor EU', 0.12, 'IVEU', '20', ['reverse_charge_eu_goods', 0.12, false]],
      ['3041', 'Försäljning', 0.12, 'MP2', '05-12%', ['reduced_12', 0.12, false]],
      // VMB says no sats, an uttag not which, and no code no momskod.
      ['3041', 'Försäljning', 0.12, 'BVMB', '07-25%', ['vmb', 0.12, false]],
      ['3401', 'Uttag', 0.12, '', '06', ['own_use', 0.12, false]],
      ['4545', 'Beskattningsunderlag import', 0, '', '50', ['import_goods', 0, false]],
      ['3041', 'Försäljning', 0.12, '', '', [null, 0.12, false]],
    ]
    for (const [number, name, own, fortnox, code, expected] of cases) {
      const chart = [account(number, own)]
      const label = `${number} at ${own}, ${code}`
      const [first] = viaFortnox([mapping(number, name)], [[number, fortnox]], chart)
      expect([first.defaultVatTreatment, first.defaultVatRate, isAsked(first)], label).toEqual(expected)
      const [later] = viaChartFile([mapping(number, name)], ['True;3999;Annat;05-25%', `True;${number};${name};${code}`], chart)
      expect([later.defaultVatTreatment, later.defaultVatRate, isAsked(later)], label).toEqual(expected)
    }
    // Only the chart file states the sats of a purchase.
    const [stated] = viaChartFile([mapping('4056', 'Inköp varor EU')], ['True;4056;Inköp varor EU;20-25%'], [account('4056', 0.12)])
    expect([stated.defaultVatTreatment, stated.defaultVatRate, isAsked(stated)]).toEqual(['reverse_charge_eu_goods', 0.12, true])
    // The account's name counts as the source's momskod does.
    const [named] = viaFortnox([mapping('3041', 'Försäljning 25 %')], [], [account('3041', 0.12)])
    expect([named.defaultVatTreatment, named.defaultVatRate, isAsked(named)]).toEqual(['standard_25', 0.12, true])
  })

  it('replaces the sats of a momskod the company has only with the source\'s momskod, and asks', () => {
    const row = mapping('3041', 'Försäljning')
    const chart = [{ ...(account('3041', 0.06, LATER) as object), default_vat_treatment: 'standard_25' }] as never[]
    for (const [asked] of [viaFortnox([row], [['3041', 'MP2']], chart), viaChartFile([row], ['True;3041;Försäljning;05-12%'], chart)]) {
      expect([asked.defaultVatTreatment, asked.defaultVatRate, isAsked(asked)]).toEqual(['reduced_12', 0.12, true])
    }
    const [vmb] = viaFortnox([row], [['3041', 'BVMB']], chart)
    expect([vmb.defaultVatTreatment, vmb.defaultVatRate, isAsked(vmb)]).toEqual(['vmb', null, true])
    const [agrees] = viaFortnox([row], [['3041', 'MP1']], chart)
    expect([agrees.defaultVatTreatment, agrees.defaultVatRate, isAsked(agrees)]).toEqual(['standard_25', 0.06, false])
  })

  it('reads the sats the accounts came with as the database gives them', () => {
    const dir = join(process.cwd(), 'supabase/migrations')
    const newest = readdirSync(dir).sort().reverse()
      .map((name) => readFileSync(join(dir, name), 'utf8'))
      .find((sql) => sql.includes('FUNCTION public.set_known_default_vat_rate()'))
    const created = Object.fromEntries(
      [...newest!.matchAll(/WHEN '(\d{4})' THEN ([\d.]+)/g)].map(([, number, rate]) => [number, Number(rate)]),
    )
    const numbers = Array.from({ length: 8000 }, (_, i) => String(1000 + i)).filter((number) => createdVatRate(number) !== null)
    expect(Object.fromEntries(numbers.map((number) => [number, createdVatRate(number)]))).toEqual(created)
    const { '3740': rounding, ...sales } = created
    expect(Object.keys(sales)).toEqual(['3001', '3002', '3003', '3004'])
    for (const [number, rate] of Object.entries(sales)) expect(seededVatRate(number), number).toBe(rate)
    // Öresavrundning carries no moms: its 0 % is no starting value.
    expect(rounding).toBe(0)
    expect(seededVatRate('3740')).toBeNull()
  })

  /** An import into a kontoplan that lacks the accounts: it creates each and then writes what its row says. */
  const NEW = ['3001', '3002', '3003', '3004', '3740']

  it('keeps the sats the database creates an account with, where nothing names a momskod', () => {
    const rows = [...NEW.map((number) => mapping(number, 'Konto')), mapping('3041', 'Försäljning')]
    const viaBoth = (chart: never[]) => [
      viaFortnox(rows, [['3041', 'MP2']], chart),
      viaChartFile(rows, ['True;3041;Försäljning;05-12%'], chart),
    ]
    const created = NEW.map((number) => [number, { treatment: null, rate: createdVatRate(number) }])
    for (const asked of viaBoth([])) {
      expect(stored(asked)).toEqual({ ...Object.fromEntries(created), '3041': { treatment: 'reduced_12', rate: 0.12 } })
    }
    // An account the company has keeps what it has there, also none.
    for (const asked of viaBoth(NEW.map((number) => account(number, null, LATER)))) {
      expect(asked.slice(0, NEW.length).map((row) => row.defaultVatRate)).toEqual(NEW.map(() => null))
    }
    // Outside the VAT register the import writes none of them.
    expect(stored(vatReviewToAsk(enrichAccountMappingsWithVat(rows, []), false))).toEqual({})
  })

  it('gives a momskod on such an account its own sats, and VMB none', () => {
    const rows = [mapping('3001', 'Försäljning logi'), mapping('3003', 'Försäljning'), mapping('3740', 'Öresutjämning')]
    const expected = {
      '3001': { treatment: 'reduced_12', rate: 0.12 },
      '3003': { treatment: 'standard_25', rate: 0.25 },
      '3740': { treatment: 'standard_25', rate: 0.25 },
    }
    const asked = viaFortnox(rows, [['3001', 'MP2'], ['3003', 'MP1'], ['3740', 'MP1']], [])
    expect(stored(asked)).toEqual(expected)
    expect(stored(viaChartFile(
      rows, ['True;3001;Försäljning logi;05-12%', 'True;3003;Försäljning;05-25%', 'True;3740;Öresutjämning;05-25%'], [],
    ))).toEqual(expected)
    // Without the momskod the account has the sats it is created with, which nobody chose either.
    expect(asked.map((row) => vatRateForPickedMomskod(row, null))).toEqual([0.25, 0.06, 0])
    const [without] = applyVatTreatmentReview(asked, '3001', null, 0.25, true)
    expect(vatRateForPickedMomskod(without, 'reduced_6')).toBe(0.06)
    // From the source's code, from the name and picked: 12 % on a new 3002 is nobody's.
    const none = { '3002': { treatment: 'vmb', rate: null } }
    expect(stored(viaFortnox([mapping('3002', 'Försäljning')], [['3002', 'BVMB']], []))).toEqual(none)
    expect(stored(viaFortnox([mapping('3002', 'Försäljning VMB')], [], []))).toEqual(none)
    expect(vatRateForPickedMomskod(viaFortnox([mapping('3002', 'Försäljning')], [], [])[0], 'vmb')).toBeNull()
  })
})
