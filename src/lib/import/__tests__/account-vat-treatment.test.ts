import { describe, expect, it } from 'vitest'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import type { AccountVatTreatment } from '@/lib/vat/account-vat-treatment'
import { fortnoxVatCodeToTreatment } from '@/lib/providers/fortnox/vat-codes'
import { rutorFromTotals } from '@/lib/reports/vat-declaration'
import { dynamicVatAccountsFromRows } from '@/lib/reports/vat-revenue-accounts'
import {
  applySourceVatCodes,
  applyVatTreatmentReview,
  countsRcBasisTwice,
  enrichChangedAccountMappingWithVat,
  enrichAccountMappingsWithVat,
  applyVatTreatmentReviewAll,
  needsMomskodChoice,
  rcBasisPairFindings,
  rcMomskodSetAside,
  vatDecidedInChart,
  vatRateForPickedMomskod,
  vatReviewForRegistration,
  vatReviewToAsk,
} from '../account-vat-treatment'
import { suggestMappings } from '../account-mapper'
import { buildSIEVatDefaults } from '../account-sync'
import { parseSIEFile } from '../sie-parser'
import { prepareSIEPreviewMappings } from '../sie-preview-mappings'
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

describe('enrichAccountMappingsWithVat', () => {
  it('marks label suggestions for user review', () => {
    const [result] = enrichAccountMappingsWithVat(
      [mapping('4056', 'Inköp varor 25% EU')],
      [],
    )
    expect(result).toMatchObject({
      defaultVatTreatment: 'reverse_charge_eu_goods',
      defaultVatRate: 0.25,
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
  })

  it('suggests oss from an OSS label and leaves the BAS 3106 label for review', () => {
    const [oss, b2c] = enrichAccountMappingsWithVat(
      [
        mapping('3111', 'Försäljning enl. OSS (Spanien 21%)'),
        mapping('3106', 'Försäljning varor till annat EU-land, momspliktig'),
      ],
      [],
    )
    expect(oss).toMatchObject({
      defaultVatTreatment: 'oss',
      defaultVatRate: null,
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
    expect(b2c).toMatchObject({
      defaultVatTreatment: null,
      vatTreatmentSuggested: false,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
  })

  it('keeps an existing account treatment without asking again', () => {
    const [result] = enrichAccountMappingsWithVat(
      [mapping('3041', 'Försäljning tjänst 25% sv')],
      [{
        account_number: '3041',
        default_vat_treatment: 'standard_25',
        default_vat_rate: 0.25,
      } as never],
    )
    expect(result).toMatchObject({
      defaultVatTreatment: 'standard_25',
      vatTreatmentSuggested: false,
      vatTreatmentReviewed: true,
      requiresVatTreatmentReview: false,
    })
  })

  it('leaves an account of a VAT registration abroad as it is, whatever the file calls it', () => {
    const [enriched] = enrichAccountMappingsWithVat(
      [mapping('3110', 'Försäljning varor 25% EG')],
      [{ account_number: '3110', default_vat_treatment: 'foreign_registration', default_vat_rate: null } as never],
    )
    expect(enriched).toMatchObject({
      defaultVatTreatment: 'foreign_registration',
      vatTreatmentReviewed: true,
      requiresVatTreatmentReview: false,
    })
    // Nor does the source system's own momskod reopen it, as it does another settled account.
    const settled = { ...enriched!, sourceAccount: '3111', targetAccount: '3111', defaultVatTreatment: 'exempt' as const }
    const [kept, reopened] = applySourceVatCodes(
      [enriched!, settled],
      new Map([['3110', 'MP1'], ['3111', 'MP1']]),
      fortnoxVatCodeToTreatment,
    )
    expect(kept).toMatchObject({ defaultVatTreatment: 'foreign_registration', requiresVatTreatmentReview: false })
    expect(reopened).toMatchObject({ defaultVatTreatment: 'standard_25', requiresVatTreatmentReview: true })
  })

  it('preserves an existing booking rate when suggesting a missing treatment', () => {
    const [result] = enrichAccountMappingsWithVat(
      [mapping('3041', 'Försäljning tjänst 25% sv')],
      [{
        account_number: '3041',
        default_vat_treatment: null,
        default_vat_rate: 0.12,
      } as never],
    )
    expect(result.defaultVatTreatment).toBe('standard_25')
    expect(result.defaultVatRate).toBe(0.12)
  })

  it('requires review for a suggested class 6 service treatment', () => {
    const [result] = enrichAccountMappingsWithVat(
      [mapping('6545', 'Inköp tjänster utanför EU 25%')],
      [],
    )
    expect(result).toMatchObject({
      defaultVatTreatment: 'reverse_charge_non_eu_services',
      requiresVatTreatmentReview: true,
      vatTreatmentReviewed: false,
    })
  })
})

describe('applyVatTreatmentReview', () => {
  it('persists a suggestion only after an explicit row confirmation', () => {
    const mappings = enrichAccountMappingsWithVat([
      mapping('4056', 'Inköp varor 25% EU'),
    ], [])

    expect(mappings[0].vatTreatmentReviewed).toBe(false)
    const reviewed = applyVatTreatmentReview(
      mappings,
      '4056',
      mappings[0].defaultVatTreatment ?? null,
      mappings[0].defaultVatRate ?? null,
      true,
    )
    expect(reviewed[0]).toMatchObject({
      defaultVatTreatment: 'reverse_charge_eu_goods',
      vatTreatmentReviewed: true,
      vatTreatmentSuggested: false,
    })
  })

  it('clears hidden review state on remap and restores it on identity mapping', () => {
    const [suggested] = enrichAccountMappingsWithVat([
      mapping('4056', 'Inköp varor 25% EU'),
    ], [])

    const [remapped] = enrichAccountMappingsWithVat([{
      ...suggested,
      targetAccount: '4010',
      targetName: 'Inköp material',
    }], [])
    expect(remapped).toMatchObject({
      defaultVatTreatment: null,
      requiresVatTreatmentReview: false,
      vatTreatmentReviewed: true,
    })

    const [identity] = enrichAccountMappingsWithVat([{
      ...remapped,
      targetAccount: '4056',
      targetName: 'Inköp varor 25% EU',
    }], [])
    expect(identity).toMatchObject({
      defaultVatTreatment: 'reverse_charge_eu_goods',
      requiresVatTreatmentReview: true,
      vatTreatmentReviewed: false,
    })
  })

  it('preserves another row review when one mapping changes', () => {
    const initial = enrichAccountMappingsWithVat([
      mapping('3041', 'Försäljning tjänst 25% sv'),
      mapping('4056', 'Inköp varor 25% EU'),
    ], [])
    const reviewed = applyVatTreatmentReview(initial, '3041', 'exempt', 0, true)
    const remapped = enrichChangedAccountMappingWithVat(
      reviewed.map((item) => item.sourceAccount === '4056'
        ? { ...item, targetAccount: '4010', targetName: 'Inköp material' }
        : item),
      '4056',
      [],
    )

    expect(remapped[0]).toMatchObject({
      defaultVatTreatment: 'exempt',
      defaultVatRate: 0,
      vatTreatmentReviewed: true,
    })
  })
})

describe('vatRateForPickedMomskod', () => {
  type InChart = { rate: number | null; momskod?: AccountVatTreatment }
  /** A row of the mapping step: the kontoplan's pair on the account, if it has one, and the source's code. */
  const shown = (account: string, inChart?: InChart, code?: string, name = 'Försäljning') =>
    enrichAccountMappingsWithVat(
      applySourceVatCodes([mapping(account, name)], new Map(code ? [[account, code]] : []), fortnoxVatCodeToTreatment),
      inChart ? [{ account_number: account, default_vat_rate: inChart.rate, default_vat_treatment: inChart.momskod ?? null }] as never[] : [],
    )[0]
  const answer = (row: AccountMapping, momskod: AccountVatTreatment | null, rate: number | null) =>
    applyVatTreatmentReview([row], row.sourceAccount, momskod, rate, true)[0]
  /** The user sets the sats alone, or confirms the row as it is. */
  const withRate = (row: AccountMapping, rate: number | null) => answer(row, row.defaultVatTreatment ?? null, rate)
  const confirmed = (row: AccountMapping) => withRate(row, row.defaultVatRate ?? null)
  /** The row's sats after the user picked these momskoder in turn. */
  const after = (start: AccountMapping, ...picks: Array<AccountVatTreatment | null>) =>
    picks.reduce((row, momskod) => answer(row, momskod, vatRateForPickedMomskod(row, momskod)), start).defaultVatRate

  it('is the momskod\'s own, whatever was picked before, where nobody chose the kontoplan\'s', () => {
    for (const row of [shown('3001', { rate: 0.25 }), shown('3041', { rate: 0.25, momskod: 'standard_25' }), shown('3041')]) {
      expect(after(row, 'reduced_12')).toBe(0.12)
      expect(after(row, 'reduced_12', 'standard_25')).toBe(0.25)
      expect(after(row, 'reduced_12', null, 'standard_25')).toBe(0.25)
      // 0 % left behind would sell without moms.
      expect(after(row, 'export_goods', 'standard_25')).toBe(0.25)
    }
    expect(after(confirmed(shown('3001', { rate: 0.25 }, 'MP2')), 'standard_25')).toBe(0.25)
    // The name states the sats that a reverse-charge momskod does not.
    expect(after(shown('4516', undefined, undefined, 'Inköp varor EU 12%'), 'reverse_charge_eu_services', 'reverse_charge_eu_goods')).toBe(0.12)
  })

  it('is the kontoplan\'s again with no momskod, and with one without a sats of its own', () => {
    expect(after(shown('3001', { rate: 0.25 }), 'reduced_12', null)).toBe(0.25)
    expect(after(shown('3001', { rate: 0.25 }, 'MP2'), null)).toBe(0.25)
    expect(after(shown('3001', { rate: 0.25 }, 'MP2'), 'reduced_6', null)).toBe(0.25)
    expect(after(shown('3041', { rate: 0.25, momskod: 'standard_25' }, 'MP2'), null)).toBe(0.25)
    // Förenklad vinstmarginalbeskattning reads the sats of a VMB account.
    expect(after(shown('3041', { rate: 0.25, momskod: 'standard_25' }), 'reduced_12', 'vmb')).toBe(0.25)
    expect(after(shown('4056', { rate: 0.25, momskod: 'reverse_charge_eu_goods' }), 'triangulation_eu_goods', null)).toBe(0.25)
    // The kontoplan has none: the row keeps the one it shows.
    expect(after(shown('3041'), 'reduced_12', null)).toBe(0.12)
    // But never one that an earlier momskod brought, beside a momskod.
    expect(after(shown('3211', undefined, undefined, 'Försäljning begagnat'), 'reduced_12', 'vmb')).toBeNull()
    expect(after(shown('3041'), 'standard_25', 'oss')).toBeNull()
    expect(after(shown('3001', { rate: 0.25 }), 'vmb')).toBe(0.25)
  })

  it('stays the one the company or the user chose', () => {
    expect(after(shown('3041', { rate: 0.12 }), 'reduced_12', 'standard_25')).toBe(0.12)
    expect(after(shown('3740', { rate: 0 }), 'exempt', 'standard_25', null)).toBe(0)
    expect(after(shown('4056', { rate: 0.12 }), 'reverse_charge_eu_goods')).toBe(0.12)
    // 0 % says that the supplier charges no moms. The buyer never reports at it.
    expect(after(shown('4056', { rate: 0 }, undefined, 'Inköp'), 'reverse_charge_eu_goods')).toBe(0.25)
    expect(after(withRate(shown('3001', { rate: 0.25 }), 0.06), 'reduced_12', 'reduced_6', 'standard_25')).toBe(0.06)
    // Set to none, there is only that left to stand, beside a momskod that has none either.
    const without = withRate(shown('3001', { rate: 0.25 }, 'MP2'), null)
    expect(after(without, 'standard_25', 'reduced_12')).toBe(0.12)
    expect(after(without, null)).toBeNull()
    expect(after(without, 'vmb')).toBeNull()
    expect(after(without, 'vmb', null)).toBeNull()
  })

  it('is the momskod\'s own after a confirm that chose no sats', () => {
    // The source's momskod replaced the company's, and its sats with it.
    const replaced = shown('3041', { rate: 0.06, momskod: 'standard_25' }, 'MP2')
    expect([replaced.defaultVatTreatment, replaced.defaultVatRate]).toEqual(['reduced_12', 0.12])
    expect(after(confirmed(replaced), 'standard_25')).toBe(0.25)
    // The company's 0 % gave way to the buyer's own moms.
    expect(after(confirmed(shown('4056', { rate: 0 }, 'IVEU')), 'triangulation_eu_goods')).toBe(0)
    // The name states another sats than the momskod has.
    const letting = shown('3911', undefined, undefined, 'Uthyrning lokal frivillig 12 %')
    expect([letting.defaultVatTreatment, letting.defaultVatRate]).toEqual(['rental_voluntary', 0.12])
    expect(after(confirmed(letting), 'standard_25')).toBe(0.25)
    // 25 % on 3001 is the one it was created with, also beside another momskod.
    expect(after(shown('3001', { rate: 0.25, momskod: 'reduced_12' }), 'reduced_6')).toBe(0.06)
  })

  it('stays the one the user set on a row shown without its suggestion, outside the VAT register', () => {
    /** Each answer is given on the row as the step shows it, and changes the stored one. */
    const outside = (stored: AccountMapping, ...answers: Array<{ rate: number } | { momskod: AccountVatTreatment | null }>) =>
      answers.reduce((row, given) => {
        const [step] = vatReviewToAsk([row], false)
        const momskod = 'momskod' in given ? given.momskod : step.defaultVatTreatment ?? null
        const rate = 'rate' in given ? given.rate : vatRateForPickedMomskod(step, given.momskod)
        return applyVatTreatmentReview([row], row.sourceAccount, momskod, rate, false)[0]
      }, stored).defaultVatRate
    const suggested = shown('3041', undefined, undefined, 'Försäljning 25 %')
    expect(vatReviewToAsk([suggested], false)[0].defaultVatTreatment).toBeNull()
    expect(outside(suggested, { rate: 0.12 }, { momskod: 'standard_25' })).toBe(0.12)
    expect(outside(suggested, { rate: 0.25 }, { momskod: 'reduced_12' })).toBe(0.25)
    expect(outside(suggested, { momskod: 'reduced_12' }, { momskod: 'standard_25' })).toBe(0.25)
    // The company's own is not shown there either, and comes back with no momskod or VMB.
    expect(outside(shown('3041', { rate: 0.06 }, 'MP1'), { momskod: 'vmb' })).toBe(0.06)
    expect(outside(shown('3041', { rate: 0.06 }, 'MP1'), { momskod: 'standard_25' }, { momskod: 'reduced_12' })).toBe(0.12)
    expect(outside(shown('3041', { rate: 0.06 }, 'MP1'), { momskod: 'standard_25' }, { momskod: null })).toBe(0.06)
  })

  it('leaves with a suggested momskod that is replaced, also where the company\'s stood beside it', () => {
    const row = shown('3041', { rate: 0.06 }, 'MP2')
    expect([row.defaultVatTreatment, row.defaultVatRate]).toEqual(['reduced_12', 0.06])
    expect(after(row, 'standard_25')).toBe(0.25)
    expect(after(row, 'standard_25', 'reduced_12')).toBe(0.12)
    expect(after(row, 'standard_25', null)).toBe(0.06)
    expect(after(row, null, 'standard_25')).toBe(0.06)
    expect(after(confirmed(row), 'standard_25')).toBe(0.06)
  })
})

describe('applyVatTreatmentReviewAll', () => {
  it('marks every unreviewed row reviewed and keeps its suggested default', () => {
    const mappings = [
      {
        sourceAccount: '3001', sourceName: 'Försäljning', targetAccount: '3001', targetName: 'Försäljning',
        confidence: 1, matchType: 'exact', isOverride: false,
        defaultVatTreatment: 'sales_25', defaultVatRate: 25,
        vatTreatmentSuggested: true, vatTreatmentReviewed: false, requiresVatTreatmentReview: true,
      },
      {
        sourceAccount: '4010', sourceName: 'Inköp', targetAccount: '4010', targetName: 'Inköp',
        confidence: 1, matchType: 'exact', isOverride: false,
        defaultVatTreatment: null, defaultVatRate: null,
        vatTreatmentSuggested: false, vatTreatmentReviewed: false, requiresVatTreatmentReview: true,
      },
      {
        sourceAccount: '1930', sourceName: 'Bank', targetAccount: '1930', targetName: 'Bank',
        confidence: 1, matchType: 'exact', isOverride: false,
        defaultVatTreatment: null, defaultVatRate: null,
        vatTreatmentSuggested: false, vatTreatmentReviewed: true, requiresVatTreatmentReview: false,
      },
    ] as never[]

    const result = applyVatTreatmentReviewAll(mappings)

    // Both review rows confirmed in one action, defaults untouched.
    expect(result[0]).toMatchObject({ vatTreatmentReviewed: true, defaultVatTreatment: 'sales_25', defaultVatRate: 25 })
    expect(result[1]).toMatchObject({ vatTreatmentReviewed: true, defaultVatTreatment: null })
    // Already-reviewed rows pass through by reference.
    expect(result[2]).toBe(mappings[2])
    // No row is left gating the wizard's Continue button.
    expect(result.filter((m: { requiresVatTreatmentReview?: boolean; vatTreatmentReviewed?: boolean }) =>
      m.requiresVatTreatmentReview && !m.vatTreatmentReviewed
    )).toHaveLength(0)
  })
})

describe('a sales account the file books with moms and no label names a sats for', () => {
  const file = [
    '#SIETYP 4', '#RAR 0 20260101 20261231',
    '#KONTO 1510 "Kundfordringar"', '#KONTO 2611 "Utgående moms 25 %"', '#KONTO 2614 "Utgående moms omvänd"',
    '#KONTO 3001 "Försäljning"', '#KONTO 3005 "Konsultarvode"', '#KONTO 3041 "Abonnemang"',
    '#KONTO 3052 "Försäljning varor 25 %"', '#KONTO 3740 "Öresutjämning"', '#KONTO 3990 "Övriga intäkter"',
    '#KONTO 4010 "Inköp"',
    // An invoice on accounts with and without a sats in the name, rounded.
    '#VER F 1 20260110 "Faktura"', '{', '#TRANS 1510 {} 5000', '#TRANS 3001 {} -1000', '#TRANS 3005 {} -1000',
    '#TRANS 3052 {} -1999.60', '#TRANS 2611 {} -1000', '#TRANS 3740 {} -0.40', '}',
    // A credit note: the same sale, the other way round.
    '#VER F 2 20260115 "Kredit"', '{', '#TRANS 1510 {} -125', '#TRANS 3041 {} 100', '#TRANS 2611 {} 25', '}',
    // No utgående moms on this income.
    '#VER F 3 20260120 "Bidrag"', '{', '#TRANS 1510 {} 300', '#TRANS 3990 {} -300', '}',
  ].join('\n')
  const rows = (chart: Parameters<typeof enrichAccountMappingsWithVat>[1] = []) => {
    const parsed = parseSIEFile(file)
    return enrichAccountMappingsWithVat(
      prepareSIEPreviewMappings(parsed, suggestMappings(parsed.accounts, chart)).mappings,
      chart,
    )
  }
  const waiting = (mappings: AccountMapping[]) =>
    mappings.filter((m) => m.requiresVatTreatmentReview && !m.vatTreatmentReviewed).map((m) => m.sourceAccount)

  it('stays in review after the bulk confirm, which settles every other row', () => {
    const confirmed = applyVatTreatmentReviewAll(rows())
    expect(waiting(confirmed)).toEqual(['3005', '3041'])
    // Nothing of them reaches the chart as a reviewed "ingen momskod".
    const defaults = buildSIEVatDefaults(confirmed)
    expect(defaults.has('3005')).toBe(false)
    expect(defaults.has('3041')).toBe(false)
    expect(defaults.get('3052')).toEqual({ treatment: 'standard_25', rate: 0.25 })
    // Booked without moms, or read by the declaration without a momskod.
    expect(defaults.get('3990')).toEqual({ treatment: null, rate: null })
    expect(defaults.has('3001')).toBe(true)
    expect(defaults.has('3740')).toBe(true)
  })

  it.each([
    ['a rent without moms beside a taxed sale', ['3001 {} -1000', '3911 {} -10000', '2611 {} -250'], []],
    ['a gain on sold equipment, whose moms is on the whole price', ['3973 {} -16000', '1220 {} -40000', '2611 {} -14000'], []],
    ['a discount that lowers the taxed sale', ['3041 {} -1000', '3730 {} 100', '2611 {} -225'], ['3041', '3730']],
    ['a sale at two momssatser', ['3005 {} -1000', '3041 {} -500', '2611 {} -250', '2621 {} -60'], ['3005', '3041']],
    ['an exempt sale in the same voucher', ['3005 {} -1000', '3041 {} -500', '2611 {} -250'], []],
  ])('is an account of a sale taxed in full: %s', (_, lines, expected) => {
    const accounts = new Set(lines.map((line) => line.slice(0, 4)))
    const parsed = parseSIEFile([
      '#SIETYP 4', '#RAR 0 20260101 20261231', '#KONTO 1510 "Kundfordringar"',
      ...[...accounts].map((number) => `#KONTO ${number} "Konto ${number}"`),
      '#VER F 1 20260110 "Verifikat"', '{',
      `#TRANS 1510 {} ${-lines.reduce((sum, line) => sum + Number(line.split(' ').at(-1)), 0)}`,
      ...lines.map((line) => `#TRANS ${line}`), '}',
    ].join('\n'))
    const { mappings } = prepareSIEPreviewMappings(parsed, suggestMappings(parsed.accounts, []))
    expect(mappings.filter((m) => m.soldWithOutputVat).map((m) => m.sourceAccount).sort()).toEqual(expected)
  })

  it('is settled by the answer on its row, a deliberate "ingen momskod" included', () => {
    const confirmed = applyVatTreatmentReviewAll(rows())
    const answered = applyVatTreatmentReview(
      applyVatTreatmentReview(confirmed, '3005', 'standard_25', 0.25, true), '3041', null, null, true)
    expect(waiting(answered)).toEqual([])
    expect(buildSIEVatDefaults(answered).get('3005')).toEqual({ treatment: 'standard_25', rate: 0.25 })
    expect(buildSIEVatDefaults(answered).get('3041')).toEqual({ treatment: null, rate: null })
  })

  it('needs no choice where the kontoplan already has a momskod or a momssats, or the row points elsewhere', () => {
    const account = (number: string, over: object) => ({ account_number: number, account_name: number, ...over })
    const chart = [
      account('3005', { default_vat_treatment: 'exempt', default_vat_rate: 0 }),
      account('3041', { default_vat_treatment: null, default_vat_rate: 0.25 }),
    ] as unknown as Parameters<typeof enrichAccountMappingsWithVat>[1]
    expect(waiting(applyVatTreatmentReviewAll(rows(chart)))).toEqual([])
    const [row] = rows().filter((m) => m.sourceAccount === '3005')
    expect(needsMomskodChoice(row)).toBe(true)
    expect(needsMomskodChoice({ ...row, targetAccount: '3001' })).toBe(false)
  })
})

describe('applySourceVatCodes (#2585)', () => {
  const translate = (code: string, accountNumber: string) =>
    code === 'MP1' && accountNumber.startsWith('3') ? ('standard_25' as const)
    : code === 'IVEU' && !accountNumber.startsWith('3') ? ('reverse_charge_eu_goods' as const)
    : null

  it('prefills a translated source code as a suggestion that still needs the confirm', () => {
    // Reviewed rows are written onto existing chart accounts and let the
    // wizard skip the mapping step, so a code the user has not seen must
    // arrive unreviewed, exactly like a label suggestion.
    const [sales, purchase] = applySourceVatCodes(
      [mapping('3041', 'Försäljn tjänst 25% sv'), mapping('4056', 'Inköp varor EU')],
      new Map([['3041', 'MP1'], ['4056', 'IVEU']]),
      translate,
    )
    expect(sales).toMatchObject({
      providerVatCode: 'MP1',
      providerVatTreatment: 'standard_25',
      defaultVatTreatment: 'standard_25',
      defaultVatRate: 0.25,
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
    expect(purchase).toMatchObject({
      providerVatCode: 'IVEU',
      providerVatTreatment: 'reverse_charge_eu_goods',
      defaultVatTreatment: 'reverse_charge_eu_goods',
      defaultVatRate: 0.25,
      vatTreatmentReviewed: false,
    })
  })

  it('takes the acquisition rate from the label on a reverse-charge purchase account', () => {
    // Fortnox 4516/4517 carry the same IVEU code as 4515; only the label
    // says 12% or 6%. A flat 25% would register the account under the wrong
    // rate bucket and flag every correct voucher as an rc-basis gap.
    const [twelve, six, plain] = applySourceVatCodes(
      [
        mapping('4516', 'Inköp av varor från annat EU-land, 12%'),
        mapping('4517', 'Inköp av varor från annat EU-land, 6%'),
        mapping('4515', 'Inköp av varor från annat EU-land'),
      ],
      new Map([['4516', 'IVEU'], ['4517', 'IVEU'], ['4515', 'IVEU']]),
      translate,
    )
    expect(twelve.defaultVatRate).toBe(0.12)
    expect(six.defaultVatRate).toBe(0.06)
    expect(plain.defaultVatRate).toBe(0.25)
    // The same rows keep their rate through the mapping-step enrichment.
    const [e12, e6] = enrichAccountMappingsWithVat([twelve, six], [])
    expect(e12.defaultVatRate).toBe(0.12)
    expect(e6.defaultVatRate).toBe(0.06)
  })

  it('keeps an untranslated code visible without deciding the treatment', () => {
    const [result] = applySourceVatCodes(
      [mapping('3001', 'Uttag')],
      new Map([['3001', 'UT']]),
      translate,
    )
    expect(result.providerVatCode).toBe('UT')
    expect(result.providerVatTreatment).toBeNull()
    expect(result.defaultVatTreatment).toBeUndefined()
  })

  it('leaves remapped accounts, other classes and accounts without a code alone', () => {
    const remapped = { ...mapping('3041', 'Försäljning'), targetAccount: '3010', targetName: 'Försäljning' }
    const [asset, moms, noCode, moved] = applySourceVatCodes(
      [mapping('1930', 'Bank'), mapping('2611', 'Utgående moms'), mapping('3041', 'Försäljning'), remapped],
      new Map([['1930', 'MP1'], ['2611', 'U1'], ['3010', 'MP1']]),
      translate,
    )
    for (const row of [asset, moms, noCode, moved]) {
      expect(row.providerVatCode).toBeUndefined()
      expect(row.providerVatTreatment).toBeUndefined()
      expect(row.defaultVatTreatment).toBeUndefined()
    }
  })

  it('is suggested by the mapping-step enrichment ahead of the label', () => {
    // The label alone would say standard_25 for this account; the source
    // system says it is momsfri, and its configuration is what gets
    // suggested. Still unreviewed: the user confirms it like any suggestion.
    const [prefilled] = applySourceVatCodes(
      [mapping('3041', 'Försäljning tjänster 25%')],
      new Map([['3041', 'MF']]),
      () => 'exempt',
    )
    const [enriched] = enrichAccountMappingsWithVat([prefilled], [])
    expect(enriched).toMatchObject({
      providerVatCode: 'MF',
      providerVatTreatment: 'exempt',
      defaultVatTreatment: 'exempt',
      defaultVatRate: 0,
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
  })

  it('yields to a treatment the company already set on the account while the code agrees', () => {
    const chart = [{
      account_number: '3041',
      default_vat_treatment: 'standard_25',
      default_vat_rate: 0.25,
    } as never]
    const [prefilled] = applySourceVatCodes(
      [mapping('3041', 'Försäljning')],
      new Map([['3041', 'MP1']]),
      () => 'standard_25',
    )
    expect(enrichAccountMappingsWithVat([prefilled], chart)[0]).toMatchObject({
      defaultVatTreatment: 'standard_25',
      defaultVatRate: 0.25,
      providerVatCode: 'MP1',
      vatTreatmentReviewed: true,
      requiresVatTreatmentReview: false,
    })
  })

  it('puts the row back in review when the code names another treatment than the company set', () => {
    const [prefilled] = applySourceVatCodes(
      [mapping('3041', 'Försäljning')],
      new Map([['3041', 'MF']]),
      () => 'exempt',
    )
    const [enriched] = enrichAccountMappingsWithVat([prefilled], [{
      account_number: '3041',
      default_vat_treatment: 'standard_25',
      default_vat_rate: 0.25,
    } as never])
    expect(enriched).toMatchObject({
      defaultVatTreatment: 'exempt',
      defaultVatRate: 0,
      providerVatCode: 'MF',
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
  })

  it('does not write over a treatment the company cleared: a re-sync still asks', () => {
    // The account exists in the chart with default_vat_treatment NULL (the
    // user set "Använd BAS-standard" after the first migration). The
    // provider code comes back as a suggestion, so nothing is persisted on
    // the existing account until the user confirms the row again.
    const [prefilled] = applySourceVatCodes(
      [mapping('3041', 'Försäljning')],
      new Map([['3041', 'MP1']]),
      () => 'standard_25',
    )
    const [enriched] = enrichAccountMappingsWithVat([prefilled], [{
      account_number: '3041',
      default_vat_treatment: null,
      default_vat_rate: null,
    } as never])
    expect(enriched).toMatchObject({
      defaultVatTreatment: 'standard_25',
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
  })

  it('survives a remap and back: the provider suggestion is derived again on identity', () => {
    const [prefilled] = applySourceVatCodes(
      [mapping('4056', 'Inköp varor EU')],
      new Map([['4056', 'MF']]),
      () => 'exempt',
    )
    const [remapped] = enrichAccountMappingsWithVat([{
      ...prefilled, targetAccount: '4010', targetName: 'Inköp material',
    }], [])
    expect(remapped).toMatchObject({ defaultVatTreatment: null, vatTreatmentReviewed: true })

    const [back] = enrichAccountMappingsWithVat([{
      ...remapped, targetAccount: '4056', targetName: 'Inköp varor EU',
    }], [])
    expect(back).toMatchObject({
      providerVatCode: 'MF',
      defaultVatTreatment: 'exempt',
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
    })
  })

  it('still label-suggests an account whose code could not be translated', () => {
    const [prefilled] = applySourceVatCodes(
      [mapping('4056', 'Inköp varor 25% EU')],
      new Map([['4056', 'XYZ']]),
      () => null,
    )
    const [enriched] = enrichAccountMappingsWithVat([prefilled], [])
    expect(enriched).toMatchObject({
      providerVatCode: 'XYZ',
      providerVatTreatment: null,
      defaultVatTreatment: 'reverse_charge_eu_goods',
      vatTreatmentSuggested: true,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: true,
    })
  })
})

describe('a reverse-charge basis the file books on a separate pair (crm#1096)', () => {
  const MARCH = new Date(2026, 2, 1).getTime()
  const JUNE = new Date(2026, 5, 1).getTime()
  /** A cost account 8 vouchers book beside a pair, the file ending on the pair unless `latest` is false. */
  const beside = (account: string, name: string, latest = true, pair: [string, string] = ['4535', '4599']): AccountMapping => ({
    ...mapping(account, name),
    rcBasisPair: {
      pairs: [{ legs: [pair[0]], offsets: [pair[1]], vouchers: 8, lastAt: MARCH }],
      ...(latest ? {} : { ownBasisLastAt: JUNE }),
    },
  })
  const findingOf = (rows: AccountMapping[], account: string) => rcBasisPairFindings(rows).get(account)
  const withoutMomskod = {
    defaultVatTreatment: null,
    vatTreatmentSuggested: false,
    vatTreatmentReviewed: false,
    requiresVatTreatmentReview: true,
  }

  it('does not prefill a source reverse-charge code on a cost account the file ends up booking beside a pair', () => {
    const [prefilled] = applySourceVatCodes(
      [beside('5420', 'Programvaror')],
      new Map([['5420', 'ITEU']]),
      fortnoxVatCodeToTreatment,
    )
    expect(prefilled).toMatchObject({
      providerVatCode: 'ITEU',
      providerVatTreatment: 'reverse_charge_eu_services',
      ...withoutMomskod,
      defaultVatRate: null,
    })
    // The mapping step's own enrichment, which runs on the fetched rows, agrees.
    const [enriched] = enrichAccountMappingsWithVat([prefilled], [])
    expect(enriched).toMatchObject({ ...withoutMomskod, defaultVatRate: null })
    expect(rcMomskodSetAside(enriched, findingOf([enriched], '5420'))).toBe('reverse_charge_eu_services')
  })

  it('keeps the code as the suggestion where the file ends on the account carrying its own basis', () => {
    const [prefilled] = applySourceVatCodes(
      [beside('5420', 'Programvaror', false)],
      new Map([['5420', 'ITEU']]),
      fortnoxVatCodeToTreatment,
    )
    expect(prefilled).toMatchObject({
      defaultVatTreatment: 'reverse_charge_eu_services',
      vatTreatmentSuggested: true,
      requiresVatTreatmentReview: true,
    })
    // Nothing was set aside; the row warns about the 8 vouchers instead.
    const finding = findingOf([prefilled], '5420')
    expect(rcMomskodSetAside(prefilled, finding)).toBeNull()
    expect(countsRcBasisTwice('5420', prefilled.defaultVatTreatment, finding)).toBe(true)
  })

  it('does not prefill the label suggestion either, and leaves a non-reverse-charge one alone', () => {
    const rows = enrichAccountMappingsWithVat(
      [beside('6545', 'Inköp tjänster utanför EU 25%'), beside('4056', 'Inköp varor trepartshandel')],
      [],
    )
    const [service, triangulation] = rows
    expect(service).toMatchObject({ ...withoutMomskod, defaultVatRate: null })
    expect(rcMomskodSetAside(service, findingOf(rows, '6545'))).toBe('reverse_charge_non_eu_services')
    expect(triangulation).toMatchObject({ defaultVatTreatment: 'triangulation_eu_goods', vatTreatmentSuggested: true })
    expect(rcMomskodSetAside(triangulation, findingOf(rows, '4056'))).toBeNull()
  })

  it('keeps the momskod where the leg beside the account reports its basis elsewhere or nowhere', () => {
    // 6540 beside the group account 4500, which no box reads; 4051 beside an
    // import's 4545 (ruta 50). Either momskod is the only report of the basis.
    const rows = [
      beside('6540', 'IT-tjänster', true, ['4500', '4598']),
      mapping('4500', 'Övriga momsrelaterade inköp'),
      beside('4051', 'Inköp varor EU 25%', true, ['4545', '4599']),
      mapping('4545', 'Beskattningsunderlag import 25%'),
    ]
    const coded = applySourceVatCodes(rows, new Map([['6540', 'ITEU']]), fortnoxVatCodeToTreatment)
    expect(coded[0]).toMatchObject({ defaultVatTreatment: 'reverse_charge_eu_services', vatTreatmentSuggested: true })
    const [service, , goods, importBasis] = enrichAccountMappingsWithVat(coded, [])
    expect(service).toMatchObject({ defaultVatTreatment: 'reverse_charge_eu_services', defaultVatRate: 0.25 })
    expect(goods).toMatchObject({ defaultVatTreatment: 'reverse_charge_eu_goods', defaultVatRate: 0.25 })
    expect(importBasis).toMatchObject({ defaultVatTreatment: 'import_goods' })
    expect(rcBasisPairFindings([service, goods, importBasis]).size).toBe(0)
  })

  it('rules the momskod out beside a leg of the chart\'s own that gets a reverse-charge momskod itself', () => {
    const cost = beside('5460', 'Inköp varor EU', true, ['4505', '4599'])
    // From the leg's label, from its source code, from the kontoplan.
    const byLabel = enrichAccountMappingsWithVat([cost, mapping('4505', 'Inköp varor från annat EU-land 25%')], [])
    expect(byLabel[0]).toMatchObject(withoutMomskod)
    expect(byLabel[1]).toMatchObject({ defaultVatTreatment: 'reverse_charge_eu_goods' })
    const byCode = applySourceVatCodes(
      [cost, mapping('4505', 'Underlag')],
      new Map([['5460', 'IVEU'], ['4505', 'IVEU']]),
      fortnoxVatCodeToTreatment,
    )
    expect(byCode[0]).toMatchObject({ providerVatTreatment: 'reverse_charge_eu_goods', ...withoutMomskod })
    const chart = [{ account_number: '4505', default_vat_treatment: 'reverse_charge_eu_goods', default_vat_rate: 0.25 } as never]
    expect(enrichAccountMappingsWithVat([cost, mapping('4505', 'Underlag')], chart)[0]).toMatchObject(withoutMomskod)
    // A leg with no momskod reports nothing, so the cost account's stays.
    expect(enrichAccountMappingsWithVat([cost, mapping('4505', 'Underlag')], [])[0])
      .toMatchObject({ defaultVatTreatment: 'reverse_charge_eu_goods', vatTreatmentSuggested: true })
    // One row re-enriched after a remap still sees the leg's row.
    expect(enrichChangedAccountMappingWithVat(byLabel, '5460', [])[0]).toMatchObject(withoutMomskod)
  })

  it('leaves a reverse-charge momskod the chart already has in place, with the warning', () => {
    // Accounted's own bookings on such an account report their basis through
    // this momskod alone, and the file may be an older year.
    const chart = [{
      account_number: '5420',
      default_vat_treatment: 'reverse_charge_eu_services',
      default_vat_rate: 0.25,
    } as never]
    const settled = {
      defaultVatTreatment: 'reverse_charge_eu_services',
      defaultVatRate: 0.25,
      vatTreatmentReviewed: true,
      requiresVatTreatmentReview: false,
    }
    for (const latest of [true, false]) {
      const rows = enrichAccountMappingsWithVat([beside('5420', 'Programvaror', latest)], chart)
      expect(rows[0]).toMatchObject(settled)
      expect(countsRcBasisTwice('5420', rows[0].defaultVatTreatment, findingOf(rows, '5420'))).toBe(true)
      // "Bekräfta alla föreslagna" then writes nothing new onto the kontoplan.
      expect(buildSIEVatDefaults(applyVatTreatmentReviewAll(rows)).get('5420'))
        .toEqual({ treatment: 'reverse_charge_eu_services', rate: 0.25 })
    }
    // A chart file's code that the vouchers rule out says nothing usable: the
    // row records it and keeps the kontoplan's answer, still settled.
    const [coded] = applySourceVatCodes(
      enrichAccountMappingsWithVat([beside('5420', 'Programvaror')], chart),
      new Map([['5420', 'ITGLOB']]),
      fortnoxVatCodeToTreatment,
    )
    expect(coded).toMatchObject({
      ...settled,
      providerVatCode: 'ITGLOB',
      providerVatTreatment: 'reverse_charge_non_eu_services',
    })
  })

  it('lets the user set it by hand, and countsRcBasisTwice still says what it costs', () => {
    const rows = applyVatTreatmentReview([beside('5420', 'Programvaror')], '5420', 'reverse_charge_eu_services', 0.25, true)
    const [row] = rows
    const finding = findingOf(rows, '5420')
    expect(row).toMatchObject({ defaultVatTreatment: 'reverse_charge_eu_services', vatTreatmentReviewed: true })
    expect(countsRcBasisTwice('5420', row.defaultVatTreatment, finding)).toBe(true)
    expect(countsRcBasisTwice('5420', 'triangulation_eu_goods', finding)).toBe(false)
    expect(countsRcBasisTwice('5420', null, finding)).toBe(false)
    expect(countsRcBasisTwice('5420', 'reverse_charge_eu_services', findingOf([mapping('5420', 'Programvaror')], '5420')))
      .toBe(false)
  })

  it('from file to chart: no reverse-charge momskod beside a pair that reports, the code everywhere else', () => {
    const sie = [
      '#SIETYP 4', '#RAR 0 20260101 20261231',
      '#KONTO 1930 "Bank"', '#KONTO 2614 "Utgående moms omvänd skattskyldighet"', '#KONTO 2645 "Beräknad ingående moms"',
      '#KONTO 4500 "Övriga momsrelaterade inköp"', '#KONTO 4535 "Inköp tjänster EU 25%"',
      '#KONTO 4598 "Justering omvänd moms"', '#KONTO 4599 "Justering omvänd moms"',
      '#KONTO 5420 "Programvaror"', '#KONTO 6540 "IT-tjänster"', '#KONTO 6550 "Konsultarvoden"',
      '#VER A 1 20260129 "Inköp"', '{',
      '#TRANS 1930 {} -100', '#TRANS 5420 {} 100', '#TRANS 4535 {} 100', '#TRANS 4599 {} -100',
      '#TRANS 2645 {} 25', '#TRANS 2614 {} -25', '}',
      '#VER A 2 20260205 "Inköp"', '{',
      '#TRANS 1930 {} -200', '#TRANS 6540 {} 200', '#TRANS 2645 {} 50', '#TRANS 2614 {} -50', '}',
      // The pair's leg is the group account 4500: only the momskod reports ruta 21.
      '#VER A 3 20260210 "Inköp"', '{',
      '#TRANS 1930 {} -1000', '#TRANS 6550 {} 1000', '#TRANS 4500 {} 1000', '#TRANS 4598 {} -1000',
      '#TRANS 2645 {} 250', '#TRANS 2614 {} -250', '}',
    ].join('\n')
    const parsed = parseSIEFile(sie)
    const { mappings } = prepareSIEPreviewMappings(parsed, suggestMappings(parsed.accounts, BAS_REFERENCE))
    const coded = applySourceVatCodes(
      mappings,
      new Map([['5420', 'ITEU'], ['6540', 'ITGLOB'], ['6550', 'ITEU']]),
      fortnoxVatCodeToTreatment,
    )
    // "Bekräfta alla föreslagna", then what the import writes onto the chart.
    const defaults = buildSIEVatDefaults(applyVatTreatmentReviewAll(enrichAccountMappingsWithVat(coded, [])))
    expect(defaults.get('5420')).toEqual({ treatment: null, rate: null })
    expect(defaults.get('6540')).toEqual({ treatment: 'reverse_charge_non_eu_services', rate: 0.25 })
    expect(defaults.get('6550')).toEqual({ treatment: 'reverse_charge_eu_services', rate: 0.25 })
  })

  it('from file to declaration: a contra account with its name misspelled leaves ruta 50 to the import basis', () => {
    // One contra account, 4549, for an import's basis (4545) and an EU
    // purchase's (4515). With a momskod of its own it took both out of ruta 50.
    const parsed = parseSIEFile([
      '#SIETYP 4', '#RAR 0 20260101 20261231',
      '#KONTO 1930 "Bank"', '#KONTO 2614 "Utgående moms omvänd skattskyldighet"',
      '#KONTO 2615 "Utgående moms import av varor"', '#KONTO 2645 "Beräknad ingående moms"',
      '#KONTO 4011 "Varuinköp"', '#KONTO 4515 "Inköp av varor från annat EU-land, 25 %"',
      '#KONTO 4545 "Import av varor, 25 % moms"', '#KONTO 4549 "Mottkonto beskattningsunderlag import"',
      '#VER A 1 20260304 "Import"', '{',
      '#TRANS 1930 {} -300', '#TRANS 4011 {} 300', '#TRANS 4545 {} 4000', '#TRANS 4549 {} -4000',
      '#TRANS 2615 {} -1000', '#TRANS 2645 {} 1000', '}',
      '#VER A 2 20260324 "Inköp EU"', '{',
      '#TRANS 1930 {} -8000', '#TRANS 4011 {} 8000', '#TRANS 4515 {} 8000', '#TRANS 4549 {} -8000',
      '#TRANS 2614 {} -2000', '#TRANS 2645 {} 2000', '}',
    ].join('\n'))
    const { mappings } = prepareSIEPreviewMappings(parsed, suggestMappings(parsed.accounts, BAS_REFERENCE))
    const defaults = buildSIEVatDefaults(applyVatTreatmentReviewAll(enrichAccountMappingsWithVat(mappings, [])))
    const totals = new Map<string, { debit: number; credit: number }>()
    for (const { account, amount } of parsed.vouchers.flatMap((voucher) => voucher.lines)) {
      const total = totals.get(account) ?? { debit: 0, credit: 0 }
      totals.set(account, amount > 0
        ? { ...total, debit: total.debit + amount }
        : { ...total, credit: total.credit - amount })
    }
    const rutor = rutorFromTotals(totals, dynamicVatAccountsFromRows(parsed.accounts.map(({ number, name }) => ({
      account_number: number,
      account_name: name,
      account_class: Number(number.charAt(0)),
      default_vat_rate: defaults.get(number)?.rate ?? null,
      default_vat_treatment: defaults.get(number)?.treatment ?? null,
    }))))
    expect(rutor).toMatchObject({ ruta20: 8000, ruta30: 2000, ruta50: 4000, ruta60: 1000, ruta48: 3000, ruta49: 0 })
  })
})

describe('vatReviewForRegistration', () => {
  const awaiting = (rows: AccountMapping[]) =>
    rows.filter((row) => row.requiresVatTreatmentReview && !row.vatTreatmentReviewed).map((row) => row.sourceAccount)
  // A chart from a system that puts a momskod on every account, whoever the company is.
  const chart = () => enrichAccountMappingsWithVat(
    applySourceVatCodes(
      [
        mapping('3010', 'Medlemsavgifter'),
        mapping('3001', 'Försäljning varor'),
        mapping('3004', 'Försäljning momsfri'),
        mapping('4010', 'Inköp material'),
        mapping('4535', 'Inköp tjänster EU 25%'),
        mapping('5420', 'Programvaror'),
      ],
      new Map([['3001', 'MP1'], ['3004', 'MF'], ['5420', 'ITEU']]),
      fortnoxVatCodeToTreatment,
    ),
    [],
  )

  it('asks a registered company, and one whose setting is unknown, as before', () => {
    const rows = chart()
    expect(awaiting(rows)).toEqual(['3010', '3001', '3004', '4010', '4535', '5420'])
    for (const registered of [true, null, undefined]) {
      expect(vatReviewForRegistration(rows, registered)).toBe(rows)
    }
  })

  it('asks a company outside the VAT register only about the momskoder its registration does not settle', () => {
    const rows = vatReviewForRegistration(chart(), false)
    expect(awaiting(rows)).toEqual(['3004', '4535', '5420'])
    expect(rows[1]).toMatchObject({
      defaultVatTreatment: null,
      vatTreatmentSuggested: false,
      vatTreatmentReviewed: false,
      requiresVatTreatmentReview: false,
    })
  })

  it('writes nothing onto the kontoplan for a row nobody was asked about, also after the bulk confirm', () => {
    const confirmed = applyVatTreatmentReviewAll(chart(), false)
    const defaults = buildSIEVatDefaults(vatReviewForRegistration(confirmed, false))
    expect([...defaults.keys()]).toEqual(['3004', '4535', '5420'])
    // Momsfri survives: without it the account's number would read it into ruta 05 after a registration.
    expect(defaults.get('3004')).toMatchObject({ treatment: 'exempt' })
  })

  it('asks about the rows it left out when the company turns out to be registered after the bulk confirm', () => {
    const confirmed = applyVatTreatmentReviewAll(chart(), false)
    const rows = vatReviewForRegistration(confirmed, true)
    expect(awaiting(rows)).toEqual(['3010', '3001', '4010'])
    expect(rows[1]).toMatchObject({ defaultVatTreatment: 'standard_25', vatTreatmentSuggested: true })
  })

  it('still asks where the file books the account with utgående moms: the file contradicts the setting', () => {
    const rows = vatReviewForRegistration(
      enrichAccountMappingsWithVat([{ ...mapping('3001', 'Försäljning varor'), soldWithOutputVat: true }], []),
      false,
    )
    expect(awaiting(rows)).toEqual(['3001'])
  })

  it('keeps a momskod the user set by hand', () => {
    const [, answered] = vatReviewForRegistration(
      applyVatTreatmentReview(chart(), '3001', 'standard_25', 0.25, false),
      false,
    )
    expect(answered).toMatchObject({ defaultVatTreatment: 'standard_25', vatTreatmentReviewed: true })
  })
})

describe('vatDecidedInChart', () => {
  const CREATED = '2026-12-18T15:27:27.946985+00:00'
  const account = (over: object) =>
    ({ default_vat_treatment: null, created_at: CREATED, updated_at: CREATED, ...over }) as never

  it('holds no answer for an account the chart lacks or one nobody changed since it was created', () => {
    expect(vatDecidedInChart(undefined)).toBe(false)
    expect(vatDecidedInChart(account({}))).toBe(false)
  })

  it('holds one where the account carries a momskod or was changed after it was created', () => {
    expect(vatDecidedInChart(account({ default_vat_treatment: 'standard_25' }))).toBe(true)
    expect(vatDecidedInChart(account({ updated_at: '2026-12-19T08:00:00.000000+00:00' }))).toBe(true)
  })

  it('counts an account read without its timestamps as decided', () => {
    expect(vatDecidedInChart({ default_vat_treatment: null } as never)).toBe(true)
  })
})

describe('vatReviewToAsk', () => {
  const CREATED = '2026-12-18T15:27:27.946985+00:00'
  const LATER = '2027-03-02T09:12:00.000000+00:00'
  /** A chart account the company never changed since it was created, e.g. a seeded one. */
  const untouched = (number: string) =>
    ({ account_number: number, default_vat_treatment: null, default_vat_rate: null, created_at: CREATED, updated_at: CREATED }) as never
  const asked = (rows: AccountMapping[]) =>
    rows.filter((row) => row.requiresVatTreatmentReview && !row.vatTreatmentReviewed).map((row) => row.sourceAccount)
  // A first move from Fortnox: a momskod on most accounts, the seeded 3001 and 4010 already in the chart.
  const firstMove = (chart: Parameters<typeof enrichAccountMappingsWithVat>[1] = [untouched('3001'), untouched('4010')]) =>
    enrichAccountMappingsWithVat(
      applySourceVatCodes(
        [
          mapping('3001', 'Försäljning varor 25%'),
          mapping('3004', 'Försäljning momsfri'),
          mapping('3305', 'Försäljning tjänster EU'),
          mapping('3990', 'Övriga intäkter'),
          mapping('4010', 'Inköp material'),
          mapping('5420', 'Programvaror'),
        ],
        new Map([['3001', 'MP1'], ['3004', 'MF'], ['5420', 'ITEU']]),
        fortnoxVatCodeToTreatment,
      ),
      chart,
    )

  it('takes the momskoder of a first move without a question, and they reach the kontoplan', () => {
    const rows = vatReviewToAsk(firstMove(), true)
    expect(asked(rows)).toEqual([])
    const defaults = buildSIEVatDefaults(rows)
    expect(defaults.get('3001')).toEqual({ treatment: 'standard_25', rate: 0.25 })
    expect(defaults.get('3004')).toEqual({ treatment: 'exempt', rate: 0 })
    // From the account name, where the source code says nothing.
    expect(defaults.get('3305')).toMatchObject({ treatment: 'reverse_charge_eu_services' })
    expect(defaults.get('5420')).toMatchObject({ treatment: 'reverse_charge_eu_services' })
    // Nothing names one and the file sells nothing on them with moms: none.
    expect(defaults.get('3990')).toEqual({ treatment: null, rate: null })
    expect(defaults.get('4010')).toEqual({ treatment: null, rate: null })
  })

  it('leaves the rows as stored suggestions, so a later source chart and a user\'s answer still reach them', () => {
    const stored = firstMove()
    vatReviewToAsk(stored, true)
    expect(asked(stored)).toEqual(['3001', '3004', '3305', '3990', '4010', '5420'])
    expect(stored[0]).toMatchObject({ vatTreatmentSuggested: true, vatDecidedInChart: false })
  })

  it('still asks on a re-sync about a momskod the company cleared in the kontoplan', () => {
    const cleared = { ...(untouched('3001') as object), updated_at: LATER } as never
    expect(asked(vatReviewToAsk(firstMove([cleared, untouched('4010')]), true))).toEqual(['3001'])
  })

  it('still asks where the source code names another momskod than the chart', () => {
    const chart = [{ ...(untouched('3004') as object), default_vat_treatment: 'standard_25', default_vat_rate: 0.25 } as never]
    expect(asked(vatReviewToAsk(firstMove(chart), true))).toEqual(['3004'])
  })

  it('asks about a row it has no chart reading for', () => {
    const [row] = applySourceVatCodes([mapping('3001', 'Försäljning')], new Map([['3001', 'MP1']]), fortnoxVatCodeToTreatment)
    expect(asked(vatReviewToAsk([row], true))).toEqual(['3001'])
  })

  it('still asks about a source code it could not read on an account no BAS number routes, not on one it does', () => {
    const rows = enrichAccountMappingsWithVat(
      applySourceVatCodes(
        [mapping('3110', 'Försäljning övrigt'), mapping('4545', 'Import varor')],
        new Map([['3110', 'X9'], ['4545', 'X9']]),
        () => null,
      ),
      [],
    )
    expect(asked(vatReviewToAsk(rows, true))).toEqual(['3110'])
  })

  it('still asks about a sales account the file books with moms that nothing names a momskod for', () => {
    const rows = enrichAccountMappingsWithVat([{ ...mapping('3005', 'Konsultarvode'), soldWithOutputVat: true }], [])
    expect(asked(vatReviewToAsk(rows, true))).toEqual(['3005'])
  })

  it('still asks about a reverse-charge momskod a basis pair beside the account rules out', () => {
    const [row] = enrichAccountMappingsWithVat(
      applySourceVatCodes(
        [{
          ...mapping('5420', 'Programvaror'),
          rcBasisPair: { pairs: [{ legs: ['4535'], offsets: ['4599'], vouchers: 8, lastAt: new Date(2026, 2, 1).getTime() }] },
        }],
        new Map([['5420', 'ITEU']]),
        fortnoxVatCodeToTreatment,
      ),
      [],
    )
    expect(asked(vatReviewToAsk([row], true))).toEqual(['5420'])
  })

  it('takes for a company outside the VAT register only what its registration does not settle, and asks where the file sells with moms', () => {
    const rows = vatReviewToAsk(
      [...firstMove(), ...enrichAccountMappingsWithVat([{ ...mapping('3052', 'Försäljning varor 25 %'), soldWithOutputVat: true }], [])],
      false,
    )
    expect(asked(rows)).toEqual(['3052'])
    const defaults = buildSIEVatDefaults(rows)
    // The rate-bearing ones write nothing (vatReviewForRegistration); momsfri and reverse charge do.
    expect(defaults.has('3001')).toBe(false)
    expect(defaults.get('3004')).toEqual({ treatment: 'exempt', rate: 0 })
    expect(defaults.get('5420')).toMatchObject({ treatment: 'reverse_charge_eu_services' })
  })
})
