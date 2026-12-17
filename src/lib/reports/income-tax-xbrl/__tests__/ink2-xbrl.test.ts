import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { XMLValidator } from 'fast-xml-parser'
import { describe, expect, it } from 'vitest'
import { generateSRUSubmission } from '@/lib/reports/ink2/sru-generator'
import { INK2R_ASSET_CODES, INK2R_EQUITY_LIABILITY_CODES, INK2R_INCOME_CODES, type INK2Declaration } from '@/lib/reports/ink2/types'
import type { Ink2ConfirmedFigure, Ink2ConfirmedFigureCode } from '@/lib/reports/ink2/confirmed-figures'
import { sruSubmitterAddressProblem } from '@/lib/reports/sru/submitter-address'
import { incomeTaxXbrlTaxonomy } from '../element-map'
import {
  buildInk2Xbrl,
  IncomeTaxXbrlPeriodNotSupportedError,
  IncomeTaxXbrlRefusedError,
  ink2XbrlTaxonomyFor,
} from '../ink2-xbrl'
import { factLines, parseInstance } from './parse-instance'

const EXAMPLES = join(process.cwd(), 'docs', 'reference', 'inkomstdeklaration', 'exempel')

interface DeclarationInput {
  start: string
  end: string
  orgNumber: string
  ink2?: Partial<Record<'7104' | '7114' | '7132' | '7133', number>>
  ink2r?: Record<string, number>
  ink2s?: Record<string, number>
  confirmed?: Array<{ code: Ink2ConfirmedFigureCode; blankett: 'INK2' | 'INK2S'; amount: number | null }>
  upplysningar?: INK2Declaration['arsredovisningUpplysningar']
  sruBlockers?: string[]
  postalCode?: string | null
}

const INK2S_AMOUNT_CODES = [
  '7650', '7750', '7651', '7652', '7653', '7753', '7754', '7654', '7673',
  '7755', '7656', '7658', '7757', '7758', '7660',
  '7763', '7671', '7672', '7666', '7765', '7670', '7770',
]

/** A declaration with every box at 0 but the ones given, the way the engine fills one. */
function declaration(input: DeclarationInput): INK2Declaration {
  const sru = (iso: string) => iso.replace(/-/g, '')
  const zeros = (codes: readonly string[]) => Object.fromEntries(codes.map((code) => [code, 0]))
  const confirmedFigures = (input.confirmed ?? []).map(
    (figure): Ink2ConfirmedFigure => ({
      code: figure.code,
      blankett: figure.blankett,
      ruta: '',
      label: '',
      guidance: '',
      proposal: null,
      accounts: [],
      assets: [],
      withoutPlan: [],
      confirmed: figure.amount,
    }),
  )
  return {
    fiscalYear: { id: 'fy', name: 'Räkenskapsår', start: input.start, end: input.end, isClosed: true },
    ink2: { '7011': sru(input.start), '7012': sru(input.end), '7104': 0, '7114': 0, '7132': 0, '7133': 0, ...input.ink2 },
    ink2r: { ...zeros([...INK2R_ASSET_CODES, ...INK2R_EQUITY_LIABILITY_CODES, ...INK2R_INCOME_CODES]), ...input.ink2r } as unknown as INK2Declaration['ink2r'],
    ink2s: { '7011': sru(input.start), '7012': sru(input.end), ...zeros(INK2S_AMOUNT_CODES), ...input.ink2s } as unknown as INK2Declaration['ink2s'],
    breakdown: {} as INK2Declaration['breakdown'],
    totals: { totalAssets: 0, totalEquityLiabilities: 0, operatingResult: 0, aretsResultat: 0 },
    resultWithOre: 0,
    resultNotInEquity: 0,
    companyInfo: {
      companyName: 'Exempel AB',
      orgNumber: input.orgNumber,
      entityType: 'aktiebolag',
      addressLine1: 'Gatan 1',
      postalCode: input.postalCode === undefined ? '11122' : input.postalCode,
      city: 'Stockholm',
      email: 'info@example.com',
    },
    arsredovisningUpplysningar: input.upplysningar ?? { uppdragstagare: null, revision: null },
    confirmedFigures,
    shareSales: { sales: [], figures: [], lossNotDeducted: 0 },
    fieldTableEdition: input.end >= '2026-09-01' ? '2026P4' : '2025P4',
    warnings: [...(input.sruBlockers ?? [])],
    sruBlockers: [...(input.sruBlockers ?? [])],
  }
}

