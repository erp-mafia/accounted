/**
 * A file that names an account twice (#KONTO) with different names. BAS itself
 * lists 2087 twice, as Bunden överkursfond (aktiebolag) and as Insatsemission
 * (ekonomisk förening), so a program that writes out the whole chart does this.
 * The number is the account and the name its label: one account, one mapping,
 * its amounts counted once, the first name kept and the other named in the
 * preview. It used to be one mapping per #KONTO row, and the import refused
 * them as conflicting, with nothing on the mapping page to change.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { SIEJobMappingsSchema } from '@/lib/api/schemas'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { mappingsToMap } from '../account-mapper'
import { buildSIEAccountRows } from '../account-sync'
import { enrichAccountMappingsWithVat, vatReviewToAsk } from '../account-vat-treatment'
import { buildSIEOpeningBalanceEntry, generateImportPreview, prepareSIEVouchers } from '../sie-import'
import { submitSIEJob } from '../sie-jobs'
import { mergeParsedSIEFiles } from '../sie-merge'
import { parseSIEFile, validateSIEFile } from '../sie-parser'
import { suggestSIEMappings } from '../sie-preview-mappings'
import type { AccountMapping } from '../types'

const REPEAT = '#KONTO 2087 "Insatsemission"'
const FILE = [
  '#FLAGGA 0', '#PROGRAM "Annat program" "1.0"', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#DIM 6 "Projekt"', '#OBJEKT 6 "P1" "Emission"',
  '#KONTO 1930 "Företagskonto"',
  '#KONTO 2087 "Bunden överkursfond"',
  REPEAT,
  '#KONTO 2440 "Leverantörsskulder"',
  '#IB 0 1930 500.00', '#IB 0 2087 -500.00', '#OIB 0 2087 {6 "P1"} -200.00',
  '#VER A 1 20260201 "Emission"', '{', '#TRANS 1930 {} 100.00', '#TRANS 2087 {6 "P1"} -100.00', '}',
]
const content = FILE.join('\n')
const namedOnce = FILE.filter((row) => row !== REPEAT).join('\n')

const options = { filename: 'ledger.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }

/** Everything the import would book of a file, by its own mapping. */
function booked(file: string) {
  const parsed = parseSIEFile(file)
  const { mappings } = suggestSIEMappings(parsed, BAS_REFERENCE)
  const accountMap = mappingsToMap(mappings)
  return {
    openingBalance: buildSIEOpeningBalanceEntry('period-1', parsed, accountMap, 0, 'IB', '2099'),
    vouchers: prepareSIEVouchers(parsed, accountMap, 'A', 'import-1', { startOrdinal: 0, accountIds: new Map() }).preparedEntries,
    preview: { ...generateImportPreview(parsed, mappings), issues: [] },
    accounts: buildSIEAccountRows('company-1', 'user-1', mappings, { accounts: parsed.accounts, entityType: 'aktiebolag' }),
  }
}

