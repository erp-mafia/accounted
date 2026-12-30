import { describe, it, expect } from 'vitest'
import {
  mergeSIEBatchMappings, planSIEBatch, sieBatchIssues, sieBatchNextFileRefusal, sieBatchPreview, sieBatchYearNotCompared, sieBatchYearOpenedOff, type SIEBatchFile,
} from '../sie-batch'
import { openingBalanceNotComparedNotice } from '../sie-continuity'
import type { AccountMapping, ImportPreview, SIEVoucherMonths } from '../types'

function mapping(sourceAccount: string, targetAccount: string, partial: Partial<AccountMapping> = {}): AccountMapping {
  return {
    sourceAccount,
    sourceName: `Konto ${sourceAccount}`,
    targetAccount,
    targetName: targetAccount ? `Konto ${targetAccount}` : '',
    confidence: targetAccount ? 1 : 0,
    matchType: 'exact',
    isOverride: false,
    ...partial,
  }
}

function preview(year: number, partial: Partial<ImportPreview> = {}): ImportPreview {
  return {
    companyName: 'Bolaget AB',
    orgNumber: '556677-8899',
    fiscalYearStart: `${year}-01-01`,
    fiscalYearEnd: `${year}-12-31`,
    accountCount: 3,
    voucherCount: 10,
    transactionLineCount: 30,
    openingBalanceTotal: 1000,
    trialBalance: { totalDebit: 1000, totalCredit: 1000, isBalanced: true },
    mappingStatus: { total: 3, mapped: 3, unmapped: 0, lowConfidence: 0 },
    excludedSystemAccounts: [],
    fiscalYear: { verdict: 'create', replacesEmptyPeriodId: null },
    issues: [],
    ...partial,
  }
}

function file(year: number, partial: Partial<SIEBatchFile> = {}, previewPartial: Partial<ImportPreview> = {}): SIEBatchFile {
  return {
    filename: `bok${year}.se`,
    storagePath: `company/sie/bok${year}.se`,
    preview: preview(year, previewPartial),
    mappings: [mapping('1930', '1930'), mapping('3010', '3010')],
    issues: [],
    existingImportId: null,
    ...partial,
  }
}

describe('planSIEBatch', () => {
  it('books the files by fiscal year, oldest first, whatever order they were picked in', () => {
    const plan = planSIEBatch([file(2024), file(2022), file(2023)])
    expect(plan.refusal).toBeNull()
    expect(plan.ordered.map((f) => f.filename)).toEqual(['bok2022.se', 'bok2023.se', 'bok2024.se'])
  })

  it('orders broken fiscal years by their first day', () => {
    const plan = planSIEBatch([
      file(2023, {}, { fiscalYearStart: '2023-07-01', fiscalYearEnd: '2024-06-30' }),
      file(2022, {}, { fiscalYearStart: '2022-07-01', fiscalYearEnd: '2023-06-30' }),
    ])
    expect(plan.refusal).toBeNull()
    expect(plan.ordered.map((f) => f.preview.fiscalYearStart)).toEqual(['2022-07-01', '2023-07-01'])
  })

  it('refuses a file without a fiscal year', () => {
    const plan = planSIEBatch([file(2022), file(2023, {}, { fiscalYearStart: null })])
    expect(plan.refusal).toEqual({ reason: 'no_fiscal_year', filename: 'bok2023.se' })
  })

  it('refuses two files over the same year', () => {
    const plan = planSIEBatch([file(2023), file(2023, { filename: 'kopia.se' })])
    expect(plan.refusal).toEqual({ reason: 'overlapping_years', filenames: ['bok2023.se', 'kopia.se'] })
  })

  it('refuses overlapping years', () => {
    const plan = planSIEBatch([
      file(2022),
      file(2023, {}, { fiscalYearStart: '2022-07-01', fiscalYearEnd: '2023-06-30' }),
    ])
    expect(plan.refusal).toEqual({ reason: 'overlapping_years', filenames: ['bok2022.se', 'bok2023.se'] })
  })

  it('refuses a year missing between two files: the later one would open without its movements', () => {
    const plan = planSIEBatch([file(2022), file(2024)])
    expect(plan.refusal).toEqual({
      reason: 'missing_year', filenames: ['bok2022.se', 'bok2024.se'], from: '2023-01-01', to: '2023-12-31',
    })
  })

  it('refuses a year that already holds an import: adding to it or replacing it is that file\'s choice', () => {
    const plan = planSIEBatch([file(2022), file(2023, { existingImportId: 'imp-1' })])
    expect(plan.refusal).toEqual({ reason: 'existing_import', filename: 'bok2023.se' })
  })

  it('refuses a year the import would refuse, with the import\'s own sentence', () => {
    const message = 'Räkenskapsåret överlappar ett befintligt år.'
    const plan = planSIEBatch([
      file(2022),
      file(2023, {}, { fiscalYear: { verdict: 'conflict', message, existingPeriod: { id: 'p', name: '2023', periodStart: '2023-01-01', periodEnd: '2023-12-31' } } }),
    ])
    expect(plan.refusal).toEqual({ reason: 'fiscal_year_refused', filename: 'bok2023.se', message })
  })

  it('refuses files of two organisations, and reads one number in its written forms as one', () => {
    expect(planSIEBatch([file(2022), file(2023, {}, { orgNumber: '5566778899' })]).refusal).toBeNull()
    expect(planSIEBatch([file(2022), file(2023, {}, { orgNumber: null })]).refusal).toBeNull()
    expect(planSIEBatch([file(2022), file(2023, {}, { orgNumber: '559900-1122' })]).refusal)
      .toEqual({ reason: 'different_organisations', filenames: ['bok2022.se', 'bok2023.se'] })
  })
})

