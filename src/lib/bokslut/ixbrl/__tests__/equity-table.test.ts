/**
 * The equity table both documents print (document/equity-table.ts), under
 * each taxonomy: the K2 and the K3 registry name the movement concepts
 * alike, so what one document tags the other tags the same way. The K2
 * document's own tests (k2-equity-table.test.ts) reach the table through
 * the report's specification; these call it with the posts directly.
 */
import { describe, expect, it } from 'vitest'
import { renderEquityTable } from '../document/equity-table'
import { FactWriter } from '../document/ix'
import { CSS } from '../document/layout'
import { getEntryPoint } from '../taxonomy/entry-points'
import { getConcept, getRegistry } from '../taxonomy/registry'
import type { K3EquityInput, K3EquityPost } from '../types'

const post = (
  concept: string,
  label: string,
  opening: number,
  movements: Record<string, number>,
): K3EquityPost => ({
  concept,
  label,
  bound: false,
  opening,
  closing: opening + Object.values(movements).reduce((sum, amount) => sum + amount, 0),
  movements,
})

function render(entryPointId: string, kinds: K3EquityInput['kinds'], posts: K3EquityPost[], rowLabels?: 'k3') {
  const entryPoint = getEntryPoint(entryPointId)
  const registry = getRegistry(entryPoint.registryId)
  const writer = new FactWriter(entryPoint, registry, '556999-9997')
  writer.addDurationContext('period0', '2025-01-01', '2025-12-31')
  writer.addInstantContext('balans0', '2025-12-31')
  writer.addInstantContext('balans1', '2024-12-31')
  const warnings: string[] = []
  const table = renderEquityTable(writer, registry, { kinds, rowLabels }, posts, { period: 'period0', opening: 'balans1', closing: 'balans0' }, warnings)
  return { table, warnings }
}

/** The facts of a concept as context → value, a sign="-" read as a leading minus. */
function facts(table: string, name: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of table.matchAll(/<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)) {
    if (!match[1].includes(`name="se-gen-base:${name}"`)) continue
    const context = /contextRef="([^"]+)"/.exec(match[1])?.[1] ?? ''
    out[context] = `${/sign="-"/.test(match[1]) ? '-' : ''}${match[2].replace(/\s/g, '')}`
  }
  return out
}

/** A presentational minus sits right before the fact. */
function shownAsDecrease(table: string, name: string): boolean {
  const index = table.search(new RegExp(`<ix:nonFraction contextRef="period0" name="se-gen-base:${name}"`))
  expect(index).toBeGreaterThan(0)
  return table[index - 1] === '−'
}

/** The figures a row prints, a blank cell as null. */
function printedRow(table: string, label: string): Array<number | null> | undefined {
  for (const match of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    if (/<th>([^<]*)<\/th>/.exec(match[1])?.[1] !== label) continue
    return [...match[1].matchAll(/<td class="num">([\s\S]*?)<\/td>/g)].map((cell) => {
      const text = cell[1].replace(/<[^>]+>/g, '').replace(/\s/g, '')
      return text === '' ? null : Number(text.replace('−', '-'))
    })
  }
  return undefined
}