describe('an account the file names twice', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is one account and one mapping, with the first name', () => {
    const parsed = parseSIEFile(content)
    expect(parsed.accounts.map((account) => [account.number, account.name])).toEqual([
      ['1930', 'Företagskonto'], ['2087', 'Bunden överkursfond'], ['2440', 'Leverantörsskulder'],
    ])
    expect(parsed.stats.totalAccounts).toBe(3)
    const { mappings } = suggestSIEMappings(parsed, BAS_REFERENCE)
    expect(mappings.filter((mapping) => mapping.sourceAccount === '2087')).toEqual([
      expect.objectContaining({ targetAccount: '2087', sourceName: 'Bunden överkursfond' }),
    ])
  })

  it('is imported: the submission is not refused', async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    const { mappings } = suggestSIEMappings(parseSIEFile(content), BAS_REFERENCE)
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'period-1' } }, { data: null }, { data: { id: 'import-1', job_state: 'queued' } }])
    await submitSIEJob(supabase as unknown as SupabaseClient, 'company-1', 'user-1', content, mappings, options)
    const { input } = vi.mocked(supabase.rpc).mock.calls[0][1].p_manifest
    expect(input.mappings.map((mapping: AccountMapping) => mapping.sourceAccount).sort()).toEqual(['1930', '2087', '2440'])
  })

  it('says in the preview, at the row, which name is kept and which is not used', () => {
    const parsed = parseSIEFile(content)
    expect(parsed.issues.filter((issue) => issue.tag === 'KONTO')).toEqual([{
      severity: 'warning', line: FILE.indexOf(REPEAT) + 1, tag: 'KONTO',
      message: 'Konto 2087 heter redan "Bunden överkursfond" i filen. ' +
        'Namnet "Insatsemission" på den här raden används inte. Beloppen påverkas inte.',
    }])
    expect(validateSIEFile(parsed)).toMatchObject({ valid: true, errors: [] })
  })

  it('books the same amounts, object balances and accounts as a file that names it once', () => {
    const twice = booked(content)
    expect(twice).toEqual(booked(namedOnce))
    // The amounts themselves: 500 in and 100 more, once each.
    const on2087 = (lines: { account_number: string; debit_amount: number; credit_amount: number }[]) => lines
      .filter((line) => line.account_number === '2087').reduce((sum, line) => sum + line.credit_amount - line.debit_amount, 0)
    expect(on2087(twice.openingBalance!.lines)).toBe(500)
    expect(twice.vouchers.map((voucher) => on2087(voucher.lines))).toEqual([100])
  })

  it.each(['#KONTO 2087 "Bunden överkursfond "', '#KONTO 2087 " "'])('warns of nothing when the row says nothing new: %s', (row) => {
    const parsed = parseSIEFile(content.replace(REPEAT, row))
    expect(parsed.accounts.map((account) => [account.number, account.name])).toEqual([
      ['1930', 'Företagskonto'], ['2087', 'Bunden överkursfond'], ['2440', 'Leverantörsskulder'],
    ])
    expect(parsed.issues.filter((issue) => issue.tag === 'KONTO')).toEqual([])
  })

  it('takes the first name that says something', () => {
    const parsed = parseSIEFile([...FILE, '#KONTO 1601 " "', '#KONTO 1601 "Avräkning"'].join('\n'))
    expect(parsed.accounts.filter((account) => account.number === '1601')).toEqual([{ number: '1601', name: 'Avräkning' }])
    expect(parsed.issues.filter((issue) => issue.tag === 'KONTO').map((issue) => issue.line)).toEqual([FILE.indexOf(REPEAT) + 1])
  })

  // The momskod proposed for an account is read from its name, so names that do
  // not give the same one are the one real conflict two rows can hold.
  describe('with names that do not give the same momskod', () => {
    const named = (number: string, names: string[]) =>
      parseSIEFile([...FILE, ...names.map((name) => `#KONTO ${number} "${name}"`)].join('\n'))
    /** The rows the mapping step stops on, for a company whose chart holds none of the accounts. */
    const asked = (parsed: ReturnType<typeof parseSIEFile>, vatRegistered = true, sourceCode: Partial<AccountMapping> = {}) =>
      vatReviewToAsk(enrichAccountMappingsWithVat(
        suggestSIEMappings(parsed, BAS_REFERENCE).mappings.map((mapping) => ({ ...mapping, ...sourceCode })), []), vatRegistered)
        .filter((mapping) => mapping.requiresVatTreatmentReview && !mapping.vatTreatmentReviewed)
        .map((mapping) => mapping.sourceAccount)

    it.each([
      ['3045', 'Försäljning tjänster EU', 'Försäljning tjänster 25 %'],
      ['3045', 'Försäljning tjänster, momsfri', 'Försäljning tjänster, momspliktig'],
      ['4516', 'Inköp varor EU 25 %', 'Inköp varor EU 12 %'],
      ['5420', 'Programvaror', 'Programvaror, tjänster från EU'],
    ])('the mapping step asks for the momskod of %s, whichever row comes first', (number, one, other) => {
      for (const [first, second] of [[one, other], [other, one]]) {
        const parsed = named(number, [first, second])
        expect(asked(parsed)).toEqual([number])
        expect(asked(parsed, false)).toEqual([number])
        expect(asked(parsed, true, { providerVatCode: 'IVEU', providerVatTreatment: 'reverse_charge_eu_goods' })).toEqual([number])
        expect(parsed.issues.filter((issue) => issue.tag === 'KONTO').at(-1)?.message).toBe(
          `Konto ${number} heter redan "${first}" i filen. Namnet "${second}" på den här raden används inte. ` +
          'Beloppen påverkas inte, men momsen kan bero på vilket namn som stämmer. Kontrollera kontots momskod.')
      }
    })

    it('the mapping step asks when it is one year of several that names the account twice', () => {
      const once = named('3045', ['Försäljning tjänster EU'])
      const twice = named('3045', ['Försäljning tjänster EU', 'Försäljning tjänster 25 %'])
      expect(asked(mergeParsedSIEFiles([once, once]))).toEqual([])
      expect(asked(mergeParsedSIEFiles([once, twice]))).toEqual(['3045'])
      expect(asked(mergeParsedSIEFiles([twice, once]))).toEqual(['3045'])
    })

    it('asks nothing when the names give the same one', () => {
      expect(asked(named('3045', ['Försäljning tjänster 25 %', 'Tjänster, 25 % moms']))).toEqual([])
    })
  })

  it('gives the account the #SRU and #KTYP rows of either #KONTO row', () => {
    const rows = ['#KONTO 1601 "Avräkning"', '#KTYP 1601 T', '#KONTO 1601 "Avräkning moderbolag"', '#SRU 1601 7252', '#KTYP 1601 T']
    expect(parseSIEFile([...FILE, ...rows].join('\n')).accounts.filter((account) => account.number === '1601')).toEqual([
      { number: '1601', name: 'Avräkning', accountType: 'T', sruCode: '7252', sruCodes: ['7252'] },
    ])
  })

  it('stays unused when nothing is booked on it, so "only the accounts the file uses" leaves it out', () => {
    const unused = [...FILE, '#KONTO 2440 "Leverantörer"'].join('\n')
    expect(suggestSIEMappings(parseSIEFile(unused), BAS_REFERENCE).unusedAccounts.map((account) => account.number)).toEqual(['2440'])
  })
})

