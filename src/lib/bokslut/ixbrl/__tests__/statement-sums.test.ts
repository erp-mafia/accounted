/**
 * statementSums reads what each sum of a row list adds up off the list's
 * structure. The K3 forms have no calculation linkbase to check it against
 * (Guide K3-taxonomier 2.1.3), K2's have: read off the K2 lists, every sum
 * row must be one of the official K2 AB 2024-09-12 calculation arcs, with
 * its weight. The K3 lists are the K2 lists with K3's own posts and
 * subsection sums added, so the same reading holds there, and K3's own posts
 * land in their sums.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  K2_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K2_BALANSRAKNING_TILLGANGAR,
  K2_RESULTATRAKNING,
  K3_BALANSRAKNING_EGET_KAPITAL_SKULDER,
  K3_BALANSRAKNING_TILLGANGAR,
  K3_RESULTATRAKNING,
  statementSums,
  type StatementNode,
  type StatementSum,
} from '../document/statements'
import { getConcept, getRegistry } from '../taxonomy/registry'

const PACKAGE = join(process.cwd(), 'docs/reference/bokslut/taxonomi/taxonomi-paket-2026-08-31.zip')
const K2_AB_FORMS = 'taxonomi-paket-2026-08-31/xbrl.taxonomier.se/se/fr/gaap/k2-all/ab/form'

/** The K2 AB 2024-09-12 resultaträkning and balansräkning calculation arcs, as "Sum +Row" / "Sum -Row". */
async function k2CalculationArcs(): Promise<Set<string>> {
  const zip = await JSZip.loadAsync(readFileSync(PACKAGE))
  const arcs = new Set<string>()
  for (const form of ['se-k2-ab-fisbn', 'se-k2-ab-fbs']) {
    const file = zip.file(`${K2_AB_FORMS}/${form}/2024-09-12/${form}-2024-09-12-calculation.xml`)
    if (!file) throw new Error(`${form}: no calculation linkbase in the package`)
    const xml = await file.async('string')
    for (const link of xml.split('<link:calculationLink').slice(1)) {
      const concepts = new Map<string, string>()
      for (const loc of link.matchAll(/<link:loc[^>]*xlink:href="[^"]*#[\w-]+?_(\w+)"[^>]*xlink:label="([^"]+)"/g)) {
        concepts.set(loc[2], loc[1])
      }
      for (const arc of link.matchAll(/<link:calculationArc[^>]*xlink:from="([^"]+)"[^>]*xlink:to="([^"]+)"[^>]*weight="([^"]+)"/g)) {
        arcs.add(`${concepts.get(arc[1])} ${Number(arc[3]) > 0 ? '+' : '-'}${concepts.get(arc[2])}`)
      }
    }
  }
  return arcs
}

const sumsOf = (registryId: string, ...lists: StatementNode[][]): StatementSum[] => {
  const registry = getRegistry(registryId)
  return lists.flatMap((rows) => statementSums(rows, (concept) => getConcept(registry, concept)?.balance ?? null))
}

const asArcs = (sums: StatementSum[]): string[] =>
  sums.flatMap((sum) => sum.rows.map((row) => `${sum.concept} ${row.weight > 0 ? '+' : '-'}${row.concept}`))

