/**
 * The migration wizard skipped its mapping page whenever every target was
 * set. Once /sie-data sends class 9 amounts to 2999 OBS-konto (#3312), a
 * fresh company's 9xxx rows are no longer blank, so the wizard would import
 * them onto 2999 without the user ever seeing the suggestion.
 */
import { describe, expect, it } from 'vitest'
import { canSkipMappingStep, registrationDuringMigration, type MappingStepRow } from '../lib/mapping-step'
import { obsAccountsOf, suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { applySourceVatCodes, enrichAccountMappingsWithVat, vatReviewForRegistration, vatReviewToAsk } from '@/lib/import/account-vat-treatment'
import { fortnoxVatCodeToTreatment } from '@/lib/providers/fortnox/vat-codes'
import { getMappingStats } from '@/lib/import/account-mapper'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'

const row = (sourceAccount: string, targetAccount: string, extra: Partial<MappingStepRow> = {}): MappingStepRow => ({
  sourceAccount, targetAccount, matchType: targetAccount ? 'exact' : 'manual', ...extra,
})

describe('canSkipMappingStep', () => {
  it('skips when every target is set and nothing waits for review', () => {
    expect(canSkipMappingStep([row('1930', '1930'), row('3001', '3001')], { unmapped: 0 })).toBe(true)
  })

  it('shows the page for a blank target', () => {
    expect(canSkipMappingStep([row('1930', '1930'), row('4599', '')], { unmapped: 1 })).toBe(false)
  })

  it('shows the page for an unconfirmed VAT treatment, and skips once it is confirmed', () => {
    expect(canSkipMappingStep([row('3001', '3001', { requiresVatTreatmentReview: true })], { unmapped: 0 })).toBe(false)
    expect(canSkipMappingStep([row('3001', '3001', { requiresVatTreatmentReview: true, vatTreatmentReviewed: true })], { unmapped: 0 })).toBe(true)
  })

  it('skips for a company outside the VAT register when only plain momskoder wait for review', () => {
    const sales = {
      sourceAccount: '3001', sourceName: 'Försäljning', targetAccount: '3001', targetName: 'Försäljning',
      confidence: 1, matchType: 'exact' as const, isOverride: false,
      defaultVatTreatment: 'standard_25' as const, defaultVatRate: 0.25,
      vatTreatmentSuggested: true, vatTreatmentReviewed: false, requiresVatTreatmentReview: true,
    }
    expect(canSkipMappingStep(vatReviewForRegistration([sales], true), { unmapped: 0 })).toBe(false)
    expect(canSkipMappingStep(vatReviewForRegistration([sales], false), { unmapped: 0 })).toBe(true)
  })

  it('skips a first move whose momskoder Fortnox states, and shows it on a re-sync over a momskod cleared in the kontoplan', () => {
    const CREATED = '2026-12-18T15:27:27.946985+00:00'
    const seeded = { account_number: '3001', default_vat_treatment: null, default_vat_rate: null, created_at: CREATED, updated_at: CREATED }
    const fetched = applySourceVatCodes(
      [{
        sourceAccount: '3001', sourceName: 'Försäljning', targetAccount: '3001', targetName: 'Försäljning',
        confidence: 1, matchType: 'exact', isOverride: false,
      }],
      new Map([['3001', 'MP1']]),
      fortnoxVatCodeToTreatment,
    )
    const firstMove = enrichAccountMappingsWithVat(fetched, [seeded as never])
    expect(canSkipMappingStep(vatReviewToAsk(firstMove, true), { unmapped: 0 })).toBe(true)
    const resync = enrichAccountMappingsWithVat(fetched, [{ ...seeded, updated_at: '2027-03-02T09:12:00+00:00' } as never])
    expect(canSkipMappingStep(vatReviewToAsk(resync, true), { unmapped: 0 })).toBe(false)
  })

  it('shows the page when the server sent a class 9 account to 2999 OBS-konto', () => {
    expect(canSkipMappingStep([row('1930', '1930'), row('9999', '2999', { matchType: 'class' })], { unmapped: 0 })).toBe(false)
  })

  it('skips when the user already chose 2999 by hand, and when everything is already imported', () => {
    expect(canSkipMappingStep([row('9999', '2999', { matchType: 'manual' })], { unmapped: 0 })).toBe(true)
    expect(canSkipMappingStep([row('9999', '2999', { matchType: 'class' }), row('4599', '')], { unmapped: 1, allImported: true })).toBe(true)
  })

  it('skips repeated VAT review when every source comparison has zero new vouchers', () => {
    const pending=[row('3071','3071',{requiresVatTreatmentReview:true,vatTreatmentReviewed:false})]
    // allImported is false for changed metadata or an existing-voucher review.
    expect(canSkipMappingStep(pending,{unmapped:0,allImported:false,
      fileStatuses:[{delta:{added:0}},{delta:{added:0}}]})).toBe(true)
  })

  it('retains the missing-target gate for a metadata-only comparison', () => {
    expect(canSkipMappingStep([row('4599','')],{unmapped:1,fileStatuses:[{delta:{added:0}}]})).toBe(false)
  })

  it('retains mapping approval when a compared year has new vouchers', () => {
    const pending=[row('3071','3071',{requiresVatTreatmentReview:true})]
    expect(canSkipMappingStep(pending,{unmapped:0,fileStatuses:[{delta:{added:0}},{delta:{added:1}}]})).toBe(false)
  })

  it.each([{fileStatuses:[]},{fileStatuses:[{delta:null}]},{fileStatuses:[{delta:{added:0}},{}]}])('does not treat an absent comparison as no new data: %j',({fileStatuses})=>{
    expect(canSkipMappingStep([row('3071','3071',{requiresVatTreatmentReview:true})],{unmapped:0,fileStatuses})).toBe(false)
  })

  it('shows the page for the /sie-data decision on a fresh company with class 9 amounts', () => {
    // A fresh company: no stored mappings and no 9xxx row in the chart. Before
    // #3312 the 9xxx targets were blank, so the page was shown for them.
    const parsed = parseSIEFile([
      '#SIETYP 4', '#RAR 0 20260101 20261231',
      '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"', '#KONTO 9000 "Tid debet"', '#KONTO 9010 "Tid kredit"',
      '#VER A 1 20260110 "Tidrapport"', '{', '#TRANS 9000 {} 4000', '#TRANS 9010 {} -4000', '}',
      '#VER A 2 20260120 "Försäljning"', '{', '#TRANS 1930 {} 2500', '#TRANS 3001 {} -2500', '}',
    ].join('\n'))
    const { mappings } = suggestSIEMappings(parsed, BAS_REFERENCE)
    const stats = getMappingStats(mappings)
    expect(stats.unmapped).toBe(0)
    expect(mappings.filter((m) => m.targetAccount === '2999').map((m) => m.sourceAccount)).toEqual(['9000', '9010'])
    expect(canSkipMappingStep(mappings, { unmapped: stats.unmapped })).toBe(false)
  })
})

describe('obsAccountsOf coverage for the wizard', () => {
  it('lists only class 9 sources the server sent to 2999, once each and sorted', () => {
    expect(obsAccountsOf([
      row('9999', '2999', { matchType: 'class' }),
      row('9000', '2999', { matchType: 'class' }),
      row('9000', '2999', { matchType: 'class' }),
      // A deliberate choice in a mapping step is not the server's rule.
      row('9010', '2999', { matchType: 'manual' }),
      row('2999', '2999'),
    ])).toEqual(['9000', '9999'])
  })
})

describe('registrationDuringMigration', () => {
  it('trusts the setting once the source system has answered without a VAT number', () => {
    expect(registrationDuringMigration({ vat_number: null }, false)).toBe(false)
    expect(registrationDuringMigration({ vat_number: null }, true)).toBe(true)
    expect(registrationDuringMigration({ vat_number: null }, undefined)).toBeUndefined()
  })

  it('is unknown when the source states a VAT number: the run registers the company with it', () => {
    expect(registrationDuringMigration({ vat_number: 'SE556000000001' }, false)).toBeUndefined()
  })

  it('is unknown when the preview could not read the company information: the run reads it again', () => {
    expect(registrationDuringMigration(null, false)).toBeUndefined()
    expect(registrationDuringMigration(undefined, false)).toBeUndefined()
  })
})
