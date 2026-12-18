import { describe, expect, it } from 'vitest'
import raw2025 from '../field-table-2025P4.json'
import raw2026 from '../field-table-2026P4.json'
import {
  INK2_FIELD_TABLES,
  ink2Beskattningsperiod,
  ink2FieldTableWarning,
  ink2NonNegativeCodes,
  resolveInk2FieldTable,
  type Ink2Blankett,
} from '../field-table'
import { generateSRUSubmission } from '../sru-generator'
import {
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_INCOME_CODES,
  INK2R_RUTA_LABEL_CHANGES,
  INK2R_RUTA_LABELS,
  ink2rRutaLabel,
  type INK2Declaration,
  type INK2RSRUCode,
} from '../types'

/**
 * The INK2 field tables are derived from Skatteverket's field-name xls files
 * (INK2_, INK2R_, INK2S_SKV2002-33-01-24-04 in the 2025P4 package and
 * SKV2002-34-01-26-04 in the 2026P4 package). These pin what the generator
 * relies on, so a re-derived table that moves a code fails here first.
 */

const t2025 = INK2_FIELD_TABLES['2025P4']
const t2026 = INK2_FIELD_TABLES['2026P4']

describe('INK2 field tables: provenance', () => {
  it('records the Skatteverket files each edition was derived from', () => {
    expect(raw2025.source.files.map((f) => f.file)).toEqual([
      'INK2_SKV2002-33-01-24-04.xls',
      'INK2R_SKV2002-33-01-24-04.xls',
      'INK2S_SKV2002-33-01-24-04.xls',
      'Vardeforrad_2026.xls',
    ])
    expect(raw2026.source.files.map((f) => f.file)).toEqual([
      'INK2_SKV2002-34-01-26-04.xls',
      'INK2R_SKV2002-34-01-26-04.xls',
      'INK2S_SKV2002-34-01-26-04.xls',
      'Vardeforrad_2027.xls',
    ])
    for (const raw of [raw2025, raw2026]) {
      for (const file of raw.source.files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(raw.source.package).toContain(`_Nyheter_from_beskattningsperiod_${raw.beskattningsperiod}.zip`)
    }
  })

  it('has each code once per blankett and a definition for every datatyp', () => {
    for (const table of [t2025, t2026]) {
      for (const blankett of ['INK2', 'INK2R', 'INK2S'] as const) {
        const codes = table.fields.filter((f) => f.blankett === blankett).map((f) => f.code)
        expect(new Set(codes).size, `${table.beskattningsperiod} ${blankett}`).toBe(codes.length)
      }
      for (const field of table.fields) expect(table.datatypes[field.datatyp], field.code).toBeDefined()
    }
  })

  it('covers every beskattningsperiod once, the editions in order', () => {
    const covered = [...t2025.covers, ...t2026.covers]
    expect(new Set(covered).size).toBe(covered.length)
    expect(t2025.covers).toContain('2026P3')
    expect(t2026.covers).toEqual(['2026P4', '2027P1', '2027P2', '2027P3'])
  })
})

describe('INK2 field tables: what changed in 2026P4', () => {
  it('replaces 1582 Förnybar el with 1.16 Underlag för skattereduktion gåva (1581)', () => {
    expect(t2025.byBlankett.INK2.get('1582')?.ruta).toBe('1.16')
    expect(t2025.byBlankett.INK2.has('1581')).toBe(false)
    expect(t2026.byBlankett.INK2.get('1581')).toMatchObject({ ruta: '1.16', label: 'Underlag för skattereduktion gåva', datatyp: 'Numeriskt_10' })
    expect(t2026.byBlankett.INK2.has('1582')).toBe(false)
  })

  it('keeps INK2R and INK2S codes and types, so only labels differ', () => {
    for (const blankett of ['INK2R', 'INK2S'] as const) {
      const a = t2025.byBlankett[blankett]
      const b = t2026.byBlankett[blankett]
      expect([...b.keys()]).toEqual([...a.keys()])
      for (const [code, field] of a) expect(b.get(code)?.datatyp, `${blankett} ${code}`).toBe(field.datatyp)
    }
  })

  it('has an edition label for every INK2R ruta Skatteverket relabelled', () => {
    for (const [code, field] of t2025.byBlankett.INK2R) {
      if (t2026.byBlankett.INK2R.get(code)?.label === field.label) continue
      expect(INK2R_RUTA_LABEL_CHANGES['2026P4'][code as INK2RSRUCode], `INK2R ${code}`).toBeDefined()
    }
    expect(ink2rRutaLabel('7351', '2025P4')).toBe('Checkräkningskredit (långfristig)')
    expect(ink2rRutaLabel('7351', '2026P4')).toBe('Kontokredit (långfristig)')
    expect(ink2rRutaLabel('7360', '2026P4')).toBe('Kontokredit (kortfristig)')
    expect(ink2rRutaLabel('7201', '2026P4')).toBe(INK2R_RUTA_LABELS['7201'])
  })

  it('reads the non-negative codes from the table (Numeriskt_B, "Heltal: 0 - 999999999999")', () => {
    expect(t2026.datatypes.Numeriskt_B).toBe('Heltal: 0 - 999999999999')
    expect([...ink2NonNegativeCodes(t2026, 'INK2R')].sort()).toEqual(['7420', '7450', '7525', '7550'])
    expect(ink2NonNegativeCodes(t2026, 'INK2').has('7104')).toBe(true)
    expect(ink2NonNegativeCodes(t2026, 'INK2S').has('8026')).toBe(true)
    expect(ink2NonNegativeCodes(t2026, 'INK2R').has('7410')).toBe(false)
  })
})

describe('resolveInk2FieldTable', () => {
  it.each([
    ['2024-12-31', '2024P4', '2025P4'],
    ['2025-12-31', '2025P4', '2025P4'],
    ['2026-06-30', '2026P2', '2025P4'],
    ['2026-08-31', '2026P3', '2025P4'],
    ['2026-12-31', '2026P4', '2026P4'],
    ['2027-04-30', '2027P1', '2026P4'],
    ['2027-08-31', '2027P3', '2026P4'],
  ])('a räkenskapsår ending %s (%s) follows the %s edition', (end, period, edition) => {
    const resolved = resolveInk2FieldTable(end)
    expect(ink2Beskattningsperiod(end)).toBe(period)
    expect(resolved).toMatchObject({ beskattningsperiod: period, exact: true })
    expect(resolved.table.beskattningsperiod).toBe(edition)
    expect(ink2FieldTableWarning(resolved)).toBeNull()
  })

  it('follows the newest edition after the pinned periods, and says so', () => {
    const resolved = resolveInk2FieldTable('2027-12-31')
    expect(resolved).toMatchObject({ beskattningsperiod: '2027P4', exact: false })
    expect(resolved.table.beskattningsperiod).toBe('2026P4')
    expect(ink2FieldTableWarning(resolved)).toContain('beskattningsperiod 2027P4 är inte inlagda')
  })

  it('follows the oldest edition before the pinned periods, and says so', () => {
    const resolved = resolveInk2FieldTable('2024-06-30')
    expect(resolved).toMatchObject({ beskattningsperiod: '2024P2', exact: false })
    expect(resolved.table.beskattningsperiod).toBe('2025P4')
  })
})

/** A declaration with every field the generator can write set, for a räkenskapsår ending `end`. */
function everyField(start: string, end: string): INK2Declaration {
  const ymd = (date: string) => date.replace(/-/g, '')
  const ink2r = Object.fromEntries(
    [...INK2R_ASSET_CODES, ...INK2R_EQUITY_LIABILITY_CODES, ...INK2R_INCOME_CODES].map((code) => [code, 1_000]),
  ) as unknown as INK2Declaration['ink2r']
  const ink2s = Object.fromEntries(
    ['7650', '7750', '7651', '7652', '7653', '7753', '7754', '7654', '7673', '7755', '7656', '7658', '7757', '7758', '7660', '7666', '7765', '7763', '7671', '7672', '7670', '7770'].map(
      (code) => [code, 1_000],
    ),
  )
  return {
    fiscalYear: { id: 'p', name: 'År', start, end, isClosed: true },
    ink2: { '7011': ymd(start), '7012': ymd(end), '7104': 1_000, '7114': 1_000, '7132': 1_000, '7133': 1_000 },
    ink2r,
    ink2s: { '7011': ymd(start), '7012': ymd(end), ...ink2s } as INK2Declaration['ink2s'],
    breakdown: {} as INK2Declaration['breakdown'],
    totals: { totalAssets: 0, totalEquityLiabilities: 0, operatingResult: 0, aretsResultat: 0 },
    resultWithOre: 0,
    resultNotInEquity: 0,
    companyInfo: {
      companyName: 'Testbolaget AB',
      entityType: 'aktiebolag',
      orgNumber: '556000-0100',
      addressLine1: null,
      postalCode: '11122',
      city: 'Stockholm',
      email: null,
    },
    fieldTableEdition: resolveInk2FieldTable(end).table.beskattningsperiod,
    // One box of each pair: 8040 and 8045.
    arsredovisningUpplysningar: { uppdragstagare: true, revision: false },
    confirmedFigures: [],
    shareSales: { sales: [], figures: [], lossNotDeducted: 0 },
    warnings: [],
    sruBlockers: [],
  }
}

describe('every code the generator writes is a field of its blankett in the edition of its period', () => {
  it.each([
    ['2025-01-01', '2025-12-31'],
    ['2025-07-01', '2026-06-30'],
    ['2026-01-01', '2026-12-31'],
    ['2026-05-01', '2027-04-30'],
    ['2027-01-01', '2027-12-31'],
  ])('%s to %s', (start, end) => {
    const { table } = resolveInk2FieldTable(end)
    const sru = generateSRUSubmission(everyField(start, end)).blanketterSru
    const blocks = sru.split('#BLANKETTSLUT').slice(0, 3)
    expect(blocks).toHaveLength(3)
    for (const block of blocks) {
      const blankett = block.match(/#BLANKETT (INK2[RS]?)-/)?.[1] as Ink2Blankett
      const codes = [...block.matchAll(/#UPPGIFT (\d+) /g)].map((m) => m[1])
      expect(codes.length, blankett).toBeGreaterThan(2)
      for (const code of codes) {
        expect(table.byBlankett[blankett].has(code), `${blankett} ${code} in ${table.beskattningsperiod}`).toBe(true)
      }
    }
  })
})