describe.each([
  ['K2', 'k2-ab-risbs-2024-09-12'],
  ['K3', 'k3-ab-risbs-2021-10-31'],
])('the equity table under the %s taxonomy', (_name, entryPointId) => {
  it('tags a fondemission out of the uppskrivningsfond with the concept both taxonomies spell without the l', () => {
    const { table, warnings } = render(entryPointId, [{ kind: 'fondemission', label: 'Fondemission' }], [
      post('Aktiekapital', 'Aktiekapital', 25_000, { fondemission: 50_000 }),
      post('Uppskrivningsfond', 'Uppskrivningsfond', 80_000, { fondemission: -50_000 }),
    ])
    expect(warnings).toEqual([])
    expect(facts(table, 'ForandringEgetKapitalAktiekapitalFondemission')).toEqual({ period0: '50000' })
    // "Minskning av uppskrivningsfond vid fondemission": a positive fact, shown with a minus.
    expect(facts(table, 'ForandringEgetKapitaUppskrivningsfondFondemission')).toEqual({ period0: '50000' })
    expect(shownAsDecrease(table, 'ForandringEgetKapitaUppskrivningsfondFondemission')).toBe(true)
    expect(table).not.toContain('ForandringEgetKapitalUppskrivningsfondFondemission')
    expect(facts(table, 'ForandringEgetKapitalTotaltFondemission')).toEqual({ period0: '0' })
    expect(printedRow(table, 'Fondemission')).toEqual([50_000, -50_000, 0])
  })

  it('tags an uppskrivning, and leaves a write-down against the fund untagged with a warning', () => {
    const kinds = [{ kind: 'uppskrivning', label: 'Uppskrivning' }]
    const up = render(entryPointId, kinds, [post('Uppskrivningsfond', 'Uppskrivningsfond', 0, { uppskrivning: 70_000 })])
    expect(up.warnings).toEqual([])
    expect(facts(up.table, 'ForandringEgetKapitalUppskrivningsfondUppskrivningAnlaggningstillgang')).toEqual({ period0: '70000' })
    expect(facts(up.table, 'ForandringEgetKapitalTotaltUppskrivningAnlaggningstillgang')).toEqual({ period0: '70000' })

    // "Ökning av uppskrivningsfond vid uppskrivning ...": a decrease is not that movement.
    const down = render(entryPointId, kinds, [post('Uppskrivningsfond', 'Uppskrivningsfond', 100_000, { uppskrivning: -30_000 })])
    expect(down.table).not.toContain('UppskrivningAnlaggningstillgang')
    expect(printedRow(down.table, 'Uppskrivning')).toEqual([-30_000, -30_000])
    expect(down.warnings).toEqual([
      'Förändringar i eget kapital: Uppskrivning (Uppskrivningsfond), Uppskrivning (totalt) har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.',
    ])
    // The balances of the post are facts either way.
    expect(facts(down.table, 'Uppskrivningsfond')).toEqual({ balans1: '100000', balans0: '70000' })
  })

  it('tags a decrease concept only for a decrease, and the total of a transfer only when it is zero', () => {
    const kinds = [
      { kind: 'resultatdisposition', label: 'Disposition' },
      { kind: 'utdelning', label: 'Utdelning' },
    ]
    const { table, warnings } = render(entryPointId, kinds, [
      // 30 001 in, 30 000 out: a krona of rounding on the transfer.
      post('BalanseratResultat', 'Balanserat resultat', 60_000, { resultatdisposition: 30_001, utdelning: 2_000 }),
      post('AretsResultatEgetKapital', 'Årets resultat', 40_000, { resultatdisposition: -30_000, utdelning: -10_000 }),
    ])
    // "Ökning (minskning) av ...": either way, signed.
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatBalanserasNyRakning')).toEqual({ period0: '30001' })
    expect(facts(table, 'ForandringEgetKapitalAretsResultatBalanserasNyRakning')).toEqual({ period0: '-30000' })
    // "Förändring inom eget kapital ...": the krona is not a change within.
    expect(table).not.toContain('ForandringEgetKapitalTotaltBalanserasNyRakning')
    expect(printedRow(table, 'Disposition')).toEqual([30_001, -30_000, 1])
    // "Minskning av ... vid utdelning": the increase of 2 000 is not that movement.
    expect(table).not.toContain('ForandringEgetKapitalBalanseratResultatUtdelning')
    expect(facts(table, 'ForandringEgetKapitalAretsResultatUtdelning')).toEqual({ period0: '10000' })
    expect(shownAsDecrease(table, 'ForandringEgetKapitalAretsResultatUtdelning')).toBe(true)
    expect(facts(table, 'ForandringEgetKapitalTotaltUtdelning')).toEqual({ period0: '8000' })
    expect(printedRow(table, 'Utdelning')).toEqual([2_000, -10_000, -8_000])
    expect(warnings).toEqual([
      'Förändringar i eget kapital: Disposition (totalt), Utdelning (Balanserat resultat) har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.',
    ])
  })

  it('tags a loss year and a loss carried forward with signed facts', () => {
    const { table, warnings } = render(
      entryPointId,
      [
        { kind: 'resultatdisposition', label: 'Disposition' },
        { kind: 'arets_resultat', label: 'Årets resultat' },
      ],
      [
        post('BalanseratResultat', 'Balanserat resultat', 10_000, { resultatdisposition: -50_000 }),
        post('AretsResultatEgetKapital', 'Årets resultat', -50_000, { resultatdisposition: 50_000, arets_resultat: -70_000 }),
      ],
    )
    expect(warnings).toEqual([])
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatBalanserasNyRakning')).toEqual({ period0: '-50000' })
    expect(facts(table, 'ForandringEgetKapitalAretsResultatBalanserasNyRakning')).toEqual({ period0: '50000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltBalanserasNyRakning')).toEqual({ period0: '0' })
    expect(facts(table, 'ForandringEgetKapitalAretsResultatAretsResultat')).toEqual({ period0: '-70000' })
    expect(facts(table, 'EgetKapital')).toEqual({ balans1: '-40000', balans0: '-110000' })
  })
})

