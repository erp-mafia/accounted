import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildIncomeTaxXbrlFiles, OUT_DIR } from '@/scripts/generate-income-tax-xbrl-map'
import { INK2_FIELD_TABLES, ink2Beskattningsperiod } from '@/lib/reports/ink2/field-table'
import { INK2R_ASSET_CODES, INK2R_EQUITY_LIABILITY_CODES, INK2R_INCOME_CODES, INK2R_SIGN_TWINS } from '@/lib/reports/ink2/types'
import { incomeTaxXbrlTaxonomy, incomeTaxXbrlVersions, type IncomeTaxXbrlTaxonomy } from '../element-map'
import { TAXONOMY_USAGE_PERIODS, taxonomyFor } from '../taxonomy'

function ink2(version: string): IncomeTaxXbrlTaxonomy {
  const taxonomy = incomeTaxXbrlTaxonomy('INK2', version)
  if (!taxonomy) throw new Error(`no INK2 ${version}`)
  return taxonomy
}

/** The first and last day a räkenskapsår of the beskattningsperiod ('2026P4') can end on. */
function periodEnds(period: string): [string, string] {
  const year = period.slice(0, 4)
  const bounds: Record<string, [string, string]> = {
    P1: ['01-01', '04-30'],
    P2: ['05-01', '06-30'],
    P3: ['07-01', '08-31'],
    P4: ['09-01', '12-31'],
  }
  const [from, to] = bounds[period.slice(4)]
  return [`${year}-${from}`, `${year}-${to}`]
}

describe('the generated maps', () => {
  it('are what the generator derives from the committed official files', async () => {
    const files = await buildIncomeTaxXbrlFiles()
    expect(Object.keys(files).sort()).toEqual(['ink2-elements.json', 'taxonomy-periods.json'])
    for (const [name, json] of Object.entries(files)) {
      expect(readFileSync(join(process.cwd(), OUT_DIR, name), 'utf8'), name).toBe(json)
    }
  })
})

describe('taxonomyFor', () => {
  it("gives INK2 the version Skatteverket's table names for the räkenskapsår's last day", () => {
    expect(taxonomyFor('INK2', '2026-12-31')?.taxonomyVersion).toBe('2026-08-31')
    expect(taxonomyFor('INK2', '2026-09-01')?.taxonomyVersion).toBe('2026-08-31')
    expect(taxonomyFor('INK2', '2026-08-31')?.taxonomyVersion).toBe('2024-09-12')
    expect(taxonomyFor('INK2', '2025-12-31')?.taxonomyVersion).toBe('2024-09-12')
    expect(taxonomyFor('INK2', '2024-09-01')?.taxonomyVersion).toBe('2024-09-12')
    expect(taxonomyFor('INK2', '2024-08-31')?.taxonomyVersion).toBe('2022-09-12')
    expect(taxonomyFor('INK2', '2020-09-01')?.taxonomyVersion).toBe('2022-05-24')
  })

  it('has nothing before the earliest period the service takes: 2020P4 for INK2, 2024P4 for INK3', () => {
    expect(taxonomyFor('INK2', '2020-08-31')).toBeNull()
    expect(taxonomyFor('INK3', '2024-08-31')).toBeNull()
    expect(taxonomyFor('INK3', '2024-12-31')?.taxonomyVersion).toBe('2024-09-12')
    expect(taxonomyFor('INK3', '2027-06-30')?.taxonomyVersion).toBe('2026-08-31')
  })

  it('refuses a date that is not YYYY-MM-DD', () => {
    expect(() => taxonomyFor('INK2', '20261231')).toThrow(/YYYY-MM-DD/)
  })

  it("agrees with the table's own period column: each row's räkenskapsår ends are its beskattningsperioder", () => {
    for (const row of TAXONOMY_USAGE_PERIODS) {
      const [first, last] = row.perioder.split(' -').map((part) => part.trim())
      expect(ink2Beskattningsperiod(row.rakenskapsarSlutarFrom), row.perioder).toBe(first)
      if (row.rakenskapsarSlutarTom === null) expect(last, row.perioder).toBe('')
      else expect(ink2Beskattningsperiod(row.rakenskapsarSlutarTom), row.perioder).toBe(last)
    }
  })
})