describe('two mappings of one account', () => {
  afterEach(() => vi.unstubAllEnvs())

  const mapping: AccountMapping = {
    sourceAccount: '2087', sourceName: 'Bunden överkursfond', targetAccount: '2087', targetName: 'Bunden överkursfond',
    confidence: 1, matchType: 'exact', isOverride: false,
  }

  it('are one when they differ in the names only: the first is kept', () => {
    expect(SIEJobMappingsSchema.parse([mapping, { ...mapping, sourceName: 'Insatsemission', targetName: 'Insatsemission' }]))
      .toEqual([mapping])
  })

  it.each([
    ['target account', { sourceName: 'Insatsemission', targetAccount: '2083' }],
    ['momskod', { defaultVatTreatment: 'exempt' as const, vatTreatmentReviewed: true }],
  ])('are refused before anything is stored when the %s differs, with what to do', async (_what, changes) => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    const database = { from: vi.fn(), rpc: vi.fn(), storage: { from: vi.fn() } }
    const sentence = 'Konto 2087 står flera gånger i kontokopplingen med olika uppgifter, till exempel målkonto eller momskod. ' +
      'Behåll en rad för kontot, eller börja om importen så görs kontokopplingen på nytt.'
    expect(SIEJobMappingsSchema.safeParse([mapping, { ...mapping, ...changes }]).error?.issues.map((issue) => issue.message)).toEqual([sentence])
    await expect(submitSIEJob(database as unknown as SupabaseClient, 'company-1', 'user-1', content,
      [mapping, { ...mapping, ...changes }], options)).rejects.toThrow(sentence)
    expect(database.from).not.toHaveBeenCalled()
    expect(database.rpc).not.toHaveBeenCalled()
    expect(database.storage.from).not.toHaveBeenCalled()
  })
})