/**
 * Skatteverket's example 1 for taxonomy 2024-09-12 (exempel-1-ink2-2024-09-12_rev20251119.xbrl),
 * as the boxes of the form: page 1 1.1 and 1.4, the räkenskapsschema, the
 * tax adjustments, 4.17 and 4.21 confirmed, and the upplysningar om
 * årsredovisningen.
 */
const EXAMPLE_2024: DeclarationInput = {
  start: '2024-01-01',
  end: '2024-12-31',
  orgNumber: '556432-3419',
  ink2: { '7104': 677000, '7132': 169000 },
  ink2r: {
    '7214': 3200000, '7215': 500000, '7230': 300000, '7243': 250000, '7251': 80000, '7281': 150000,
    '7301': 25000, '7302': 2130000, '7321': 100000, '7352': 2000000, '7360': 30000, '7365': 45000, '7368': 150000,
    '7410': 3900000, '7411': 23000, '7512': 2100000, '7513': 225000, '7514': 600000, '7515': 215000,
    '7522': 65000, '7419': 50000, '7525': 100000, '7528': 147000, '7450': 521000,
  },
  ink2s: { '7650': 521000, '7651': 147000, '7653': 10000, '7754': 1000, '7670': 677000 },
  confirmed: [
    { code: '8020', blankett: 'INK2S', amount: 80000 },
    { code: '8022', blankett: 'INK2S', amount: 169000 },
  ],
  upplysningar: { uppdragstagare: true, revision: false },
}

/** Skatteverket's example 1 for taxonomy 2026-08-31 (exempel-1-ink2-2026-08-31.xbrl), as the boxes of the form. */
const EXAMPLE_2026: DeclarationInput = {
  start: '2026-01-01',
  end: '2026-12-31',
  orgNumber: '559111-1234',
  ink2: { '7104': 86425 },
  ink2r: {
    '7233': 1700421, '7281': 7892838, '7301': 100000, '7302': 9469456, '7369': 1, '7368': 17802, '7370': 6000,
    '7513': 21703, '7514': 9875, '7414': 1565217, '7416': 989744, '7417': 126645, '7528': 17802, '7450': 2632226,
  },
  ink2s: { '7650': 2632226, '7651': 17802, '7753': 1565217, '7754': 989744, '7763': 8642, '7670': 86425 },
  confirmed: [{ code: '1581', blankett: 'INK2', amount: 20000 }],
}

function example(file: string): ReturnType<typeof parseInstance> {
  return parseInstance(readFileSync(join(EXAMPLES, file), 'utf8'))
}

