import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { INK3_FIELD_TABLES } from '@/lib/reports/ink3/field-table'
import { incomeTaxXbrlTaxonomy, incomeTaxXbrlVersions, type IncomeTaxXbrlTaxonomy } from '../element-map'
import { TAXONOMY_USAGE_PERIODS, taxonomyFor } from '../taxonomy'

function ink3(version: string): IncomeTaxXbrlTaxonomy {
  const taxonomy = incomeTaxXbrlTaxonomy('INK3', version)
  if (!taxonomy) throw new Error(`no INK3 ${version}`)
  return taxonomy
}

/** The ändamål of INK3SUF 1, as the workbook's domain members name them, with their boxes. */
const ANDAMAL = {
  '8820': 'se-mem-base:ReligiosVerksamhetMember',
  '8821': 'se-mem-base:SocialHjalpverksamhetMember',
  '8822': 'se-mem-base:IdrottMember',
  '8823': 'se-mem-base:OmsorgBarnUngdomMember',
  '8827': 'se-mem-base:PolitiskVerksamhetMember',
  '8828': 'se-mem-base:KulturMember',
  '8829': 'se-mem-base:UtbildningsverksamhetMember',
  '8830': 'se-mem-base:VetenskapligForskningMember',
  '8831': 'se-mem-base:SverigesForsvarKrisberedskapSamverkanMyndighetMember',
  '8832': 'se-mem-base:MiljovardMember',
  '8833': 'se-mem-base:SjukvardMember',
  '8619': 'se-mem-base:AnnanLikvardigVerksamhetMember',
}