describe('mergeSIEBatchMappings', () => {
  it('maps each account once, over every file', () => {
    const merged = mergeSIEBatchMappings([
      file(2022, { mappings: [mapping('1930', '1930'), mapping('3010', '3010')] }),
      file(2023, { mappings: [mapping('1930', '1930'), mapping('6110', '6110')] }),
    ])
    expect(merged.map((m) => m.sourceAccount)).toEqual(['1930', '3010', '6110'])
  })

  it('takes the newest file that uses the account, so a year booking on it is not mapped as an unused definition', () => {
    // 9999 is only defined in 2022 (mapped to itself) and carries amounts in
    // 2023 (suggested 2999): mapped to 9999, the 2023 import is refused.
    const merged = mergeSIEBatchMappings([
      file(2022, { mappings: [mapping('1930', '1930'), mapping('9999', '9999')] },
        { unusedOwnAccounts: [{ number: '9999', name: 'Konto 9999' }] }),
      file(2023, { mappings: [mapping('1930', '1930'), mapping('9999', '2999')] }),
      file(2024, { mappings: [mapping('1930', '1930'), mapping('9999', '9999')] },
        { unusedOwnAccounts: [{ number: '9999', name: 'Konto 9999' }] }),
    ])
    expect(merged.find((m) => m.sourceAccount === '9999')?.targetAccount).toBe('2999')
  })

  it('names an account after the newest file, as a run of one-file imports would', () => {
    const merged = mergeSIEBatchMappings([
      file(2022, { mappings: [mapping('3010', '3010', { sourceName: 'Försäljning' })] }),
      file(2023, { mappings: [mapping('3010', '3010', { sourceName: 'Försäljning tjänster' })] }),
    ])
    expect(merged[0].sourceName).toBe('Försäljning tjänster')
  })

  it('gathers what the vouchers of every year show about the account', () => {
    const pair = (vouchers: number, lastAt: number) => ({ legs: ['4535'], offsets: ['4598'], vouchers, lastAt })
    const merged = mergeSIEBatchMappings([
      file(2022, { mappings: [mapping('3001', '3001', { soldWithOutputVat: true }), mapping('4010', '4010', { rcBasisPair: { pairs: [pair(2, 100)] } })] }),
      file(2023, { mappings: [mapping('3001', '3001'), mapping('4010', '4010', { rcBasisPair: { pairs: [pair(3, 200)], ownBasisLastAt: 150 } })] }),
    ])
    expect(merged.find((m) => m.sourceAccount === '3001')?.soldWithOutputVat).toBe(true)
    expect(merged.find((m) => m.sourceAccount === '4010')?.rcBasisPair).toEqual({ pairs: [pair(5, 200)], ownBasisLastAt: 150 })
  })
})