describe('the equity table on a sheet', () => {
  // A column per post: four posts and the total fill an A4 sheet at the
  // document's size, so from five the type shrinks in steps and the column
  // headings wrap. Seen in print with every post of each framework.
  const posts = (count: number) =>
    ['Aktiekapital', 'EjRegistreratAktiekapital', 'OverkursfondBunden', 'Uppskrivningsfond', 'Reservfond', 'FondUtvecklingsutgifter', 'Overkursfond', 'FondVerkligtVarde', 'BalanseratResultat', 'AretsResultatEgetKapital']
      .slice(0, count)
      .map((concept) => post(concept, concept, 10_000, {}))
  const tableTag = (count: number) => /^<table[^>]*>/.exec(render('k3-ab-risbs-2021-10-31', [], posts(count)).table)?.[0]

  it.each([
    [1, '<table class="ar-equity">'],
    [4, '<table class="ar-equity">'],
    [5, '<table class="ar-equity ar-cols-m">'],
    [6, '<table class="ar-equity ar-cols-m">'],
    [7, '<table class="ar-equity ar-cols-l">'],
    [8, '<table class="ar-equity ar-cols-l">'],
    [9, '<table class="ar-equity ar-cols-xl">'],
    [10, '<table class="ar-equity ar-cols-xl">'],
  ])('sets a table of %i posts as %s', (count, tag) => {
    expect(tableTag(count)).toBe(tag)
  })

  it('has a rule in the document\'s stylesheet for every class the table can carry', () => {
    expect(CSS).toContain('table.ar-equity th.num { white-space: normal; }')
    for (const size of ['ar-cols-m', 'ar-cols-l', 'ar-cols-xl']) {
      expect(CSS).toMatch(new RegExp(`table\\.${size} th, table\\.${size} td \\{ font-size: \\d+%; \\}`))
    }
  })
})

describe('the equity table under the K3 taxonomy only', () => {
  it('tags the effect of a correction at the year\'s start, where K3 has the concept and K2 has none', () => {
    const kinds = [{ kind: 'rattelse_av_fel', label: 'Effekt av rättelse av fel' }]
    const posts = [post('BalanseratResultat', 'Balanserat resultat', 60_000, { rattelse_av_fel: -4_000 })]
    const k3 = render('k3-ab-risbs-2021-10-31', kinds, posts)
    expect(k3.warnings).toEqual([])
    expect(facts(k3.table, 'ForandringEgetKapitalBalanseratResultatEffektRattelseFel')).toEqual({ balans1: '-4000' })
    expect(facts(k3.table, 'ForandringEgetKapitalTotaltEffektRattelseFel')).toEqual({ balans1: '-4000' })

    const k2 = render('k2-ab-risbs-2024-09-12', kinds, posts)
    expect(k2.table).not.toContain('EffektRattelseFel')
    expect(printedRow(k2.table, 'Effekt av rättelse av fel')).toEqual([-4_000, -4_000])
    expect(k2.warnings).toHaveLength(1)
  })
})

