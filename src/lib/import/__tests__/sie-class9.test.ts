/**
 * Class 9 (internredovisning) kept through an SIE import (sie-class9.ts): the
 * accounts a person maps to class 9 stay there, line for line, whether they
 * net to zero over the fiscal year or not. The file below has what an internal ledger
 * looks like in a source system: verifikat with lines on both 9xxx and
 * classes 1-8, whose class 9 lines cancel out over the year and not inside
 * each verifikat.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { SIEJobMappingsSchema } from '@/lib/api/schemas'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { computedResult } from '@/lib/reports/computed-result'
import { class9Warning } from '@/lib/reports/declaration-tie'
import type { TrialBalanceRow } from '@/types'
import { applyMappingOverride } from '../account-mapper'
import { class9AsTheYear, class9KeepRefusal, class9KeepRefusalSentence, class9MovementsOf, class9OffZero, class9OffZeroNoticeOf,
  class9YearOf } from '../sie-class9'
import { prepareSIEVouchers } from '../sie-import'
import { prepareSIEJob } from '../sie-job-preparation'
import type { SIEJob, SIEPreparedEntry } from '../sie-job-contract'
import { SIEJobValidationError, validateSIEJobInput, validateSIEReportingMappings } from '../sie-jobs'
import { SIEDatasetTally } from '../sie-dataset'
import { parseSIEFile } from '../sie-parser'
import { suggestSIEMappings } from '../sie-preview-mappings'
import type { AccountMapping, SIEAccountMappingRecord } from '../types'

const OPTIONS = { filename: 'ledger.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }

const HEAD = [
  '#FLAGGA 0', '#SIETYP 4', '#DIM 6 "Projekt"', '#OBJEKT 6 "P1" "Projekt A"', '#OBJEKT 6 "P2" "Projekt B"',
  '#KONTO 1930 "Bank"', '#KONTO 2081 "Aktiekapital"', '#KONTO 3001 "Försäljning"', '#KONTO 4010 "Material"',
  '#KONTO 9010 "Maskintid"', '#KONTO 9091 "Motkonto maskintid"',
]
const YEAR = '#RAR 0 20250101 20251231'
const OPENING = ['#IB 0 1930 5000.00', '#IB 0 2081 -5000.00']
// 9010 +700 -200 +100, 9091 -600: zero for the year, in no verifikat but D 3.
const VOUCHERS = [
  '#VER A 31 20250210 "Material och maskintid"', '{',
  '#TRANS 4010 {6 "P1"} 1000.00', '#TRANS 9010 {6 "P1"} 700.00', '#TRANS 1930 {} -1700.00', '}',
  '#VER B 7 20250630 "Faktura"', '{', '#TRANS 1930 {} 4200.00', '#TRANS 3001 {6 "P2"} -4000.00', '#TRANS 9010 {6 "P2"} -200.00', '}',
  '#VER D 3 20250930 "Omföring maskintid"', '{', '#TRANS 9010 {6 "P2"} 100.00', '#TRANS 9091 {6 "P2"} -100.00', '}',
  '#VER A 32 20251231 "Fördelning"', '{', '#TRANS 1930 {} 500.00', '#TRANS 9091 {6 "P1"} -500.00', '}',
]
const RESULT = ['#RES 0 3001 -4000.00', '#RES 0 4010 1000.00', '#RES 0 9010 600.00', '#RES 0 9091 -600.00']
const file = (...parts: string[][]) => parts.flat().join('\n')
const ZERO_YEAR = file([YEAR], HEAD, OPENING, VOUCHERS, RESULT)
/** The same year with 250 kr more on 9010 than its motkonto took. */
const NON_ZERO_YEAR = file([YEAR], HEAD, OPENING, VOUCHERS,
  ['#VER A 33 20251231 "Ofördelat"', '{', '#TRANS 9010 {} 250.00', '#TRANS 1930 {} -250.00', '}'])