describe('buildInk2Xbrl against Skatteverket\'s examples', () => {
  it('files example 1 for 2024-09-12 fact for fact, but the one figure the engine has no box for', () => {
    const ours = parseInstance(buildInk2Xbrl(declaration(EXAMPLE_2024)))
    const theirs = example('exempel-1-ink2-2024-09-12_rev20251119.xbrl')
    // 80 Underlag för fastighetsavgift, småhus/ägarlägenhet is prefilled by
    // Skatteverket ("Uppgifter som är förifyllda är underlag för
    // fastighetsavgift och fastighetsskatt", Utvecklarportalen,
    // Inkomstdeklaration 2-4, Översikt); the INK2 engine has no box for it.
    const theirsFiled = factLines({
      ...theirs,
      facts: theirs.facts.filter((fact) => fact.name !== 'UnderlagForFastighetsavgiftForSmahusAgarlagenhet'),
    })
    expect(factLines(ours)).toEqual(theirsFiled)
    expect(ours.schemaRefs).toEqual(theirs.schemaRefs)
    expect(Object.values(ours.contexts).map((context) => [context.scheme, context.identifier])).toEqual(
      Object.values(theirs.contexts).map((context) => [context.scheme, context.identifier]),
    )
  })

  it('files example 1 for 2026-08-31 fact for fact, where the example keeps to the workbook', () => {
    const ours = parseInstance(buildInk2Xbrl(declaration(EXAMPLE_2026)))
    const theirs = example('exempel-1-ink2-2026-08-31.xbrl')
    // Where the example and Skatteverket's workbook differ, the workbook wins:
    //   - Organisationsnummer is "NNNNNNNNNK (N=0-9,K=kontrollsiffra)", ten
    //     digits; the example writes 559111-1234.
    //   - RakenskapsarSistaDag is "(obligatoriskt fält)" (and the
    //     räkenskapsår is mandatory, Tillämpningsanvisning 2.3.1); the example
    //     leaves it out.
    //   - The balance sheet is at the räkenskapsår's end, the moment the
    //     workbook's instant elements describe ("vid beskattningsårets
    //     utgång"), as in the 2024-09-12 example; this example puts BALANS0
    //     on the first day, 2026-01-01.
    const balans = Object.entries(theirs.contexts).find(([, context]) => 'instant' in context.period)!
    expect(balans[1].period).toEqual({ instant: '2026-01-01' })
    const corrected = factLines({
      ...theirs,
      contexts: { ...theirs.contexts, [balans[0]]: { ...balans[1], period: { instant: '2026-12-31' } } },
      facts: theirs.facts.map((fact) => (fact.name === 'Organisationsnummer' ? { ...fact, value: fact.value.replace('-', '') } : fact)),
    })
    const ourLines = factLines(ours)
    const sistaDag = ourLines.filter((line) => line.includes('}RakenskapsarSistaDag '))
    expect(sistaDag).toEqual(['{http://www.taxonomier.se/se/fr/cd-base/2021-10-31}RakenskapsarSistaDag 2026-01-01..2026-12-31 = 2026-12-31'])
    expect(ourLines.filter((line) => !sistaDag.includes(line))).toEqual(corrected)
    // The example writes the entry point with https; the specification and
    // the package say http ("Sökväg filer http://xbrl.taxonomier.se/se/fr/tax/ink2/rink2/2026-08-31/",
    // Specifikation av taxonomi för Inkomstdeklaration 2, 3.2.6), and the
    // package catalog maps both to the same files.
    expect(theirs.schemaRefs).toEqual(['https://xbrl.taxonomier.se/se/fr/tax/ink2/rink2/2026-08-31/se-ink2-rink2-2026-08-31.xsd'])
    expect(ours.schemaRefs).toEqual(['http://xbrl.taxonomier.se/se/fr/tax/ink2/rink2/2026-08-31/se-ink2-rink2-2026-08-31.xsd'])
  })
})