describe('the INK2 element map', () => {
  it('holds the two versions the INK2 engine files for: 2024-09-12 and 2026-08-31', () => {
    expect(incomeTaxXbrlVersions('INK2')).toEqual(['2024-09-12', '2026-08-31'])
    expect(incomeTaxXbrlTaxonomy('INK2', '2022-09-12')).toBeNull()
    expect(incomeTaxXbrlTaxonomy('INK3', '2026-08-31')).toBeNull()
  })

  // The SKV269 field tables (lib/reports/ink2/field-table.ts) are every code
  // the SRU file can carry, per utgåva; the workbook is the XBRL's. Each
  // edition is the utgåva Skatteverket's table pairs with one version.
  for (const [edition, table] of Object.entries(INK2_FIELD_TABLES)) {
    it(`maps every field code of the SKV269 ${edition} edition, and nothing else, to an element`, () => {
      const utgava = table.source.files.find((file) => file.blankett === 'INK2')?.file.match(/^INK2_SKV2002-(\d+)-/)?.[1]
      const usage = TAXONOMY_USAGE_PERIODS.find((row) => row.blankett === 'INK2' && row.utgava === utgava)
      if (!usage) throw new Error(`no taxonomy version for INK2 utgåva ${utgava}`)
      // The edition covers the same periods as the version it is paired with.
      for (const period of table.covers) {
        for (const end of periodEnds(period)) expect(taxonomyFor('INK2', end)?.taxonomyVersion, `${period} ${end}`).toBe(usage.taxonomyVersion)
      }
      const taxonomy = ink2(usage.taxonomyVersion)
      const sruCodes = new Set(table.fields.map((field) => field.code))
      // INK2 90 "Övriga upplysningar på bilaga" is a tick box the taxonomy
      // leaves out for its free text (99): "Denna kryssruta har vi utelämnat i
      // INK2-taxonomin då möjlighet finns att skriva in fritext" (Guide till
      // taxonomin för Inkomstdeklaration 2, 2026-08-31, 2.1.3).
      expect([...sruCodes].filter((code) => !taxonomy.byCode.has(code))).toEqual(['90'])
      expect([...taxonomy.byCode.keys()].filter((code) => !sruCodes.has(code))).toEqual(['99'])
      expect(taxonomy.byCode.get('99')?.element.datatype).toBe('xbrli:stringItemType')
    })
  }

  for (const version of ['2024-09-12', '2026-08-31']) {
    describe(version, () => {
      const taxonomy = ink2(version)

      it('files each plus and minus box pair into one signed element, as the workbook pairs them', () => {
        const signed = taxonomy.elements
          .filter((element) => element.codes.some((code) => code.role === 'minus'))
          .map((element) => element.codes.map((code) => `${code.code}${code.role === 'plus' ? '+' : '-'}`).join(' '))
        expect(signed).toEqual([
          '7411+ 7510-',
          '7414+ 7518-',
          '7415+ 7519-',
          '7423+ 7530-',
          '7416+ 7520-',
          '7421+ 7526-',
          '7422+ 7527-',
          '7450+ 7650+ 7550- 7750-',
          '7666+ 7765-',
          '7661+ 7760-',
          '7663+ 7762-',
          '7670+ 7770-',
        ])
      })

      it("keeps 7420 and 7525 apart: two elements of 0 and up, though the engine's sign twins pair them", () => {
        const aterforing = taxonomy.byCode.get('7420')!
        const avsattning = taxonomy.byCode.get('7525')!
        expect(aterforing.element.name).toBe('ForandringPeriodiseringsfondAterforing')
        expect(avsattning.element.name).toBe('ForandringPeriodiseringsfondAvsattning')
        expect([aterforing.role, avsattning.role, aterforing.element.min, avsattning.element.min]).toEqual(['value', 'value', 0, 0])
        // Every other twin of the engine is one signed element.
        for (const [positive, negative] of INK2R_SIGN_TWINS) {
          if (positive === '7420') continue
          expect(taxonomy.byCode.get(positive)?.element.name, positive).toBe(taxonomy.byCode.get(negative)?.element.name)
        }
      })

      it('has one repeated element, AretsResultat, on INK2R 3.26/3.27 and INK2S 4.1/4.2', () => {
        expect(taxonomy.elements.filter((element) => element.rows.length > 1).map((element) => element.name)).toEqual(['AretsResultat'])
        const arets = taxonomy.byName.get('AretsResultat')!
        expect(arets.codes).toEqual([
          { code: '7450', role: 'plus' },
          { code: '7650', role: 'plus' },
          { code: '7550', role: 'minus' },
          { code: '7750', role: 'minus' },
        ])
        // It is the total of the income statement and a term of the tax result.
        expect(taxonomy.elements.filter((element) => element.summations.some((sum) => sum.total === 'AretsResultat')).length).toBeGreaterThan(20)
        expect(arets.summations).toEqual([{ total: 'OverskottEllerUnderskott', weight: 1 }])
      })

      it('files the ja and nej boxes of the upplysningar om årsredovisningen as one boolean each', () => {
        expect(taxonomy.byCode.get('8040')).toMatchObject({ role: 'true', element: { name: 'UppdragstagareRedovisningskonsultBitrattUpprattandeArsredovisning', datatype: 'xbrli:booleanItemType' } })
        expect(taxonomy.byCode.get('8041')).toMatchObject({ role: 'false', element: { name: 'UppdragstagareRedovisningskonsultBitrattUpprattandeArsredovisning' } })
        expect(taxonomy.byCode.get('8044')).toMatchObject({ role: 'true', element: { name: 'ArsredovisningForemalRevision' } })
        expect(taxonomy.byCode.get('8045')).toMatchObject({ role: 'false', element: { name: 'ArsredovisningForemalRevision' } })
      })

      it('makes the organisationsnummer and the räkenskapsår the mandatory elements (Tillämpningsanvisning 2.3.1)', () => {
        expect(taxonomy.elements.filter((element) => element.mandatory).map((element) => `${element.name} ${element.faltkod}`)).toEqual([
          'Organisationsnummer PersOrgNr',
          'RakenskapsarForstaDag 7011',
          'RakenskapsarSistaDag 7012',
        ])
      })

      it("reports the balance sheet at the balansdag and the year's figures over the räkenskapsår", () => {
        for (const code of [...INK2R_ASSET_CODES, ...INK2R_EQUITY_LIABILITY_CODES, '8020', '8021', '8026']) {
          expect(taxonomy.byCode.get(code)?.element.periodType, code).toBe('instant')
        }
        for (const code of [...INK2R_INCOME_CODES, '7104', '7114', '7132', '7133', '7650', '7670', '8022']) {
          expect(taxonomy.byCode.get(code)?.element.periodType, code).toBe('duration')
        }
      })

      it('excludes 1.4 and 1.5 särskild löneskatt from each other when the other is not 0', () => {
        expect(taxonomy.byCode.get('7132')?.element.excludedWhenNonZero).toBe('NegativtUnderlagForSarskildLoneskattPaPensionskostnader')
        expect(taxonomy.byCode.get('7133')?.element.excludedWhenNonZero).toBe('PositivtUnderlagForSarskildLoneskattPaPensionskostnader')
      })

      it('binds every prefix an element uses to its namespace, and schemaRefs the package entry point', () => {
        const prefixes = new Set(taxonomy.elements.map((element) => element.prefix))
        expect(Object.keys(taxonomy.namespaces).sort()).toEqual([...prefixes].sort())
        expect(taxonomy.entryPoint).toBe(`http://xbrl.taxonomier.se/se/fr/tax/ink2/rink2/${version}/se-ink2-rink2-${version}.xsd`)
      })
    })
  }

  it('differs between the versions in one element: 1.16 gåva (1581) from 2026-08-31, where 2024-09-12 has förnybar el (1582)', () => {
    const older = ink2('2024-09-12')
    const newer = ink2('2026-08-31')
    const names = (taxonomy: IncomeTaxXbrlTaxonomy) => new Set(taxonomy.elements.map((element) => element.name))
    expect([...names(newer)].filter((name) => !names(older).has(name))).toEqual(['UnderlagForSkattereduktionForGava'])
    expect([...names(older)].filter((name) => !names(newer).has(name))).toEqual(['UnderlagForSkattereduktionForFornybarEl'])
    expect(newer.byCode.get('1581')?.element.name).toBe('UnderlagForSkattereduktionForGava')
    expect(older.byCode.get('1582')?.element.datatype).toBe('num:energyItemType')
  })
})
