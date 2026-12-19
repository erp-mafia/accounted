import { describe, it, expect } from 'vitest'
import { buildSIEAccountRows } from '../account-sync'
import { parseSIEFile } from '../sie-parser'
import type { AccountMapping } from '../types'
import type { EntityType } from '@/types'

const COMPANY_ID = 'company-1'
const USER_ID = 'user-1'

const sie = (...lines: string[]) => [
  '#FLAGGA 0',
  '#SIETYP 4',
  '#PROGRAM "Annat program" "1.0"',
  '#FNAMN "Test AB"',
  '#RAR 0 20250101 20251231',
  ...lines,
].join('\n')

const identity = (number: string, name = ''): AccountMapping => ({
  sourceAccount: number,
  sourceName: name,
  targetAccount: number,
  targetName: name,
  confidence: 1,
  matchType: 'exact',
  isOverride: false,
})

function sruCodeOf(content: string, mappings: AccountMapping[], entityType: EntityType = 'aktiebolag') {
  const parsed = parseSIEFile(content)
  const rows = buildSIEAccountRows(COMPANY_ID, USER_ID, mappings, { accounts: parsed.accounts, entityType })
  return new Map(rows.map((row) => [row.account_number, row.sru_code]))
}

describe('SIE import: the file\'s #SRU code on an account outside BAS', () => {
  it('keeps the INK2R field the file names for an account our mapping has no code for', () => {
    const codes = sruCodeOf(
      sie('#KONTO 1400 "Lager"', '#SRU 1400 7241', '#KONTO 1601 "Avräkning moderbolag"', '#SRU 1601 7252'),
      [identity('1400', 'Lager'), identity('1601', 'Avräkning moderbolag')],
    )
    expect(codes.get('1400')).toBe('7241')
    expect(codes.get('1601')).toBe('7252')
  })

  it('keeps an equity, liability or income statement field on an account of that side', () => {
    const codes = sruCodeOf(
      sie('#KONTO 2300 "Lån"', '#SRU 2300 7354', '#KONTO 4925 "Lagerförändring"', '#SRU 4925 7411'),
      [identity('2300', 'Lån'), identity('4925', 'Lagerförändring')],
    )
    expect(codes.get('2300')).toBe('7354')
    expect(codes.get('4925')).toBe('7411')
  })

  it('keeps the code an ekonomisk förening\'s file names: it files INK2 too', () => {
    const codes = sruCodeOf(sie('#KONTO 1400 "Lager"', '#SRU 1400 7241'), [identity('1400', 'Lager')], 'ekonomisk_forening')
    expect(codes.get('1400')).toBe('7241')
  })

  it('keeps our own code for a BAS account, whatever the file says', () => {
    const codes = sruCodeOf(sie('#KONTO 1510 "Kundfordringar"', '#SRU 1510 7261'), [identity('1510', 'Kundfordringar')])
    expect(codes.get('1510')).toBe('7251')
  })

  it('refuses a code on the wrong side of the form', () => {
    const codes = sruCodeOf(
      sie('#KONTO 1400 "Lager"', '#SRU 1400 7365', '#KONTO 4925 "Egen"', '#SRU 4925 7243', '#KONTO 2300 "Lån"', '#SRU 2300 7235'),
      [identity('1400', 'Lager'), identity('4925', 'Egen'), identity('2300', 'Lån')],
    )
    expect(codes.get('1400')).toBeNull()
    expect(codes.get('4925')).toBeNull()
    expect(codes.get('2300')).toBeNull()
  })

  it('refuses a code that is no INK2R field', () => {
    const codes = sruCodeOf(sie('#KONTO 1400 "Lager"', '#SRU 1400 9999', '#KONTO 1601 "Avräkning"', '#SRU 1601 7450'),
      [identity('1400', 'Lager'), identity('1601', 'Avräkning')])
    expect(codes.get('1400')).toBeNull()
    expect(codes.get('1601')).toBeNull()
  })

  it('keeps nothing when the file names two different codes for the account', () => {
    const codes = sruCodeOf(sie('#KONTO 1601 "Avräkning"', '#SRU 1601 7252', '#SRU 1601 7261'), [identity('1601', 'Avräkning')])
    expect(codes.get('1601')).toBeNull()
  })

  it('refuses periodiseringsfonder and skatt på årets resultat: the tax figures find those accounts by BAS range', () => {
    const codes = sruCodeOf(sie('#KONTO 2100 "Fonder"', '#SRU 2100 7321', '#KONTO 8600 "Skatt"', '#SRU 8600 7528'),
      [identity('2100', 'Fonder'), identity('8600', 'Skatt')])
    expect(codes.get('2100')).toBeNull()
    expect(codes.get('8600')).toBeNull()
  })

  it('reads a quoted code, and the code of a number the file defines twice', () => {
    const codes = sruCodeOf(sie('#KONTO 1400 "Lager"', '#SRU 1400 "7241"', '#KONTO 1601 "Avräkning"', '#KONTO 1601 "Avräkning moderbolag"',
      '#SRU 1601 7252'), [identity('1400', 'Lager'), identity('1601', 'Avräkning moderbolag')])
    expect(codes.get('1400')).toBe('7241')
    expect(codes.get('1601')).toBe('7252')
  })

  it('keeps a code the file repeats', () => {
    const codes = sruCodeOf(sie('#KONTO 1601 "Avräkning"', '#SRU 1601 7252', '#SRU 1601 7252'), [identity('1601', 'Avräkning')])
    expect(codes.get('1601')).toBe('7252')
  })

  it('keeps nothing for a form that does not file INK2: the file holds another return\'s codes', () => {
    const content = sie('#KONTO 1400 "Lager"', '#SRU 1400 7241')
    for (const form of ['enskild_firma', 'ideell_forening', 'bostadsrattsforening'] as const) {
      expect(sruCodeOf(content, [identity('1400', 'Lager')], form).get('1400')).toBeNull()
    }
  })

  it('keeps nothing when the account is mapped onto another number: the code describes the source', () => {
    const parsed = parseSIEFile(sie('#KONTO 1400 "Lager"', '#SRU 1400 7241'))
    const rows = buildSIEAccountRows(COMPANY_ID, USER_ID, [{ ...identity('1400', 'Lager'), targetAccount: '1401' }],
      { accounts: parsed.accounts, entityType: 'aktiebolag' })
    expect(rows.find((row) => row.account_number === '1401')?.sru_code).toBeNull()
  })

  it('works out the code as before when no file is given', () => {
    const rows = buildSIEAccountRows(COMPANY_ID, USER_ID, [identity('1400', 'Lager'), identity('1510')])
    expect(new Map(rows.map((row) => [row.account_number, row.sru_code]))).toEqual(new Map([['1400', null], ['1510', '7251']]))
  })
})