describe('the equity table: the rows K3\'s eget kapital matrix has of its own', () => {
  const K3 = 'k3-ab-risbs-2021-10-31'
  const kind = (key: string, label: string) => [{ kind: key, label }]

  it('tags aktivering and upplösning of the development fund, each cell with the matrix\'s concept', () => {
    const { table, warnings } = render(
      K3,
      [
        { kind: 'aktivering_utvecklingsutgifter', label: 'Aktivering av utvecklingsutgifter' },
        { kind: 'upplosning_fond_utvecklingsutgifter', label: 'Upplösning av fond för utvecklingsutgifter' },
      ],
      [
        post('FondUtvecklingsutgifter', 'Fond för utvecklingsutgifter', 100_000, { aktivering_utvecklingsutgifter: 300_000, upplosning_fond_utvecklingsutgifter: -40_000 }),
        post('Overkursfond', 'Fri överkursfond', 50_000, { aktivering_utvecklingsutgifter: -50_000 }),
        post('BalanseratResultat', 'Balanserat resultat', 500_000, { aktivering_utvecklingsutgifter: -250_000, upplosning_fond_utvecklingsutgifter: 40_000 }),
      ],
      'k3',
    )
    expect(warnings).toEqual([])
    expect(facts(table, 'ForandringEgetKapitalFondUtvecklingsutgifterAktiveringUtvecklingsutgifter')).toEqual({ period0: '300000' })
    expect(facts(table, 'ForandringEgetKapitalOverkursfondAktiveringUtvecklingsutgifter')).toEqual({ period0: '50000' })
    expect(shownAsDecrease(table, 'ForandringEgetKapitalOverkursfondAktiveringUtvecklingsutgifter')).toBe(true)
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatAktiveringUtvecklingsutgifter')).toEqual({ period0: '250000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltAktiveringUtvecklingsutgifter')).toEqual({ period0: '0' })
    expect(facts(table, 'ForandringEgetKapitalFondUtvecklingsutgifterUpplosningFondUtvecklingsutgifter')).toEqual({ period0: '40000' })
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatUpplosningFondUtvecklingsutgifter')).toEqual({ period0: '40000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltUpplosningFondUtvecklingsutgifter')).toEqual({ period0: '0' })
  })

  it('tags a change of the reservfond, the Årets resultat cell under the concept the taxonomy names on its own', () => {
    const { table, warnings } = render(
      K3,
      kind('forandring_reservfond', 'Förändring av reservfond'),
      [
        post('Reservfond', 'Reservfond', 0, { forandring_reservfond: 30_000 }),
        post('BalanseratResultat', 'Balanserat resultat', 100_000, { forandring_reservfond: -10_000 }),
        post('AretsResultatEgetKapital', 'Årets resultat', 50_000, { forandring_reservfond: -20_000 }),
      ],
      'k3',
    )
    expect(warnings).toEqual([])
    expect(facts(table, 'ForandringEgetKapitalReservfondForandringReservfond')).toEqual({ period0: '30000' })
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatForandringReservfond')).toEqual({ period0: '-10000' })
    expect(facts(table, 'ForandringEgetKapitalAretsResultatReservfond')).toEqual({ period0: '-20000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltForandringReservfond')).toEqual({ period0: '0' })
  })

  it('tags täckning av förlust from every fund the matrix has a cell for', () => {
    const funds = ['Aktiekapital', 'OverkursfondBunden', 'Uppskrivningsfond', 'Reservfond', 'FondUtvecklingsutgifter', 'Overkursfond']
    const { table, warnings } = render(
      K3,
      kind('tackning_forlust', 'Täckning av förlust'),
      [
        ...funds.map((concept) => post(concept, concept, 100_000, { tackning_forlust: -10_000 })),
        post('BalanseratResultat', 'Balanserat resultat', -200_000, { tackning_forlust: 60_000 }),
      ],
      'k3',
    )
    expect(warnings).toEqual([])
    for (const key of ['Aktiekapital', 'BundenOverkursfond', 'Uppskrivningsfond', 'Reservfond', 'FondUtvecklingsutgifter', 'Overkursfond']) {
      expect(facts(table, `ForandringEgetKapital${key}TackningForlust`)).toEqual({ period0: '10000' })
    }
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatTackningForlust')).toEqual({ period0: '60000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltTackningForlust')).toEqual({ period0: '0' })
  })

  it('tags the skatteeffekt of each post under the concept the matrix names for it', () => {
    const { table, warnings } = render(
      K3,
      kind('skatteeffekt', 'Skatteeffekt'),
      [
        post('OverkursfondBunden', 'Bunden överkursfond', 10_000, { skatteeffekt: 1_000 }),
        post('Uppskrivningsfond', 'Uppskrivningsfond', 100_000, { skatteeffekt: -20_600 }),
        post('Overkursfond', 'Fri överkursfond', 10_000, { skatteeffekt: 2_000 }),
        post('FondVerkligtVarde', 'Fond för verkligt värde', 50_000, { skatteeffekt: -4_120 }),
        post('BalanseratResultat', 'Balanserat resultat', 50_000, { skatteeffekt: 3_000 }),
      ],
      'k3',
    )
    expect(warnings).toEqual([])
    expect(facts(table, 'ForandringEgetKapitalBundenOverkursfondSkatteeffekt')).toEqual({ period0: '1000' })
    expect(facts(table, 'ForandringEgetKapitalUppskrivningsfondSkatteeffektUppskrivningsfond')).toEqual({ period0: '-20600' })
    expect(facts(table, 'ForandringEgetKapitalOverkursfondSkatteeffekterEmissionsutgifter')).toEqual({ period0: '2000' })
    expect(facts(table, 'ForandringEgetKapitalFondVerkligtVardeSkatteffekterVarderingVerkligtVarde')).toEqual({ period0: '-4120' })
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatSkatteeffekter')).toEqual({ period0: '3000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltSkatteeffekt')).toEqual({ period0: '-18720' })
  })

  it('leaves a skatteeffekt that lowers fri överkursfond untagged: the matrix cell is black, positive and zero values only', () => {
    const { table, warnings } = render(
      K3,
      kind('skatteeffekt', 'Skatteeffekt'),
      [
        post('Overkursfond', 'Fri överkursfond', 10_000, { skatteeffekt: -2_000 }),
        post('BalanseratResultat', 'Balanserat resultat', 50_000, { skatteeffekt: -3_000 }),
      ],
      'k3',
    )
    expect(table).not.toContain('ForandringEgetKapitalOverkursfondSkatteeffekterEmissionsutgifter')
    expect(printedRow(table, 'Skatteeffekt')).toEqual([-2_000, -3_000, -5_000])
    // The green cells take a decrease: balanserat resultat and the total.
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatSkatteeffekter')).toEqual({ period0: '-3000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltSkatteeffekt')).toEqual({ period0: '-5000' })
    expect(warnings).toEqual([
      'Förändringar i eget kapital: Skatteeffekt (Fri överkursfond) har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.',
    ])
  })

  describe('a decrease of aktiekapital, bunden överkursfond or the uppskrivningsfond to balanserat resultat (K3 ÅR rows 16, 18, 25)', () => {
    const KINDS = [
      { kind: 'minskning_aktiekapital', label: 'Minskning av aktiekapital' },
      { kind: 'minskning_bunden_overkursfond', label: 'Minskning av bunden överkursfond' },
      { kind: 'upplosning_uppskrivningsfond', label: 'Upplösning av uppskrivningsfond' },
    ]
    const POSTS = [
      post('Aktiekapital', 'Aktiekapital', 50_000, { minskning_aktiekapital: -5_000 }),
      post('OverkursfondBunden', 'Bunden överkursfond', 10_000, { minskning_bunden_overkursfond: -2_000 }),
      post('Uppskrivningsfond', 'Uppskrivningsfond', 20_000, { upplosning_uppskrivningsfond: -1_000 }),
      post('BalanseratResultat', 'Balanserat resultat', 30_000, {
        minskning_aktiekapital: 5_000,
        minskning_bunden_overkursfond: 2_000,
        upplosning_uppskrivningsfond: 1_000,
      }),
    ]
    /** Each cell's concept in k3-ab-arsredovisning-2021-10-31 rev 2026-08-31, with the figure it states. */
    const TAGS: Record<string, string> = {
      ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare: '5000',
      ForandringEgetKapitalBalanseratResultatMinskningAktiekapital: '5000',
      ForandringEgetKapitalTotaltMinskningAktiekapital: '0',
      ForandringEgetKapitalBundenOverkursfondMinskningBundenOverskursfond: '2000',
      ForandringEgetKapitalBalanseratResultatMinskningBundenOverskursfond: '2000',
      ForandringEgetKapitalTotaltMinskningBundenOverkursfond: '0',
      ForandringEgetKapitalUppskrivningsfondUpplosningUppskrivningsfond: '1000',
      ForandringEgetKapitalBalanseratResultatUpplosningUppskrivningsfond: '1000',
      ForandringEgetKapitalTotaltUpplosningUppskrivningsfond: '0',
    }

    it('tags each cell with the matrix\'s own concept, for the year: each is a duration', () => {
      const { table, warnings } = render(K3, KINDS, POSTS, 'k3')
      expect(warnings).toEqual([])
      const registry = getRegistry(getEntryPoint(K3).registryId)
      for (const [name, value] of Object.entries(TAGS)) {
        expect(getConcept(registry, name)?.periodType).toBe('duration')
        expect(facts(table, name)).toEqual({ period0: value })
      }
      // "Minskning av ..." states the decrease as a positive figure, printed with a minus.
      expect(shownAsDecrease(table, 'ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare')).toBe(true)
      expect(shownAsDecrease(table, 'ForandringEgetKapitalBundenOverkursfondMinskningBundenOverskursfond')).toBe(true)
      expect(shownAsDecrease(table, 'ForandringEgetKapitalUppskrivningsfondUpplosningUppskrivningsfond')).toBe(true)
      expect(shownAsDecrease(table, 'ForandringEgetKapitalBalanseratResultatMinskningAktiekapital')).toBe(false)
      expect(printedRow(table, 'Minskning av aktiekapital')).toEqual([-5_000, null, null, 5_000, 0])
      expect(printedRow(table, 'Minskning av bunden överkursfond')).toEqual([null, -2_000, null, 2_000, 0])
      expect(printedRow(table, 'Upplösning av uppskrivningsfond')).toEqual([null, null, -1_000, 1_000, 0])
    })

    it('leaves an increase under those rows untagged, and every cell untagged without the K3 rows', () => {
      // The renderer's own guard: the specification reads these rows only from
      // a decrease of the fund, so an increase here comes from a hand-built input.
      const undone = render(
        K3,
        kind('minskning_aktiekapital', 'Minskning av aktiekapital'),
        [
          post('Aktiekapital', 'Aktiekapital', 45_000, { minskning_aktiekapital: 5_000 }),
          post('BalanseratResultat', 'Balanserat resultat', 38_000, { minskning_aktiekapital: -5_000 }),
        ],
        'k3',
      )
      expect(undone.table).not.toContain('ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare')
      expect(undone.table).not.toContain('ForandringEgetKapitalBalanseratResultatMinskningAktiekapital')
      expect(facts(undone.table, 'ForandringEgetKapitalTotaltMinskningAktiekapital')).toEqual({ period0: '0' })
      expect(undone.warnings).toEqual([
        'Förändringar i eget kapital: Minskning av aktiekapital (Aktiekapital), Minskning av aktiekapital (Balanserat resultat) har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.',
      ])
      // An input without the K3 rows (the K2 document's, a K3 version built before them).
      for (const entryPointId of [K3, 'k2-ab-risbs-2024-09-12']) {
        const plain = render(entryPointId, KINDS, POSTS)
        for (const name of Object.keys(TAGS)) expect(plain.table).not.toContain(name)
        expect(plain.warnings).toHaveLength(1)
      }
    })
  })

  it('prints the K3 opening and closing rows, and nothing of it without the K3 rows', () => {
    const posts = [post('Reservfond', 'Reservfond', 0, { forandring_reservfond: 30_000 }), post('BalanseratResultat', 'Balanserat resultat', 100_000, { forandring_reservfond: -30_000 })]
    const k3 = render(K3, kind('forandring_reservfond', 'Förändring av reservfond'), posts, 'k3')
    expect(printedRow(k3.table, 'Ingående balans')).toEqual([0, 100_000, 100_000])
    expect(printedRow(k3.table, 'Utgående balans')).toEqual([30_000, 70_000, 100_000])
    // An input without the K3 rows (the K2 document's, a K3 version built before them): untagged, as before.
    for (const entryPointId of [K3, 'k2-ab-risbs-2024-09-12']) {
      const plain = render(entryPointId, kind('forandring_reservfond', 'Förändring av reservfond'), posts)
      expect(plain.table).not.toContain('ForandringReservfond')
      expect(printedRow(plain.table, 'Belopp vid årets ingång')).toEqual([0, 100_000, 100_000])
      expect(plain.warnings).toHaveLength(1)
    }
  })

  it('leaves a krona the rounding left on the total of a reservfond change untagged', () => {
    const { table, warnings } = render(
      K3,
      kind('forandring_reservfond', 'Förändring av reservfond'),
      [post('Reservfond', 'Reservfond', 0, { forandring_reservfond: 30_001 }), post('BalanseratResultat', 'Balanserat resultat', 100_000, { forandring_reservfond: -30_000 })],
      'k3',
    )
    expect(table).not.toContain('ForandringEgetKapitalTotaltForandringReservfond')
    expect(warnings).toEqual([
      'Förändringar i eget kapital: Förändring av reservfond (totalt) har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.',
    ])
  })
})