describe('sieBatchPreview', () => {
  it('shows the oldest year with what the batch decides for all', () => {
    const ordered = [
      file(2022, {}, { voucherSeriesInFile: ['A'], voucherCount: 7 }),
      file(2023, {}, { voucherSeriesInFile: ['A', 'I'], voucherCount: 9 }),
    ]
    const mappings = [mapping('1930', '1930'), mapping('3010', '3010'), mapping('6110', '')]
    const merged = sieBatchPreview(ordered, mappings, new Set(['1930']))
    expect(merged.fiscalYearStart).toBe('2022-01-01')
    expect(merged.voucherCount).toBe(7)
    expect(merged.voucherSeriesInFile).toEqual(['A', 'I'])
    expect(merged.mappingStatus).toEqual({ total: 3, mapped: 2, unmapped: 1, lowConfidence: 0 })
    expect(merged.chart).toMatchObject({ toCreate: 1, existing: 1 })
  })

  it('counts the vouchers with rows in other months over every file, since one answer goes to all', () => {
    const months = (voucher: string, counts: Partial<SIEVoucherMonths> = {}): SIEVoucherMonths => ({ vouchers: 2, movable: 2, split: 1, added: 1, kept: 0, outside: 0,
      keptVouchers: [], examples: [voucher, `${voucher}b`].map((name) => ({ voucher: name, date: '2022-05-31', rowDates: ['2022-06-01'] })), ...counts })
    const files = [file(2022), file(2023, {}, { voucherMonths: months('T1') }),
      file(2024, {}, { voucherMonths: months('K1', { vouchers: 3, movable: 0, split: 0, added: 0, kept: 3, outside: 1, keptVouchers: ['K1'] }) })]
    const shown = sieBatchPreview(files, mergeSIEBatchMappings(files), new Set()).voucherMonths!
    expect(shown).toMatchObject({ vouchers: 5, movable: 2, split: 1, added: 1, kept: 3, outside: 1, keptVouchers: ['K1'] })
    expect(shown.examples.map(({ voucher }) => voucher)).toEqual(['T1', 'K1', 'T1b', 'K1b'])
    expect(sieBatchPreview([file(2022), file(2023)], [], new Set()).voucherMonths).toBeUndefined()
  })

  it('leaves out only the accounts no file uses', () => {
    const ordered = [
      file(2022, {}, { unusedAccounts: [{ number: '3010', name: 'Försäljning' }, { number: '6110', name: 'Kontorsmaterial' }] }),
      file(2023, {}, { unusedAccounts: [{ number: '6110', name: 'Kontorsmaterial' }] }),
    ]
    const mappings = [mapping('1930', '1930'), mapping('3010', '3010'), mapping('6110', '6110')]
    const merged = sieBatchPreview(ordered, mappings, new Set())
    expect(merged.unusedAccounts?.map((a) => a.number)).toEqual(['6110'])
    expect(merged.chartUsedOnly).toMatchObject({ toCreate: 2 })
  })

  it('leaves out an account defined unused in one file and absent from another', () => {
    const ordered = [
      file(2022, { mappings: [mapping('1930', '1930'), mapping('6110', '6110')] },
        { unusedAccounts: [{ number: '6110', name: 'Kontorsmaterial' }] }),
      file(2023, { mappings: [mapping('1930', '1930')] }),
    ]
    const merged = sieBatchPreview(ordered, mergeSIEBatchMappings(ordered), new Set())
    expect(merged.unusedAccounts?.map((a) => a.number)).toEqual(['6110'])
  })

  it('asks for the organisation confirmation when any file names another organisation', () => {
    const ordered = [
      file(2022, {}, { orgNumber: null, orgNumberMismatch: false }),
      file(2023, {}, { orgNumber: '559900-1122', orgNumberMismatch: true, companyOrgNumber: '556677-8899' }),
    ]
    const merged = sieBatchPreview(ordered, ordered[0].mappings, new Set())
    expect(merged.orgNumberMismatch).toBe(true)
    expect(merged.orgNumber).toBe('559900-1122')
    expect(merged.companyOrgNumber).toBe('556677-8899')
  })
})

describe('sieBatchPreview missing years', () => {
  const continuity = (missingYears: { from: string; to: string }[]) => ({
    carriedForward: false, differences: [], sourceEdits: [], missingYears, noVouchers: false,
  })

  it('does not call a year missing that a later file brings', () => {
    const ordered = [
      file(2023, {}, { openingBalanceContinuity: continuity([{ from: '2024-01-01', to: '2025-12-31' }]) }),
      file(2024),
      file(2025),
    ]
    const merged = sieBatchPreview(ordered, ordered[0].mappings, new Set())
    expect(merged.openingBalanceContinuity?.missingYears).toEqual([])
  })

  it('still names the part of a gap no file brings', () => {
    const ordered = [
      file(2022, {}, { openingBalanceContinuity: continuity([{ from: '2023-01-01', to: '2025-12-31' }]) }),
      file(2024),
    ]
    const merged = sieBatchPreview(ordered, ordered[0].mappings, new Set())
    expect(merged.openingBalanceContinuity?.missingYears).toEqual([
      { from: '2023-01-01', to: '2023-12-31' },
      { from: '2025-01-01', to: '2025-12-31' },
    ])
  })
})