const suggested = (source: string, stored?: SIEAccountMappingRecord[]) =>
  suggestSIEMappings(parseSIEFile(source), BAS_REFERENCE, stored).mappings
const target = (mappings: readonly AccountMapping[], account: string) =>
  mappings.find((m) => m.sourceAccount === account)?.targetAccount
/** What the mapping step hands over when the person picks the accounts' own numbers. */
const chosenByHand = (mappings: AccountMapping[], accounts = ['9010', '9091']) =>
  accounts.reduce((rows, account) => applyMappingOverride(rows, account, account, 'Eget konto'), mappings)
const stored = (rows: AccountMapping[]): SIEAccountMappingRecord[] => rows.map((m) => ({
  id: m.sourceAccount, user_id: 'user-1', source_account: m.sourceAccount, source_name: m.sourceName,
  target_account: m.targetAccount, confidence: m.confidence, match_type: m.matchType, created_at: '', updated_at: '',
}))
const submit = (source: string, mappings: AccountMapping[], options: Partial<typeof OPTIONS> = {}) =>
  validateSIEJobInput(source, parseSIEFile(source), SIEJobMappingsSchema.parse(mappings), { ...OPTIONS, ...options })
function refused(run: () => void): SIEJobValidationError {
  try { run() } catch (error) {
    expect(error).toBeInstanceOf(SIEJobValidationError)
    return error as SIEJobValidationError
  }
  throw new Error('not refused')
}

