/**
 * SIE gives a voucher number no format (4C, #VER), and the books keep it as an
 * integer. 31A was read as 31: it took the number of another voucher, was
 * called a repeat of it, or was stored as a voucher the file does not have.
 * 20260301001 stopped the import at its chunk, with the chunks before it
 * booked. Such a voucher has no source number, and its text says what the file
 * calls it. In a series that rises through the file no other voucher gets another
 * number for it: 31A has its place when it fits there as number 31, and is
 * otherwise booked last, as a repeat is. Where the file's numbers are not
 * followed it stays where the file has it.
 */
import { describe, expect, it } from 'vitest'
import { parseSIEFile, validateSIEFile } from '../sie-parser'
import { prepareSIEVouchers, seriesNumberedInOrder } from '../sie-import'
import { outsideYearRefusal, splitVouchersByMonth } from '../sie-voucher-months'
import { prepareSIEEntries, SIE_CHECKPOINTS, type SIEPreparationJob, type SIEPreparationStore } from '../sie-job-preparation'
import { SIE_JOB_VERSION } from '../sie-job-contract'
import { furtherPartOf } from '@/lib/documents/source-note'
import { ledgerKey } from '@/lib/parties/ledger-key'

const read = (...numbers: string[]) => {
  const parsed = parseSIEFile(['#FLAGGA 0', '#SIETYP 4', '#FNAMN "Testbolaget"', '#RAR 0 20260101 20261231',
    '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"',
    ...numbers.flatMap((number) => [`#VER ${number} 20260201 "Köp"`, '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {} -100.00', '}'])].join('\n'))
  const { preparedEntries } = prepareSIEVouchers(parsed, new Map([['1930', '1930'], ['3001', '3001']]), 'B', 'import-1',
    { startOrdinal: 0, accountIds: new Map(), numberedInOrder: new Set(seriesNumberedInOrder(parsed.vouchers)) })
  return {
    booked: preparedEntries.map((e) => [e.sourceId, e.series, e.sourceNumber, e.description, e.numberGap?.count ?? 0]),
    warnings: validateSIEFile(parsed).warnings.filter((w) => w.includes('verifikationsnummer')),
    valid: validateSIEFile(parsed).valid,
  }
}