describe('sieBatchNextFileRefusal', () => {
  const carried = (differences: { account: string; file: number; books: number; difference: number }[]) => ({
    openingBalanceContinuity: { carriedForward: true, differences, sourceEdits: [], missingYears: [], noVouchers: false },
  })
  // The aktiebolag's omföring accounts (resultTransferAccounts).
  const AB = { result: '2099', carry: '2098', retained: '2091' }

  it('lets the next year go when the books carry the file\'s #IB forward', () => {
    expect(sieBatchNextFileRefusal(file(2024, {}, carried([])), AB)).toBeNull()
  })

  it('lets last year\'s result moved off the result account go: the import books that omföring', () => {
    const toCarry = file(2024, {}, carried([
      { account: '2098', file: -5900, books: 0, difference: 5900 },
      { account: '2099', file: 0, books: -5900, difference: -5900 },
    ]))
    const toRetained = file(2024, {}, carried([
      { account: '2091', file: -5900, books: 0, difference: 5900 },
      { account: '2099', file: 0, books: -5900, difference: -5900 },
    ]))
    expect(sieBatchNextFileRefusal(toCarry, AB)).toBeNull()
    expect(sieBatchNextFileRefusal(toRetained, AB)).toBeNull()
  })

  it('stops before a year whose equity moved between accounts the omföring does not move between', () => {
    const reclassified = file(2024, {}, carried([
      { account: '2081', file: 0, books: -1000, difference: -1000 },
      { account: '2091', file: -1000, books: 0, difference: 1000 },
    ]))
    expect(sieBatchNextFileRefusal(reclassified, AB)).toEqual({ reason: 'opening_balance_differs', filename: 'bok2024.se' })
  })

  it('stops before any difference for a form that carries no result on an account of its own', () => {
    const next = file(2024, {}, carried([
      { account: '2098', file: -5900, books: 0, difference: 5900 },
      { account: '2099', file: 0, books: -5900, difference: -5900 },
    ]))
    expect(sieBatchNextFileRefusal(next, null)?.reason).toBe('opening_balance_differs')
    expect(sieBatchNextFileRefusal(file(2024, {}, carried([])), null)).toBeNull()
  })

  it('stops before a year whose opening balance differs outside eget kapital', () => {
    const next = file(2024, {}, carried([{ account: '1930', file: 33400, books: 33000, difference: -400 }]))
    expect(sieBatchNextFileRefusal(next, AB)).toEqual({ reason: 'opening_balance_differs', filename: 'bok2024.se' })
  })

  it('stops before a year whose equity differs in any other way than one move between two accounts', () => {
    const uneven = file(2024, {}, carried([
      { account: '2098', file: -5900, books: 0, difference: 5900 },
      { account: '2099', file: 0, books: -5000, difference: -5000 },
    ]))
    const three = file(2024, {}, carried([
      { account: '2091', file: -1000, books: 0, difference: 1000 },
      { account: '2098', file: -4900, books: 0, difference: 4900 },
      { account: '2099', file: 0, books: -5900, difference: -5900 },
    ]))
    expect(sieBatchNextFileRefusal(uneven, AB)?.reason).toBe('opening_balance_differs')
    expect(sieBatchNextFileRefusal(three, AB)?.reason).toBe('opening_balance_differs')
  })

  it('stops before a year that would book its own #IB instead of opening on the year before', () => {
    // The year before is no longer in the books (undone meanwhile), or was
    // never activity: the file's #IB, an unbalanced one too, would be booked
    // without the review a one-file import gives it.
    const unbalanced = file(2024, {}, {
      trialBalance: { totalDebit: 2000, totalCredit: 1000, isBalanced: false },
      openingBalanceContinuity: { carriedForward: false, differences: [], sourceEdits: [], missingYears: [], noVouchers: false },
    })
    expect(sieBatchNextFileRefusal(unbalanced, AB)).toEqual({ reason: 'not_carried_forward', filename: 'bok2024.se' })
  })

  it('stops before a year whose opening balance could not be compared with the books', () => {
    expect(sieBatchNextFileRefusal(file(2024), AB)).toEqual({ reason: 'not_carried_forward', filename: 'bok2024.se' })
  })

  it('stops before a year that has meanwhile got an import', () => {
    expect(sieBatchNextFileRefusal(file(2024, { existingImportId: 'imp-2' }, carried([])), AB))
      .toEqual({ reason: 'existing_import', filename: 'bok2024.se' })
  })

  it('stops before a year the import now refuses, with the import\'s own sentence', () => {
    const message = 'Räkenskapsåret överlappar ett befintligt år.'
    const next = file(2024, {}, { ...carried([]), fiscalYear: { verdict: 'invalid', message } })
    expect(sieBatchNextFileRefusal(next, AB)).toEqual({ reason: 'fiscal_year_refused', filename: 'bok2024.se', message })
  })
})