describe('class 9 chosen in the account mapping', () => {
  it('is still suggested on 2999', () => {
    const mappings = suggested(ZERO_YEAR)
    expect([target(mappings, '9010'), target(mappings, '9091')]).toEqual(['2999', '2999'])
  })

  it('is kept line for line, with project, series and number, when the year nets to zero', () => {
    const mappings = chosenByHand(suggested(ZERO_YEAR))
    expect(() => submit(ZERO_YEAR, mappings)).not.toThrow()

    const accountMap = new Map(mappings.map((m) => [m.sourceAccount, m.targetAccount]))
    const accountIds = new Map([...new Set(accountMap.values())].map((n) => [n, `acc-${n}`]))
    const { preparedEntries, skippedDetails } = prepareSIEVouchers(parseSIEFile(ZERO_YEAR), accountMap, 'B', 'import-1',
      { startOrdinal: 0, hasCurrentYearIb: true, accountIds })
    expect(skippedDetails).toEqual([])
    const internal = preparedEntries.flatMap((entry) => entry.lines
      .filter((line) => line.account_number.startsWith('9'))
      .map((line) => [`${entry.sourceSeries}${entry.sourceNumber}`, line.account_number, line.debit_amount - line.credit_amount, line.dimensions]))
    expect(internal).toEqual([
      ['A31', '9010', 700, { '6': 'P1' }],
      ['B7', '9010', -200, { '6': 'P2' }],
      ['D3', '9010', 100, { '6': 'P2' }],
      ['D3', '9091', -100, { '6': 'P2' }],
      ['A32', '9091', -500, { '6': 'P1' }],
    ])

    // The reports read the year right: the result is classes 3-8 alone, and
    // the declaration has nothing to say about class 9.
    const net = new Map<string, number>([['1930', 5000], ['2081', -5000]])
    for (const line of preparedEntries.flatMap((entry) => entry.lines)) {
      net.set(line.account_number, (net.get(line.account_number) ?? 0) + line.debit_amount - line.credit_amount)
    }
    const rows = [...net].map(([account_number, balance]) => ({
      account_number, account_name: account_number, account_class: Number(account_number[0]),
      closing_debit: Math.max(balance, 0), closing_credit: Math.max(-balance, 0),
    })) as TrialBalanceRow[]
    expect(computedResult(rows)).toBe(3000)
    expect(computedResult(rows)).toBe(computedResult(rows.filter((row) => row.account_class !== 9)))
    expect(class9Warning(rows)).toBeNull()
  })

  it('is kept in a year that does not net to zero, and 2999 still takes it when nobody chose', () => {
    const mappings = chosenByHand(suggested(NON_ZERO_YEAR))
    expect(() => submit(NON_ZERO_YEAR, mappings)).not.toThrow()
    expect(() => submit(NON_ZERO_YEAR, suggested(NON_ZERO_YEAR))).not.toThrow()

    // What the mapping step says it leaves: the year and the amount.
    const years = [ZERO_YEAR, NON_ZERO_YEAR].map((source) => class9YearOf(parseSIEFile(source))!)
    expect(class9OffZero(mappings, years)).toEqual([{ year: years[1], net: 250 }])
    expect(class9OffZero(suggested(NON_ZERO_YEAR), years)).toEqual([])

    // And what a dry run says, in the words of the import itself.
    const notice = (source: string, rows: AccountMapping[]) => class9OffZeroNoticeOf(parseSIEFile(source), rows)
    expect(notice(NON_ZERO_YEAR, mappings)).toMatch(/^Klass 9 är inte noll för räkenskapsåret: kontona har tillsammans saldot 250,00\skr\./)
    expect(notice(NON_ZERO_YEAR, suggested(NON_ZERO_YEAR))).toBeNull()
    expect(notice(ZERO_YEAR, mappings)).toBeNull()
  })

  it.each([
    ['that nets to zero', ZERO_YEAR, 600],
    ['that does not', NON_ZERO_YEAR, 850],
  ])('refuses half a pair in a year %s: the file has no such amount on class 9', (_year, source, net) => {
    const error = refused(() => submit(source, chosenByHand(suggested(source), ['9010'])))
    expect(error.code).toBe('SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS')
    expect(error.details).toEqual({ account_numbers: ['9010'], class_9: { reason: 'partial', net } })
    expect(error.message).toMatch(new RegExp(`Målkonto 9010 har saldot ${net},00\\skr`))
    expect(error.message).toContain('Låt alla konton i klass 9 behålla sina nummer, eller välj 2999 OBS-konto')
  })

  it('takes a part that nets to zero on its own, with an OBS posting beside it on 2999', () => {
    const source = file([YEAR], HEAD, ['#KONTO 9999 "OBS-konto"'], OPENING, VOUCHERS,
      ['#VER A 33 20251231 "Okänd"', '{', '#TRANS 9999 {} 250.00', '#TRANS 1930 {} -250.00', '}'])
    const mappings = chosenByHand(suggested(source))
    expect(target(mappings, '9999')).toBe('2999')
    expect(() => submit(source, mappings)).not.toThrow()
  })

  it('never takes an account of another class, though the two cancel out', () => {
    const source = file([YEAR], HEAD, [
      '#VER A 1 20250210 "Material"', '{', '#TRANS 4010 {} 1000.00', '#TRANS 1930 {} -1000.00', '}',
      '#VER A 2 20250211 "Faktura"', '{', '#TRANS 1930 {} 1000.00', '#TRANS 3001 {} -1000.00', '}'])
    const mappings = suggested(source).map((m) => (
      m.sourceAccount === '4010' ? { ...m, targetAccount: '9010' } : m.sourceAccount === '3001' ? { ...m, targetAccount: '9091' } : m))
    const error = refused(() => submit(source, mappings))
    expect(error.details).toEqual({ account_numbers: ['9010', '9091'] })
    expect(error.message).toContain('Koppla konton med belopp till konton 1000-8999')
  })

  it('is judged on the öre the import books, which rounds without the sign', () => {
    const source = file([YEAR], HEAD, ['#VER A 1 20250210 "Maskintid"', '{', '#TRANS 9010 {} 10.005', '#TRANS 9091 {} -10.005', '}'])
    expect(() => submit(source, chosenByHand(suggested(source)))).not.toThrow()
  })

  it('is refused on an opening balance, unless the opening balances are not imported', () => {
    const source = file([YEAR], HEAD, OPENING, ['#IB 0 9010 300.00', '#IB 0 9091 0.00'], VOUCHERS)
    const mappings = chosenByHand(suggested(source))
    const error = refused(() => submit(source, mappings))
    // Named: the one that has it.
    expect(error.details).toEqual({ account_numbers: ['9010'], class_9: { reason: 'opening_balance', accounts: ['9010'] } })
    expect(error.message).toContain('Målkonto 9010 har ingående balans i SIE-filen')
    expect(() => submit(source, mappings, { importOpeningBalances: false })).not.toThrow()
  })

  it('never takes class 0', () => {
    const mappings = suggested(ZERO_YEAR).map((m) => (m.sourceAccount === '9010' ? { ...m, targetAccount: '0910' } : m))
    expect(refused(() => submit(ZERO_YEAR, mappings)).details).toEqual({ account_numbers: ['0910'] })
  })
})