describe('the equity table: a K3 year\'s opening adjustments (the transition of the first K3 year after K2)', () => {
  const K3 = 'k3-ab-risbs-2021-10-31'
  // The year's kinds in the specification's order: the correction before the change of principle.
  const kinds = [
    { kind: 'rattelse_av_fel', label: 'Effekt av rättelse av fel' },
    { kind: 'andrad_redovisningsprincip', label: 'Effekt av byte av redovisningsprincip' },
    { kind: 'resultatdisposition', label: 'Balanseras i ny räkning' },
    { kind: 'arets_resultat', label: 'Årets resultat' },
  ]
  const posts = [
    post('Aktiekapital', 'Aktiekapital', 25_000, {}),
    post('BalanseratResultat', 'Balanserat resultat', 200_000, { rattelse_av_fel: -4_000, andrad_redovisningsprincip: -50_000, resultatdisposition: 40_000 }),
    post('AretsResultatEgetKapital', 'Årets resultat', 40_000, { resultatdisposition: -40_000, arets_resultat: 60_000 }),
  ]
  const rowLabels = (table: string): string[] => [...table.matchAll(/<tr[^>]*><th>([^<]*)<\/th>/g)].map((match) => match[1])

  it('prints them under Justering av ingående balans in the matrix\'s order, then Justerad ingående balans, tagged at the year\'s start', () => {
    const { table, warnings } = render(K3, kinds, posts, 'k3')
    expect(warnings).toEqual([])
    expect(rowLabels(table)).toEqual([
      'Förändringar i eget kapital',
      'Ingående balans',
      'Justering av ingående balans',
      'Effekt av byte av redovisningsprincip',
      'Effekt av rättelse av fel',
      'Justerad ingående balans',
      'Balanseras i ny räkning',
      'Årets resultat',
      'Utgående balans',
    ])
    expect(printedRow(table, 'Justering av ingående balans')).toEqual([null, null, null, null])
    expect(printedRow(table, 'Justerad ingående balans')).toEqual([25_000, 146_000, 40_000, 211_000])
    expect(facts(table, 'ForandringEgetKapitalJusteradAktiekapital')).toEqual({ balans1: '25000' })
    expect(facts(table, 'ForandringEgetKapitalJusteradBalanseratResultat')).toEqual({ balans1: '146000' })
    expect(facts(table, 'ForandringEgetKapitalJusteradAretsResultat')).toEqual({ balans1: '40000' })
    expect(facts(table, 'ForandringEgetKapitalJusteradTotalt')).toEqual({ balans1: '211000' })
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatEffektByteRedovisningsprincip')).toEqual({ balans1: '-50000' })
    expect(facts(table, 'ForandringEgetKapitalTotaltEffektByteRedovisningsprincip')).toEqual({ balans1: '-50000' })
    expect(facts(table, 'ForandringEgetKapitalBalanseratResultatEffektRattelseFel')).toEqual({ balans1: '-4000' })
  })

  it('tags a negative adjusted balance with sign="-"', () => {
    const { table, warnings } = render(
      K3,
      [{ kind: 'andrad_redovisningsprincip', label: 'Effekt av byte av redovisningsprincip' }],
      [post('BalanseratResultat', 'Balanserat resultat', -30_000, { andrad_redovisningsprincip: -10_000 })],
      'k3',
    )
    expect(warnings).toEqual([])
    expect(facts(table, 'ForandringEgetKapitalJusteradBalanseratResultat')).toEqual({ balans1: '-40000' })
    expect(printedRow(table, 'Justerad ingående balans')).toEqual([-40_000, -40_000])
  })

  it('leaves a table without the K3 rows as it was: the kinds among the year\'s changes, no heading, no adjusted balance', () => {
    for (const entryPointId of [K3, 'k2-ab-risbs-2024-09-12']) {
      const { table } = render(entryPointId, kinds, posts)
      expect(rowLabels(table)).toEqual([
        'Förändringar i eget kapital',
        'Belopp vid årets ingång',
        'Effekt av rättelse av fel',
        'Effekt av byte av redovisningsprincip',
        'Balanseras i ny räkning',
        'Årets resultat',
        'Belopp vid årets utgång',
      ])
      expect(table).not.toContain('Justerad')
      expect(table).not.toContain('Justering av ingående balans')
    }
  })
})