describe('statementSums', () => {
  it('reads every K2 sum as the official K2 calculation linkbase defines it', async () => {
    const official = await k2CalculationArcs()
    const ours = asArcs(sumsOf('k2-ab-2024-09-12', K2_RESULTATRAKNING, K2_BALANSRAKNING_TILLGANGAR, K2_BALANSRAKNING_EGET_KAPITAL_SKULDER))
    expect(ours.length).toBeGreaterThan(100)
    expect(ours.filter((arc) => !official.has(arc))).toEqual([])
  })

  it('reads the K2 result arithmetic with its signs', () => {
    const sums = sumsOf('k2-ab-2024-09-12', K2_RESULTATRAKNING)
    const rows = (concept: string) => asArcs(sums.filter((sum) => sum.concept === concept))
    expect(rows('Rorelseresultat')).toEqual(['Rorelseresultat +RorelseintakterLagerforandringarMm', 'Rorelseresultat -Rorelsekostnader'])
    expect(rows('AretsResultat')).toEqual(['AretsResultat +ResultatForeSkatt', 'AretsResultat -SkattAretsResultat', 'AretsResultat -OvrigaSkatter'])
    expect(rows('Bokslutsdispositioner')).toContain('Bokslutsdispositioner -LamnadeKoncernbidrag')
  })

  it('adds K3’s own posts into their sums', () => {
    const arcs = asArcs(sumsOf('k3-ab-2021-10-31', K3_RESULTATRAKNING, K3_BALANSRAKNING_TILLGANGAR, K3_BALANSRAKNING_EGET_KAPITAL_SKULDER))
    expect(arcs).toEqual(
      expect.arrayContaining([
        'ImmateriellaAnlaggningstillgangar +BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten',
        'FinansiellaAnlaggningstillgangar +UppskjutenSkattefordran',
        'KortfristigaFordringar +AktuellSkattefodran',
        'BundetEgetKapital +FondUtvecklingsutgifter',
        'FrittEgetKapital +FondVerkligtVarde',
        'Avsattningar +UppskjutenSkatteskuld',
        'Avsattningar +AvsattningarOvrigSkatt',
        'VarulagerMm +LagerFardigaVaror',
        'VarulagerMm +LagerHandelsvaror',
        'ObeskattadeReserver +Ersattningsfonder',
        'Bokslutsdispositioner +ForandringErsattningsfond',
        'Bokslutsdispositioner +AndraBokslutsdispositioner',
        'EgetKapitalSkulder +EgetKapital',
        'Tillgangar +Anlaggningstillgangar',
      ]),
    )
  })

  it('sums K3’s own subsections, and adds them into their section as one row', () => {
    const arcs = asArcs(sumsOf('k3-ab-2021-10-31', K3_BALANSRAKNING_EGET_KAPITAL_SKULDER))
    expect(arcs).toEqual(
      expect.arrayContaining([
        'AvsattningarPensionerLiknandeForpliktelser +AvsattningarPensionerLiknandeForpliktelserEnligtLag',
        'AvsattningarPensionerLiknandeForpliktelser +OvrigaAvsattningarPensionerLiknandeForpliktelser',
        'Avsattningar +AvsattningarPensionerLiknandeForpliktelser',
        'SkulderKreditinstitutLangfristiga +CheckrakningskreditLangfristig',
        'SkulderKreditinstitutLangfristiga +OvrigaLangfristigaSkulderKreditinstitut',
        'LangfristigaSkulder +SkulderKreditinstitutLangfristiga',
        'SkulderKreditinstitutKortfristiga +CheckrakningskreditKortfristig',
        'SkulderKreditinstitutKortfristiga +OvrigaKortfristigaSkulderKreditinstitut',
        'KortfristigaSkulder +SkulderKreditinstitutKortfristiga',
      ]),
    )
    expect(arcs).not.toContain('Avsattningar +AvsattningarPensionerLiknandeForpliktelserEnligtLag')
    expect(arcs).not.toContain('KortfristigaSkulder +CheckrakningskreditKortfristig')
  })

  it('reads the K3 lists as the K2 lists, K3’s own posts and names aside', () => {
    const k3Only = new Set([
      'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten',
      'UppskjutenSkattefordran',
      'AktuellSkattefodran',
      'FondUtvecklingsutgifter',
      'FondVerkligtVarde',
      'UppskjutenSkatteskuld',
      'AvsattningarOvrigSkatt',
      'LagerFardigaVaror',
      'LagerHandelsvaror',
      'Ersattningsfonder',
      'ForandringErsattningsfond',
    ])
    // K3's own sums of a subsection stand for their rows in the section's sum.
    const k3Subsections = new Set([
      'AvsattningarPensionerLiknandeForpliktelser',
      'SkulderKreditinstitutLangfristiga',
      'SkulderKreditinstitutKortfristiga',
    ])
    const k2Names: Record<string, string> = {
      AndraBokslutsdispositioner: 'OvrigaBokslutsdispositioner',
      AndraObeskattadeReserver: 'OvrigaObeskattadeReserver',
      PagaendeUtvecklingsarbetenForskottImmateriellaAnlaggningstillgangar: 'ForskottImmateriellaAnlaggningstillgangar',
    }
    const k3Sums = sumsOf('k3-ab-2021-10-31', K3_RESULTATRAKNING, K3_BALANSRAKNING_TILLGANGAR, K3_BALANSRAKNING_EGET_KAPITAL_SKULDER)
    const flattened = k3Sums
      .filter((sum) => !k3Subsections.has(sum.concept))
      .map((sum) => ({
        ...sum,
        rows: sum.rows.flatMap((row) =>
          k3Subsections.has(row.concept) ? (k3Sums.find((inner) => inner.concept === row.concept)?.rows ?? []) : [row],
        ),
      }))
    const k3 = asArcs(flattened)
      .filter((arc) => !k3Only.has(arc.split(/ [+-]/)[1]))
      .map((arc) => arc.replace(/[+-](\w+)$/, (row, concept: string) => row[0] + (k2Names[concept] ?? concept)))
    const k2 = asArcs(sumsOf('k2-ab-2024-09-12', K2_RESULTATRAKNING, K2_BALANSRAKNING_TILLGANGAR, K2_BALANSRAKNING_EGET_KAPITAL_SKULDER))
    expect([...k3].sort()).toEqual([...k2].sort())
  })

  it('refuses a list it cannot read', () => {
    const balance = () => 'credit' as const
    const sum = (concept: string): StatementNode => ({ kind: 'sum', label: concept, concept, total: 'egetKapital', rowClass: 'subtotal' })
    expect(() => statementSums([sum('EgetKapital')], balance)).toThrow(/no rows/)
    expect(() => statementSums([{ kind: 'heading', label: 'Fritt', level: 'subsection' }], balance)).toThrow(/opens inside/)
    expect(() => statementSums([{ kind: 'post', label: 'X', concept: 'X' }, sum('EgetKapital')], () => null)).toThrow(/balance/)
  })
})