describe('class 9 chosen in an earlier import', () => {
  const earlier = stored(chosenByHand(suggested(ZERO_YEAR)))

  it('is remembered, for a year that nets to zero and for one that does not', () => {
    for (const source of [ZERO_YEAR, NON_ZERO_YEAR]) {
      const kept = suggested(source, earlier)
      expect([target(kept, '9010'), target(kept, '9091')]).toEqual(['9010', '9091'])
      expect(() => submit(source, kept)).not.toThrow()
    }
  })

  it('gives way to 2999 when the file books on a class 9 account the choice did not cover', () => {
    const only9010 = earlier.filter((row) => row.source_account !== '9091')
    const mappings = suggested(ZERO_YEAR, only9010)
    expect([target(mappings, '9010'), target(mappings, '9091')]).toEqual(['2999', '2999'])
  })

  it('is not read out of a mapping nobody chose', () => {
    // An unused definition the import kept under its number is stored 'manual'
    // with confidence 0; a row of the company's chart as 'exact' (#3312).
    for (const [match_type, confidence] of [['manual', 0], ['exact', 1]] as const) {
      const mappings = suggested(ZERO_YEAR, earlier.map((row) => ({ ...row, match_type, confidence })))
      expect([target(mappings, '9010'), target(mappings, '9091')]).toEqual(['2999', '2999'])
    }
  })

  it('needs every year of a dataset to take it, not their sum', () => {
    const other = file(['#RAR 0 20260101 20261231'], HEAD, ['#KONTO 9300 "Lokalyta"'],
      ['#VER A 1 20261231 "Yta"', '{', '#TRANS 9010 {} 40.00', '#TRANS 9300 {} -40.00', '}'])
    const decide = (sources: string[]) => {
      const dataset = new SIEDatasetTally()
      for (const source of sources) dataset.add(parseSIEFile(source))
      return suggestSIEMappings(dataset.merged(), BAS_REFERENCE, earlier, undefined, dataset.usage, dataset.class9Years).mappings
    }
    expect(target(decide([ZERO_YEAR, NON_ZERO_YEAR.replaceAll('2025', '2026')]), '9010')).toBe('9010')
    expect(target(decide([ZERO_YEAR, other]), '9010')).toBe('2999')
  })
})

it('does not judge class 9 on one group of the year\'s verifikat', () => {
  const parsed = parseSIEFile(file([YEAR], HEAD, OPENING, ['#IB 0 9010 300.00'], VOUCHERS))
  const accountMap = new Map(chosenByHand(suggested(ZERO_YEAR)).map((m) => [m.sourceAccount, m.targetAccount]))
  const group = { ...parsed, vouchers: parsed.vouchers.slice(0, 1) }
  expect(() => validateSIEReportingMappings(group, accountMap, OPTIONS, { wholeYear: false })).not.toThrow()
  expect(() => validateSIEReportingMappings(group, accountMap, OPTIONS)).toThrow('har ingående balans')
})