describe('a voucher number that is no whole number the books can hold', () => {
  it('leaves the other vouchers their numbers and is booked last, named in its text and in the preview', () => {
    const { booked, warnings, valid } = read('A 31', 'A 31A', 'A 32')
    expect(booked).toEqual([
      ['A31', 'A', 31, 'Köp', 0], ['A32', 'A', 32, 'Köp', 0], ['A31A#3', 'A', null, 'Köp · A31A i filen', 0],
    ])
    expect(warnings).toEqual([expect.stringContaining(
      'Filen har verifikationsnummer som inte kan sparas som nummer: A31A. Numret skrivs i verifikationens text. ' +
      'De bokförs sist i sin serie, och ingen annan verifikations nummer flyttas. ' +
      'När en fil läggs till i ett redan importerat år jämförs de på datum, konton och belopp.',
    )])
    expect(valid).toBe(true)
  })

  it('keeps its place when no other voucher has the number, and is not stored as that number', () => {
    const { booked, warnings } = read('A 30', 'A 31A', 'A 32', 'A 34')
    // 31A is number 31 of the series, so 31 is not called missing. 33 is.
    expect(booked).toEqual([
      ['A30', 'A', 30, 'Köp', 0], ['A31A', 'A', null, 'Köp · A31A i filen', 0], ['A32', 'A', 32, 'Köp', 0], ['A34', 'A', 34, 'Köp', 1],
    ])
    expect(warnings.join()).not.toContain('sist i sin serie')
  })

  it('leaves the place to the first of two, wherever the plain number stands', () => {
    const { booked, warnings } = read('A 31A', 'A 31B', 'A 32A', 'A 32')
    expect(booked.map(([id, , number]) => [id, number])).toEqual([['A31A', null], ['A32', 32], ['A31B#3', null], ['A32A#4', null]])
    expect(warnings).toEqual([expect.stringContaining('A31A, A31B, A32A. Numret skrivs i verifikationens text. Sist i sin serie bokförs A31B, A32A.')])
  })

  it('is no repeat of another one with the same first digits', () => {
    const { booked, warnings } = read('A 2026-001', 'A 2026-002')
    expect(booked.map(([id, , number, text]) => [id, number, text])).toEqual([
      ['A2026-001#1', null, 'Köp · A2026-001 i filen'], ['A2026-002#2', null, 'Köp · A2026-002 i filen'],
    ])
    expect(warnings.join()).not.toContain('två gånger')
  })

  it('includes one larger than the column holds, and not the largest it does', () => {
    expect(read('A 2147483647', 'A 20260301001').booked.map(([id, , number]) => [id, number]))
      .toEqual([['A2147483647', 2_147_483_647], ['A20260301001#2', null]])
  })

  it('has no source number without a series either', () => {
    expect(read('"" 7B').booked).toEqual([['7B', 'B', null, 'Köp · 7B i filen', 0]])
  })

  it('stays in its place in a series out of order and without a series, where the numbers follow the file\'s order', () => {
    const disordered = read('A 5', 'A 3', 'A 4-1', 'A 6')
    expect(disordered.booked.map(([id, , number]) => [id, number])).toEqual([['A5', 5], ['A3', 3], ['A4-1', null], ['A6', 6]])
    expect(read('"" 1', '"" 2', '"" 3A', '"" 4').booked.map(([id]) => id)).toEqual(['1', '2', '3A', '4'])
    expect(disordered.warnings.join()).not.toContain('sist i sin serie')
  })

  it('goes last when its first digits are out of place, and leaves the series its held numbers', () => {
    expect(read('A 1', 'A 5', 'A 3A', 'A 6').booked.map(([id, , , , held]) => [id, held])).toEqual([['A1', 0], ['A5', 3], ['A6', 0], ['A3A#4', 0]])
    expect(read('A 1', 'A 20260301001A', 'A 2').booked.map(([id, , , , held]) => [id, held])).toEqual([['A1', 0], ['A2', 0], ['A20260301001A#3', 0]])
  })

  it('is called repeated when the file has the same one twice', () => {
    const { booked, warnings } = read('A 31A', 'A 31A', 'A 32')
    expect(booked.map(([id]) => id)).toEqual(['A31A', 'A32', 'A31A#3'])
    expect(warnings.join()).toContain('två gånger: A31A.')
  })

  it('leaves a repeated whole number the first free one after the series', () => {
    expect(read('A 1', 'A 2026-1', 'A 1', 'A 2').booked.map(([id]) => id)).toEqual(['A1', 'A2', 'A1#3', 'A2026-1#4'])
    expect(read('A 1', 'A 2026-1', 'A 2026-1', 'A 1', 'A 2').booked.map(([id]) => id)).toEqual(['A1', 'A2', 'A1#3', 'A2026-1#4', 'A2026-1#5'])
  })

  it('is named on every part of a voucher booked by its rows\' months, and no part is taken for one of number 31', () => {
    const rows = (date: string) => [`#TRANS 1930 {} 100.00 ${date}`, `#TRANS 3001 {} -100.00 ${date}`]
    const targets = new Map([['1930', '1930'], ['3001', '3001']])
    const parsed = parseSIEFile(['#FLAGGA 0', '#SIETYP 4', '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"',
      '#VER A 31 20260131 "Hyra"', '{', ...rows('20260131'), ...rows('20260201'), '}',
      '#VER A 31A 20260131 "Hyra"', '{', ...rows('20260131'), ...rows('20260201'), '}', '#VER A 32 20260301', '{', ...rows('20260301'), '}',
      '#VER B 7B 20260301', '{', ...rows('20260301'), '}'].join('\n'))
    const { preparedEntries } = prepareSIEVouchers(splitVouchersByMonth(parsed, targets), targets, 'B', 'import-1', { startOrdinal: 0, accountIds: new Map() })
    expect(preparedEntries.map((e) => [e.date, e.sourceNumber, e.description])).toEqual([
      ['2026-01-31', 31, 'Hyra (del 1 av 2)'],
      ['2026-03-01', 32, 'Import: A32'],
      ['2026-03-01', null, 'Import: B7B i filen'],
      ['2026-01-31', null, 'Hyra · A31A i filen, del 1 av 2'],
      ['2026-02-01', null, 'Hyra (A31 i filen, daterad 2026-01-31, del 2 av 2)'],
      ['2026-02-01', null, 'Hyra · A31A i filen, daterad 2026-01-31, del 2 av 2'],
    ])
    expect(preparedEntries.slice(-2).map((e) => furtherPartOf(e.description, 'A'))).toEqual([{ number: 31, part: 2, parts: 2 }, null])
    const letter = parsed.vouchers.find((voucher) => voucher.numberText === '31A')!
    expect(outsideYearRefusal(letter, '2027-01-02', parsed, false)?.message).toContain('SIE-verifikation A31A (2027-01-02) ligger utanför räkenskapsåret')
  })

  it('keeps the number out of the name the counterparty is grouped by', () => {
    expect(ledgerKey('Telia Sverige AB · A31A i filen')).toBe(ledgerKey('Telia Sverige AB'))
  })

  it('changes nothing for whole numbers, quoted, padded or with leading zeros', () => {
    const { booked, warnings } = read('A "1"', 'A " 2 "', 'A 003')
    expect(booked.map(([id, , number]) => [id, number])).toEqual([['A1', 1], ['A2', 2], ['A3', 3]])
    expect(warnings).toEqual([])
  })
})

describe('the snapshot of a file that has one', () => {
  it('is marked in its root, so that one half saved in the old order is refused and not continued', async () => {
    const rootOf = async (...numbers: string[]) => {
      const content = ['#FLAGGA 0', '#SIETYP 4', '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"',
        ...numbers.flatMap((number) => [`#VER ${number} 20260201 "Köp"`, '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {} -100.00', '}'])].join('\n')
      let root: unknown
      const store: SIEPreparationStore = {
        source: async () => content, read: async () => null, announce: async () => true,
        write: async (_step, args) => { if (args.p_chunk_no === SIE_CHECKPOINTS.snapshot) root = (args.p_payload as unknown[])[0] },
      }
      const mappings = ['1930', '3001'].map((account) => ({ sourceAccount: account, sourceName: account, targetAccount: account,
        targetName: account, confidence: 1, matchType: 'exact' as const, isOverride: false }))
      const job = { id: 'job', company_id: 'company', user_id: 'user', fiscal_period_id: 'period', fiscal_year_start: '2026-01-01',
        fiscal_year_end: '2026-12-31', file_hash: 'hash', prepared_through: 0,
        manifest: { input: { version: SIE_JOB_VERSION, sourceHash: 'hash', mappings, options: {}, fiscalYear: { start: '2026-01-01', end: '2026-12-31' } } },
      } as unknown as SIEPreparationJob
      // Out of time after the root: the groups are for the next run.
      expect(await prepareSIEEntries({} as never, job, 0, store)).toBe(false)
      return root
    }
    expect(await rootOf('A 31', 'A 31A')).toMatchObject({ numberTexts: true })
    expect(await rootOf('A 31', 'A 32')).not.toHaveProperty('numberTexts')
  })
})