describe('buildInk2Xbrl', () => {
  const xml = buildInk2Xbrl(declaration(EXAMPLE_2024))
  const parsed = parseInstance(xml)

  it('is well-formed UTF-8 XML with the instance declaration', () => {
    expect(XMLValidator.validate(xml)).toBe(true)
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<xbrli:xbrl ')).toBe(true)
  })

  it('names the räkenskapsår period0 and the balansdag balans0, one of each, with the company as identifier (Tillämpningsanvisning 2.10)', () => {
    expect(parsed.contexts).toEqual({
      period0: { scheme: 'http://www.skatteverket.se', identifier: '5564323419', period: { startDate: '2024-01-01', endDate: '2024-12-31' } },
      balans0: { scheme: 'http://www.skatteverket.se', identifier: '5564323419', period: { instant: '2024-12-31' } },
    })
    expect(parsed.units).toEqual({ SEK: 'iso4217:SEK' })
  })

  it('files every amount in whole kronor with decimals="0" in SEK (2.4) and each element once per context (2.2.1)', () => {
    const amounts = parsed.facts.filter((fact) => fact.unitRef !== null)
    expect(amounts.length).toBeGreaterThan(30)
    for (const fact of amounts) {
      expect([fact.unitRef, fact.decimals], fact.name).toEqual(['SEK', '0'])
      expect(fact.value, fact.name).toMatch(/^-?\d+$/)
    }
    const keys = parsed.facts.map((fact) => `${fact.concept} ${fact.contextRef}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('declares only the namespaces it uses (2.11)', () => {
    const used = new Set(parsed.facts.map((fact) => fact.prefix))
    expect(Object.keys(parsed.namespaces).sort()).toEqual([...used, 'iso4217', 'link', 'xbrli', 'xlink'].sort())
  })

  it('files årets resultat once, from INK2R and INK2S together', () => {
    expect(parsed.facts.filter((fact) => fact.name === 'AretsResultat').map((fact) => fact.value)).toEqual(['521000'])
    const loss = parseInstance(
      buildInk2Xbrl(
        declaration({
          start: '2025-01-01',
          end: '2025-12-31',
          orgNumber: '556432-3419',
          ink2: { '7114': 1000 },
          ink2r: { '7281': 9000, '7301': 25000, '7302': -16000, '7513': 1000, '7550': 1000 },
          ink2s: { '7750': 1000, '7770': 1000 },
        }),
      ),
    )
    expect(loss.facts.filter((fact) => ['AretsResultat', 'OverskottEllerUnderskott', 'UnderskottAvNaringsverksamhet'].includes(fact.name)).map((fact) => `${fact.name} ${fact.value}`)).toEqual([
      'UnderskottAvNaringsverksamhet 1000',
      'AretsResultat -1000',
      'OverskottEllerUnderskott -1000',
    ])
  })

  it('files a share sale\'s INK2S 4.7 boxes under their elements, in the tax result\'s Summeringsterm', () => {
    // Example 1 with a bokförd vinst of 5 000 kr on näringsbetingade andelar
    // (4.7 a, taken out of the tax result) in its financial income and cash.
    const sale = parseInstance(
      buildInk2Xbrl(
        declaration({
          ...EXAMPLE_2024,
          ink2r: { ...EXAMPLE_2024.ink2r, '7281': 155000, '7302': 2135000, '7416': 5000, '7450': 526000 },
          ink2s: { ...EXAMPLE_2024.ink2s, '7650': 526000, '7755': 5000 },
        }),
      ),
    )
    const value = (name: string) => sale.facts.find((fact) => fact.name === name)?.value
    expect(value('BokfordVinstAvyttringDelagarratter')).toBe('5000')
    expect(value('AretsResultat')).toBe('526000')
    expect(value('OverskottEllerUnderskott')).toBe('677000')
  })

  it('files the upplysningar om årsredovisningen as booleans and nothing when they are not known', () => {
    expect(parsed.facts.filter((fact) => fact.value === 'true' || fact.value === 'false').map((fact) => `${fact.name} ${fact.value}`)).toEqual([
      'UppdragstagareRedovisningskonsultBitrattUpprattandeArsredovisning true',
      'ArsredovisningForemalRevision false',
    ])
    const unknown = parseInstance(buildInk2Xbrl(declaration({ ...EXAMPLE_2024, upplysningar: { uppdragstagare: null, revision: null } })))
    expect(unknown.facts.some((fact) => fact.value === 'true' || fact.value === 'false')).toBe(false)
  })

  it('files a confirmed figure only once it is confirmed', () => {
    const unconfirmed = parseInstance(
      buildInk2Xbrl(declaration({ ...EXAMPLE_2024, confirmed: [{ code: '8020', blankett: 'INK2S', amount: null }, { code: '8022', blankett: 'INK2S', amount: 169000 }] })),
    )
    expect(unconfirmed.facts.some((fact) => fact.name.includes('VardeminskningsavdragSomFinnsVidPeriodensUtgangAvseendeByggnader'))).toBe(false)
    expect(unconfirmed.facts.some((fact) => fact.name === 'Pensionskostnader')).toBe(true)
  })

  it('files the same figures as the SRU file of the same declaration', () => {
    const sru = generateSRUSubmission(declaration(EXAMPLE_2024)).blanketterSru
    const taxonomy = incomeTaxXbrlTaxonomy('INK2', '2024-09-12')!
    const expected = new Map<string, Map<string, number | boolean>>()
    let blankett = ''
    for (const line of sru.split('\r\n')) {
      const form = line.match(/^#BLANKETT (INK2[RS]?)-/)
      if (form) blankett = form[1]
      const uppgift = line.match(/^#UPPGIFT (\d+) (\S+)$/)
      if (!uppgift || uppgift[1] === '7011' || uppgift[1] === '7012') continue
      const { element, role } = taxonomy.byCode.get(uppgift[1])!
      const perBlankett = expected.get(element.name) ?? new Map<string, number | boolean>()
      if (role === 'true' || role === 'false') perBlankett.set(blankett, role === 'true')
      else perBlankett.set(blankett, (Number(perBlankett.get(blankett) ?? 0)) + (role === 'minus' ? -1 : 1) * Number(uppgift[2]))
      expected.set(element.name, perBlankett)
    }
    const fromSru = [...expected].map(([name, perBlankett]) => {
      expect(new Set(perBlankett.values()).size, name).toBe(1)
      return `${name} ${[...perBlankett.values()][0]}`
    })
    const mandatory = new Set(['Organisationsnummer', 'RakenskapsarForstaDag', 'RakenskapsarSistaDag'])
    expect(parsed.facts.filter((fact) => !mandatory.has(fact.name)).map((fact) => `${fact.name} ${fact.value}`).sort()).toEqual(fromSru.sort())
  })
})

describe('buildInk2Xbrl refuses', () => {
  it("the declaration's blockers, as the SRU file does", () => {
    const blocker = 'Balansräkningen är inte i balans. Tillgångar: 10 kr, Eget kapital och skulder: 0 kr (differens: 10 kr).'
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, sruBlockers: [blocker] }))).toThrow(IncomeTaxXbrlRefusedError)
    try {
      buildInk2Xbrl(declaration({ ...EXAMPLE_2024, sruBlockers: [blocker] }))
    } catch (err) {
      expect((err as IncomeTaxXbrlRefusedError).reasons).toEqual([blocker])
      expect((err as IncomeTaxXbrlRefusedError).code).toBe('TAX_DECL_XBRL_REFUSED')
    }
  })

  it('but not the postal address only INFO.SRU carries: the API takes none', () => {
    const addressProblem = sruSubmitterAddressProblem({ postalCode: null, city: 'Stockholm' })!
    expect(addressProblem).toContain('SRU-filen')
    const xml = buildInk2Xbrl(declaration({ ...EXAMPLE_2024, postalCode: null, sruBlockers: [addressProblem] }))
    expect(parseInstance(xml).facts.length).toBeGreaterThan(30)
  })

  it('1.4 and 1.5 both filled, in one sentence quoting the workbook', () => {
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, ink2: { '7104': 677000, '7132': 169000, '7133': 5000 } }))).toThrow(
      /^"Underlag för särskild löneskatt på pensionskostnader" och "Negativt underlag för särskild löneskatt på pensionskostnader" kan inte lämnas båda: Får ej förekomma om Negativt underlag/,
    )
  })

  it('an amount below the Min värde of its element', () => {
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, ink2: { '7104': -5, '7132': 169000 } }))).toThrow(
      'Fält 7104 "Överskott av näringsverksamhet" blir -5 kr, men Skatteverkets taxonomi tar inte emot under 0 kr i fältet.',
    )
  })

  it('a räkenskapsår before the taxonomy versions Accounted writes, pointing to the SRU file', () => {
    expect(ink2XbrlTaxonomyFor('2024-08-31')).toBeNull()
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, start: '2023-09-01', end: '2024-08-31' }))).toThrow(IncomeTaxXbrlPeriodNotSupportedError)
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, start: '2023-09-01', end: '2024-08-31' }))).toThrow(
      'Räkenskapsåret slutar 2024-08-31, och underlaget till Skatteverkets API skapas för räkenskapsår som slutar 2024-09-01 eller senare. Lämna deklarationen med SRU-filen i Skatteverkets e-tjänst Filöverföring i stället.',
    )
  })
})

describe('buildInk2Xbrl stops on a bug instead of filing it', () => {
  it('when INK2R and INK2S disagree on årets resultat', () => {
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, ink2s: { ...EXAMPLE_2024.ink2s, '7650': 520000 } }))).toThrow(
      'AretsResultat is 521000 on INK2R and 520000 on INK2S',
    )
  })

  it('when a total does not add up from its terms', () => {
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, ink2s: { ...EXAMPLE_2024.ink2s, '7670': 677001 } }))).toThrow(
      'OverskottEllerUnderskott is 677001, and its terms add up to 677000',
    )
  })

  it('when an amount is not whole kronor', () => {
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, ink2r: { ...EXAMPLE_2024.ink2r, '7281': 150000.5 } }))).toThrow(
      'INK2R 7281 is 150000.5, not whole kronor',
    )
  })

  it('when a box with an amount has no element', () => {
    expect(() => buildInk2Xbrl(declaration({ ...EXAMPLE_2024, ink2s: { ...EXAMPLE_2024.ink2s, '9999': 5 } }))).toThrow(
      'INK2S 9999 has no element in the INK2 taxonomy 2024-09-12',
    )
  })
})