describe('a running job over a year that keeps class 9', () => {
  /** The job's own preparation, from the sealed snapshot to the entries it saves. */
  async function prepare(source: string, mappings: AccountMapping[], sealsClass9 = true) {
    const parsed = parseSIEFile(source)
    const fileHash = createHash('sha256').update(source).digest('hex')
    const job = {
      id: 'import-1', company_id: 'company-1', user_id: 'user-1', fiscal_period_id: 'fp-1',
      fiscal_year_start: '2025-01-01', fiscal_year_end: '2025-12-31',
      file_hash: fileHash, file_storage_path: `company-1/sie-jobs/${fileHash}.se`, prepared_through: 0,
      manifest: {
        input: { version: 1, sourceHash: fileHash, mappings, options: OPTIONS },
        snapshotComplete: true, metadataComplete: true, derivedFromPriorYearUB: false,
        ...(sealsClass9 ? { class9Movements: class9MovementsOf(parsed) } : {}),
        effectiveOpeningBalances: parsed.openingBalances.filter((b) => b.yearIndex === 0),
      },
    } as unknown as SIEJob
    // One group per verifikat, so no group nets to zero on class 9 but D 3.
    const groups = parsed.vouchers.map((v) => [{ ...v, sourceId: `${v.series}${v.number}` }])
    const root = { parsed: { ...parsed, vouchers: [] }, voucherGroups: groups.length, metadataGroups: 0, hasCurrentYearIb: true,
      sourceSeries: ['A', 'B', 'D'], openingBalanceVoucherCandidate: false }
    const { supabase, payloads } = createTableMockSupabase({
      sie_import_chunks: [{ data: { payload: [root] } }, { data: [] }, ...groups.map((group) => ({ data: { payload: [group] } }))],
      chart_of_accounts: { data: [...new Set([...mappings.map((m) => m.targetAccount), '2099', '3740'])]
        .map((a) => ({ id: `acc-${a}`, account_number: a })) },
      companies: { data: { entity_type: 'aktiebolag' } },
    })
    const storage = { from: () => ({ download: async (path: string) => ({ data: path === job.file_storage_path ? new Blob([source]) : null, error: null }) }) }
    expect(await prepareSIEJob({ ...supabase, storage } as unknown as SupabaseClient, job, Infinity)).toBe(true)
    const saved = (payloads('rpc:save_sie_import_chunk', 'rpc') as { p_phase: string; p_payload: SIEPreparedEntry[] }[])
      .filter((chunk) => chunk.p_phase !== 'prepare').flatMap((chunk) => chunk.p_payload)
    const net: Record<string, number> = {}
    for (const line of saved.flatMap((entry) => entry.lines)) {
      net[line.account_number] = (net[line.account_number] ?? 0) + line.debit_amount - line.credit_amount
    }
    return { net, warnings: job.manifest.preparationWarnings as string[] }
  }

  it('books the year on the accounts\' own numbers', async () => {
    const { net, warnings } = await prepare(ZERO_YEAR, chosenByHand(suggested(ZERO_YEAR)))
    expect(net).toEqual({ 1930: 8000, 2081: -5000, 3001: -4000, 4010: 1000, 9010: 600, 9091: -600 })
    expect(warnings).toEqual([])
  })

  it('books a year off zero as the source did, and says what class 9 is left with', async () => {
    const { net, warnings } = await prepare(NON_ZERO_YEAR, chosenByHand(suggested(NON_ZERO_YEAR)))
    expect(net).toEqual({ 1930: 7750, 2081: -5000, 3001: -4000, 4010: 1000, 9010: 850, 9091: -600 })
    expect(warnings).toEqual([expect.stringMatching(/^Klass 9 är inte noll för räkenskapsåret: kontona har tillsammans saldot 250,00\skr\./)])
  })

  it('books them on 2999 when nobody chose otherwise', async () => {
    const { net } = await prepare(ZERO_YEAR, suggested(ZERO_YEAR))
    expect(net).toEqual({ 1930: 8000, 2081: -5000, 3001: -4000, 4010: 1000, 2999: 0 })
  })

  // A verifikat with one row is left out of the books, here half of the class 9 pair.
  const ONE_ROW = [...VOUCHERS.slice(0, -5), '#VER A 32 20251231 "Fördelning"', '{', '#TRANS 9091 {6 "P1"} -500.00', '}']

  it('says it when a left-out verifikat leaves class 9 off zero, though the file is at zero', async () => {
    const source = file([YEAR], HEAD, OPENING, ONE_ROW)
    const { warnings } = await prepare(source, chosenByHand(suggested(source)))
    expect(warnings).toEqual([expect.stringMatching(/saldot 500,00\skr/)])
  })

  it('has nothing to say when the omföringsverifikation makes up for it', async () => {
    const source = file([YEAR], HEAD, OPENING, ONE_ROW, RESULT)
    const { net, warnings } = await prepare(source, chosenByHand(suggested(source)))
    expect(net).toMatchObject({ 9010: 600, 9091: -600 })
    expect(warnings.filter((warning) => warning.startsWith('Klass 9'))).toEqual([])
  })

  // SIE asks for no #RES of class 9, and one verifikat left out is enough for an omföringsverifikation.
  describe('with a verifikat left out and no #RES for class 9', () => {
    const NOTHING = ['#VER A 34 20251231 "Statistik"', '{', '#TRANS 0099 {} 50.00', '#TRANS 0099 {} -50.00', '}']
    const stated = (bank: number) => [`#UB 0 1930 ${bank}.00`, '#UB 0 2081 -5000.00', '#RES 0 3001 -4000.00', '#RES 0 4010 1000.00']
    const OFF_ZERO = `${NON_ZERO_YEAR}\n${file(NOTHING, stated(7750))}`
    const ledger = { 1930: 7750, 2081: -5000, 3001: -4000, 4010: 1000 }

    it.each([
      ['on its own numbers', chosenByHand(suggested(OFF_ZERO)), { 9010: 850, 9091: -600 }],
      ['on 2999', suggested(OFF_ZERO), { 2999: 250 }],
    ])('leaves class 9 as the file booked it, %s', async (_label, mappings, internal) => {
      expect((await prepare(OFF_ZERO, mappings)).net).toEqual({ ...ledger, ...internal })
      // The same when the file does state it, and in a job from before its class 9 was sealed.
      const withResult = `${OFF_ZERO}\n#RES 0 9010 850.00\n#RES 0 9091 -600.00`
      const { net, warnings } = await prepare(withResult, mappings)
      expect(net).toEqual({ ...ledger, ...internal })
      expect(warnings.join()).not.toContain('ignoreras')
      expect((await prepare(OFF_ZERO, mappings, false)).net).toEqual({ ...ledger, ...internal })
    })

    it('books what the left-out verifikat had on class 9, and nothing on öresutjämning', async () => {
      const source = file([YEAR], HEAD, OPENING, ONE_ROW, stated(8000))
      expect((await prepare(source, chosenByHand(suggested(source)))).net)
        .toEqual({ 1930: 8000, 2081: -5000, 3001: -4000, 4010: 1000, 9010: 600, 9091: -600 })
    })

    it('reads a class 9 account booked on a result account by its #RES, so the source\'s closing is not booked twice', async () => {
      const closing = ['#VER A 35 20251231 "Arets resultat"', '{', '#TRANS 3001 {} 4000.00', '#TRANS 4010 {} -1000.00', '#TRANS 9010 {} -850.00',
        '#TRANS 9091 {} 600.00', '#TRANS 2099 {} -2750.00', '}']
      const source = `${OFF_ZERO}\n${file(closing, ['#KONTO 2099 "Arets resultat"', '#UB 0 2099 -2750.00', '#RES 0 9010 850.00', '#RES 0 9091 -600.00'])}`
      const onMaterial = ['9010', '9091'].reduce((rows, account) => applyMappingOverride(rows, account, '4010', 'Material'), suggested(source))
      expect((await prepare(source, onMaterial)).net).toEqual({ 1930: 7750, 2081: -5000, 2099: -2750, 3001: 0, 4010: 0 })
    })

    // Two left out in groups of their own: 0099 has no target, and the rest of each is what the import has to make up for.
    const TWO_LEFT_OUT = [80, 20].flatMap((amount, i) => [`#VER A ${36 + i} 20251230 "Porto"`, '{', `#TRANS 6250 {} ${amount}.00`, `#TRANS 1930 {} -${amount}.00`,
      '#TRANS 0099 {} 1.00', '#TRANS 0099 {} -1.00', '}'])
    const CLOSED_WITH_CLASS_9 = file([NON_ZERO_YEAR], ['#KONTO 6250 "Porto"', '#KONTO 2099 "Arets resultat"'], TWO_LEFT_OUT,
      ['#VER A 38 20251231 "Arets resultat"', '{', '#TRANS 3001 {} 4000.00', '#TRANS 4010 {} -1000.00', '#TRANS 6250 {} -100.00',
        '#TRANS 9010 {} -850.00', '#TRANS 9091 {} 600.00', '#TRANS 2099 {} -2650.00', '}'], stated(7650), ['#UB 0 2099 -2650.00', '#RES 0 6250 100.00'])

    it.each([
      ['on its own numbers', chosenByHand(suggested(CLOSED_WITH_CLASS_9)), { 9010: 0, 9091: 0 }],
      ['on 2999', suggested(CLOSED_WITH_CLASS_9), { 2999: 0 }],
    ])('makes up for those verifikat, not for the source\'s closing of the year with its class 9, %s', async (_label, mappings, internal) => {
      expect((await prepare(CLOSED_WITH_CLASS_9, mappings)).net)
        .toEqual({ 1930: 7650, 2081: -5000, 2099: -2650, 3001: 0, 4010: 0, 6250: 0, ...internal })
    })

    it('does the same where one of them is unbalanced in the source, so what every group is off by counts', async () => {
      const source = CLOSED_WITH_CLASS_9.replace('#TRANS 1930 {} -80.00', '#TRANS 1930 {} -500.00').replace('#UB 0 1930 7650.00', '#UB 0 1930 7230.00')
      expect((await prepare(source, suggested(source))).net)
        .toEqual({ 1930: 7230, 2081: -5000, 2099: -2650, 2999: 0, 3001: 0, 3740: 420, 4010: 0, 6250: 0 })
    })

    it('finds the source\'s closing of classes 3-8 also where class 9 is booked on one of its accounts', async () => {
      const closing = ['#VER A 35 20251231 "Arets resultat"', '{', '#TRANS 3001 {} 4000.00', '#TRANS 4010 {} -1000.00', '#TRANS 2099 {} -3000.00', '}']
      const source = `${OFF_ZERO}\n${file(closing, ['#KONTO 2099 "Arets resultat"', '#UB 0 2099 -3000.00'])}`
      const onMaterial = ['9010', '9091'].reduce((rows, account) => applyMappingOverride(rows, account, '4010', 'Material'), suggested(source))
      expect((await prepare(source, onMaterial)).net).toEqual({ 1930: 7750, 2081: -5000, 2099: -3000, 3001: 0, 4010: 250 })
    })
  })
})