describe('sieBatchYearOpenedOff', () => {
  it('stops the run after a year that opened on a difference the import did not resolve', () => {
    const openingBalanceDifferences = [{ account: '2091', file: -1000, books: 0, difference: 1000 }]
    expect(sieBatchYearOpenedOff({ details: { retriedBatches: 0, failedBatches: 0, openingBalanceDifferences } })).toBe(true)
  })

  it('goes on after a year that opened on its file\'s #IB, or whose result move the import booked', () => {
    expect(sieBatchYearOpenedOff({ details: undefined })).toBe(false)
    expect(sieBatchYearOpenedOff({ details: { retriedBatches: 0, failedBatches: 0, openingBalanceDifferences: [] } })).toBe(false)
  })
})

describe('sieBatchYearNotCompared', () => {
  it('stops the run after a year whose opening balance could not be compared with its file\'s', () => {
    expect(sieBatchYearNotCompared({ notices: [openingBalanceNotComparedNotice().notice] })).toBe(true)
    expect(sieBatchYearNotCompared({ notices: [] })).toBe(false)
    expect(sieBatchYearNotCompared({ notices: undefined })).toBe(false)
  })
})

describe('sieBatchIssues', () => {
  it('names the file each warning is in', () => {
    const issues = sieBatchIssues([
      file(2022, { issues: [{ severity: 'warning', line: 4, message: 'Okänd post' }] }),
      file(2023, { issues: [{ severity: 'warning', line: 9, message: 'Tomt konto' }] }),
    ])
    expect(issues.map((i) => i.message)).toEqual(['bok2022.se: Okänd post', 'bok2023.se: Tomt konto'])
  })
})

describe('class 9 over several years', () => {
  const kept = (account: string) => mapping(account, account, { matchType: 'manual', isOverride: true })
  const obs = (account: string) => mapping(account, '2999', { matchType: 'class', confidence: 0.5 })
  const year = (nets: Record<string, number>, opening: string[] = []) =>
    ({ start: null, end: null, vouchers: nets, opening })
  const targets = (files: SIEBatchFile[]) =>
    Object.fromEntries(mergeSIEBatchMappings(files).filter((m) => m.sourceAccount.startsWith('9')).map((m) => [m.sourceAccount, m.targetAccount]))

  it('is kept only when every file can keep it, so no year is booked before one is refused', () => {
    const zero = (y: number) => file(y, { mappings: [kept('9010'), kept('9091')] }, { class9Years: [year({ 9010: 100, 9091: -100 })] })
    const off = file(2023, { mappings: [kept('9010'), kept('9091')] }, { class9Years: [year({ 9010: 100, 9091: -90 })] })
    const opened = file(2023, { mappings: [obs('9010'), obs('9091')] }, { class9Years: [year({ 9010: 100, 9091: -100 }, ['9010'])] })
    expect(targets([zero(2022), off, zero(2024)])).toEqual({ 9010: '9010', 9091: '9091' })
    // The newest file's own mapping keeps them; the year before cannot.
    expect(targets([zero(2022), opened, zero(2024)])).toEqual({ 9010: '2999', 9091: '2999' })
  })

  it('gives the mapping step every file\'s amounts', () => {
    const files = [file(2022, {}, { class9Years: [year({ 9010: 1 })] }), file(2023), file(2024, {}, { class9Years: [year({ 9010: 2 })] })]
    expect(sieBatchPreview(files, mergeSIEBatchMappings(files), new Set()).class9Years?.map((y) => y.vouchers)).toEqual([{ 9010: 1 }, { 9010: 2 }])
  })
})