describe('the INK3 element map', () => {
  it('holds both INK3 versions: 2024-09-12 and 2026-08-31', () => {
    expect(incomeTaxXbrlVersions('INK3')).toEqual(['2024-09-12', '2026-08-31'])
  })

  // The INK3 engine's SKV269 tables are every code its INK3R, INK3S and
  // INK3SUF carry, per utgåva; Skatteverket's table pairs each with a version.
  for (const [edition, table] of Object.entries(INK3_FIELD_TABLES)) {
    it(`maps every field code of the SKV269 ${edition} edition to an element of the version of its utgåva`, () => {
      const utgava = table.source.files.find((file) => file.blankett === 'INK3R')?.file.match(/^INK3R_SKV2003-(\d+)-/)?.[1]
      const usage = TAXONOMY_USAGE_PERIODS.find((row) => row.blankett === 'INK3' && row.utgava === utgava)
      if (!usage) throw new Error(`no taxonomy version for INK3 utgåva ${utgava}`)
      for (const period of table.covers) {
        expect(taxonomyFor('INK3', `${period.slice(0, 4)}-${{ P1: '04-30', P2: '06-30', P3: '08-31', P4: '12-31' }[period.slice(4)]}`)?.taxonomyVersion, period).toBe(usage.taxonomyVersion)
      }
      const taxonomy = ink3(usage.taxonomyVersion)
      expect(table.fields.filter((field) => !taxonomy.byCode.has(field.code)).map((field) => field.code)).toEqual([])
      // Every ticked box is a boolean or picks an ändamål; every amount is
      // monetary but the let-out kvadratmeter (8615), an area.
      for (const field of table.fields) {
        const mapped = taxonomy.byCode.get(field.code)!
        if (field.datatyp === 'Str_X') expect(['true', 'false', 'member'], field.code).toContain(mapped.role)
        if (field.datatyp === 'Numeriskt_A' || field.datatyp === 'Numeriskt_B') {
          expect(mapped.element.datatype, field.code).toBe(field.code === '8615' ? 'num:areaItemType' : 'xbrli:monetaryItemType')
        }
      }
    })
  }

  for (const version of ['2024-09-12', '2026-08-31']) {
    describe(version, () => {
      const taxonomy = ink3(version)

      it("files each ticked ändamål as a value of the List element, one tuple per ändamål", () => {
        for (const [code, member] of Object.entries(ANDAMAL)) {
          expect(taxonomy.byCode.get(code), code).toMatchObject({
            role: 'member',
            member,
            element: { name: 'ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaList', datatype: 'enum:enumerationItemType', tuple: 'ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaTuple' },
          })
        }
        expect(taxonomy.byName.get('ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaTuple')).toMatchObject({
          datatype: '',
          periodType: null,
          members: ['ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaList'],
        })
        expect(taxonomy.byCode.get('8620')?.element).toMatchObject({ datatype: 'xbrli:stringItemType', maxLength: 36 })
      })

      it('keeps the let-out share of a fastighet as a tuple of procent (0 to 1) and kvadratmeter, both required in it', () => {
        expect(taxonomy.byName.get('FastighetensUthyrdaDelTuple')?.members).toEqual(['FastighetensUthyrdaAndelTotalYta', 'FastighetensUthyrdaDelKvadratmeter'])
        expect(taxonomy.byCode.get('8614')?.element).toMatchObject({ datatype: 'xbrli:pureItemType', min: 0, max: 1, requiredInTuple: true, tuple: 'FastighetensUthyrdaDelTuple' })
        expect(taxonomy.byCode.get('8615')?.element).toMatchObject({ datatype: 'num:areaItemType', requiredInTuple: true, tuple: 'FastighetensUthyrdaDelTuple' })
      })

      it('lists the elements two parts of the form share, each box with its own limits where they differ', () => {
        expect(taxonomy.elements.filter((element) => element.rows.length > 1).map((element) => element.name).sort()).toEqual([
          'ForandringPeriodiseringsfondAterforing',
          'ForandringPeriodiseringsfondAvsattning',
          'GavorOchBidragISkattefriVerksamhet',
          'JusteradBokfordVinstForlust',
          'Medlemsavgifter',
          'MinskningAvSkattemassigtResultatMedAnledningAvOutnyttjatUnderskottFranForegaendeAr',
          'OkningAvSkattemassigtResultatMedAnledningAvBeraknadSchablonintaktPaFondandelarAgdaVidKalenderaretsIngang',
          'OkningAvSkattemassigtResultatMedAnledningAvBeraknadSchablonintaktPaPeriodiseringsfonderVidBeskattningsaretsIngang',
          'OkningAvSkattemassigtResultatMedAnledningAvUppraknatBeloppVidAterforingAvPeriodiseringsfond',
        ])
        expect(taxonomy.byCode.get('8640')?.element.name).toBe(taxonomy.byCode.get('8650')?.element.name)
        // INK3S takes a negative outnyttjat underskott, INK3K does not.
        expect(taxonomy.byCode.get('8787')).toMatchObject({ min: -999999999999 })
        expect(taxonomy.byCode.get('8705')).toMatchObject({ min: 0 })
      })

      it('makes the organisationsnummer and the räkenskapsår the mandatory elements', () => {
        expect(taxonomy.elements.filter((element) => element.mandatory).map((element) => `${element.name} ${element.faltkod}`)).toEqual([
          'Organisationsnummer PersOrgNr',
          'RakenskapsarForstaDag 7011',
          'RakenskapsarSistaDag 7012',
        ])
      })

      it('binds the prefixes of its elements and of the ändamål members, and schemaRefs the package entry point', () => {
        expect(Object.keys(taxonomy.namespaces).sort()).toEqual(['se-cd-base', 'se-gen-base', 'se-ink3-ext', 'se-mem-base', 'se-tax-base'])
        expect(taxonomy.entryPoint).toBe(`http://xbrl.taxonomier.se/se/fr/tax/ink3/rink3/${version}/se-ink3-rink3-${version}.xsd`)
      })
    })
  }

  // Skatteverket's examples for INK3 (taxonomier.se, byte-identical under
  // docs/reference/inkomstdeklaration/exempel/): every fact and tuple they
  // write is an element of the map of their version, in the context its
  // period type says.
  for (const [file, version] of [
    ['exempel-1-ink3-2024-09-12_rev20251119.xbrl', '2024-09-12'],
    ['exempel-1-ink3-2026-08-31.xbrl', '2026-08-31'],
  ] as const) {
    it(`has every element Skatteverket's example ${file} writes`, () => {
      const xml = readFileSync(join(process.cwd(), 'docs', 'reference', 'inkomstdeklaration', 'exempel', file), 'utf8')
      const taxonomy = ink3(version)
      const contexts = new Map(
        [...xml.matchAll(/<xbrli:context id="([^"]+)">([\s\S]*?)<\/xbrli:context>/g)].map(([, id, body]) => [id, body.includes('<xbrli:instant>') ? 'instant' : 'duration']),
      )
      const written = [...xml.matchAll(/<(se-[a-z0-9-]+):([A-Za-z0-9]+)(\s[^>]*)?>/g)].map(([, prefix, name, attrs]) => ({ prefix, name, context: attrs?.match(/contextRef="([^"]+)"/)?.[1] }))
      expect(written.length).toBeGreaterThan(40)
      for (const fact of written) {
        const element = taxonomy.byName.get(fact.name)
        expect(element?.prefix, fact.name).toBe(fact.prefix)
        if (fact.context) expect(element?.periodType, fact.name).toBe(contexts.get(fact.context))
        else expect(element?.members, fact.name).toBeDefined()
      }
    })
  }

  it('differs between the versions in 1.15 (gåva 1581 from 2026-08-31, förnybar el 1582 before) and 2026-08-31\'s Pensionskostnader (8037)', () => {
    const names = (taxonomy: IncomeTaxXbrlTaxonomy) => new Set(taxonomy.elements.map((element) => element.name))
    const older = names(ink3('2024-09-12'))
    const newer = names(ink3('2026-08-31'))
    expect([...newer].filter((name) => !older.has(name)).sort()).toEqual(['Pensionskostnader', 'UnderlagForSkattereduktionForGava'])
    expect([...older].filter((name) => !newer.has(name))).toEqual(['UnderlagForSkattereduktionForFornybarEl'])
    expect(ink3('2026-08-31').byCode.get('8037')?.element.name).toBe('Pensionskostnader')
  })
})