describe('the refusal the reader gets', () => {
  const body = (details: unknown) => ({
    error: {
      code: 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS', details,
      message: getErrorEntry('SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS')!.message_sv,
    },
  })

  it('is the job\'s own sentence, not the one about accounts outside 1000-8999', () => {
    const refusal = { reason: 'partial' as const, net: -1250.5 }
    const sentence = getErrorMessage(body({ account_numbers: ['9010'], class_9: refusal }))
    expect(sentence).toBe(class9KeepRefusalSentence(['9010'], refusal))
    expect(sentence).toContain('Målkonto 9010 har saldot')
    expect(sentence).not.toContain('utanför 1000-8999')
    expect(getErrorMessage(body({ account_numbers: ['0910'] }))).toContain('Målkonto 0910 ligger utanför 1000-8999')
  })

  it('names eight accounts and counts the rest', () => {
    const accounts = Array.from({ length: 10 }, (_, i) => String(9010 + i))
    expect(class9KeepRefusalSentence(accounts, { reason: 'opening_balance', accounts })).toContain('9017 och 2 konton till har ingående balans')
  })
})

it('sums öre without drift over many lines', () => {
  const year = class9YearOf(parseSIEFile(file([YEAR], HEAD, Array.from({ length: 3000 }, (_, i) =>
    [`#VER A ${i + 1} 20250210 "Tid"`, '{', `#TRANS ${i % 2 ? '9091' : '9010'} {} ${i % 2 ? '-0.10' : '0.10'}`, `#TRANS 1930 {} ${i % 2 ? '0.10' : '-0.10'}`, '}']).flat())))!
  expect(year.vouchers).toEqual({ '9010': 150, '9091': -150 })
  expect(class9KeepRefusal(() => true, year)).toBeNull()
})

it('counts an account as used only when a verifikat has an amount on it', () => {
  const source = file([YEAR], HEAD, ['#KONTO 9999 "OBS"'], VOUCHERS, ['#VER A 40 20251231 "Noll"', '{', '#TRANS 9999 {} 0.00', '#TRANS 1930 {} 0.00', '}'], ['#RES 0 9999 10.00'])
  expect(class9MovementsOf(parseSIEFile(source))).toEqual({ '9010': 600, '9091': -600 })
})

describe('an append to an imported year', () => {
  const targets = (rows: AccountMapping[]) => [target(rows, '9010'), target(rows, '9091')]
  const internal = (rows: AccountMapping[]) => rows.filter((m) => m.sourceAccount.startsWith('9'))
  const kept = chosenByHand(suggested(ZERO_YEAR))
  const onObs = suggested(ZERO_YEAR)
  const used = class9MovementsOf(parseSIEFile(ZERO_YEAR))

  it('books class 9 where the year has it, whatever is suggested now', () => {
    expect(targets(class9AsTheYear(onObs, internal(kept), used))).toEqual(['9010', '9091'])
    expect(targets(class9AsTheYear(kept, internal(onObs), used))).toEqual(['2999', '2999'])
  })

  it('changes nothing when they agree, nor an account the file does not use', () => {
    expect(class9AsTheYear(kept, internal(kept), used)).toBe(kept)
    expect(class9AsTheYear(onObs, internal(onObs), used)).toBe(onObs)
    expect(targets(class9AsTheYear(kept, internal(onObs), { '9010': 600 }))).toEqual(['2999', '9091'])
  })

  it('takes an account new to the year the way the rest of its class 9 went', () => {
    const without = (rows: AccountMapping[]) => internal(rows).filter((m) => m.sourceAccount !== '9091')
    expect(targets(class9AsTheYear(onObs, without(kept), used))).toEqual(['9010', '9091'])
    expect(targets(class9AsTheYear(kept, without(onObs), used))).toEqual(['2999', '2999'])
  })

  it('is judged by its plan, which has the year\'s answer', () => {
    const half = new Map(kept.map((m) => [m.sourceAccount, m.sourceAccount === '9091' ? '2999' : m.targetAccount]))
    const check = (onExistingPeriod?: 'append') => () => validateSIEReportingMappings(parseSIEFile(ZERO_YEAR), half, { ...OPTIONS, onExistingPeriod })
    expect(check('append')).not.toThrow()
    expect(check()).toThrow('Låt alla konton i klass 9')
  })
})
