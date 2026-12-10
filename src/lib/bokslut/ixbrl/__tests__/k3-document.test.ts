/**
 * The K3 iXBRL document (K3 AB risbs 2021-10-31, rev 2026-08-31): the
 * fixture is the K2 test company under K3 with its own K3 post, the equity
 * specification from the ledger and a chapter 7 kassaflödesanalys. The
 * golden file pins the whole document; the cases below pin what matters on
 * their own, so a change to the golden file has to be read, not accepted.
 */

import { describe, expect, it } from 'vitest'
import { XMLValidator } from 'fast-xml-parser'
import { generateIxbrlDocument } from '../document/generate'
import { generateK2IxbrlDocument } from '../document/k2-document'
import { generateK3IxbrlDocument } from '../document/k3-document'
import { k3CashFlowFromStatement, k3EquityFromClosingBalances, k3EquityFromSpecification } from '../k3-adapters'
import { getRegistry } from '../taxonomy/registry'
import { K3_EQUITY_PREVIOUS_YEAR, makeInput, makeK3Input } from './fixtures'

/** Every tagged fact as "name@context" → displayed value with sign="-" read as a leading minus. */
function facts(xhtml: string, name: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of xhtml.matchAll(/<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)) {
    if (!match[1].includes(`name="se-gen-base:${name}"`)) continue
    const context = /contextRef="([^"]+)"/.exec(match[1])?.[1] ?? ''
    out[context] = `${/sign="-"/.test(match[1]) ? '-' : ''}${match[2].replace(/\s/g, '')}`
  }
  return out
}

/** The text in front of a fact: a presentational minus sits right before the element. */
function precededByMinus(xhtml: string, name: string, contextRef: string): boolean {
  const index = xhtml.search(new RegExp(`<ix:nonFraction contextRef="${contextRef}" name="se-gen-base:${name}"`))
  expect(index).toBeGreaterThan(0)
  return xhtml[index - 1] === '−'
}

function taggedNames(xhtml: string): Set<string> {
  const names = new Set<string>()
  for (const match of xhtml.matchAll(/<ix:(?:nonFraction|nonNumeric|tuple) [^>]*name="([\w-]+):([\w-]+)"/g)) {
    names.add(`${match[1]}:${match[2]}`)
  }
  return names
}

describe('generateK3IxbrlDocument', () => {
  const { xhtml, warnings } = generateK3IxbrlDocument(makeK3Input())

  it('produces well-formed XHTML', () => {
    expect(XMLValidator.validate(xhtml)).toBe(true)
    expect(xhtml).not.toContain('<script')
  })

  it('pins the whole document (golden file)', async () => {
    await expect(xhtml).toMatchFileSnapshot('__snapshots__/k3-document.golden.xhtml')
  })

  it('references the K3 risbs entry point and the fastställelseintyg schema', () => {
    expect(xhtml).toContain('http://xbrl.taxonomier.se/se/fr/gaap/k3/risbs/2021-10-31/se-k3-risbs-2021-10-31.xsd')
    expect(xhtml).toContain('http://xbrl.taxonomier.se/se/fr/gaap/coa/rplc/2020-12-01/se-coa-rplc-2020-12-01.xsd')
    expect(xhtml).not.toContain('/k2-all/')
    expect(xhtml).toContain('xmlns:se-k3-type="http://www.taxonomier.se/se/fr/k3/datatype"')
  })

  it('tags only concepts of the K3 registry', () => {
    const registry = getRegistry('k3-ab-2021-10-31')
    const unknown = [...taggedNames(xhtml)].filter((qname) => !registry.concepts[qname.split(':')[1]])
    expect(unknown).toEqual([])
  })

  it('states the unit with MatEnhet, not the K2 Beloppsformat vallista', () => {
    expect(xhtml).toMatch(/<ix:nonNumeric contextRef="period0" name="se-cd-base:MatEnhet">Om inte annat särskilt anges/)
    expect(xhtml).not.toContain('BeloppsformatList')
  })

  it('counts medelantal anställda in the K3 unit (antal-personer)', () => {
    expect(xhtml).toContain('<xbrli:unit id="antal-personer"><xbrli:measure>se-k3-type:AntalPersoner</xbrli:measure></xbrli:unit>')
    expect(xhtml).toMatch(/name="se-gen-base:MedelantaletAnstallda" unitRef="antal-personer"/)
    expect(xhtml).not.toContain('se-k2-type')
  })

  it('tags K3 posts of its own (uppskjuten skattefordran) in the balance sheet', () => {
    expect(facts(xhtml, 'UppskjutenSkattefordran')).toEqual({ balans0: '5000', balans1: '0' })
    expect(facts(xhtml, 'Kundfordringar').balans0).toBe('45000')
    expect(facts(xhtml, 'FinansiellaAnlaggningstillgangar').balans0).toBe('5000')
    expect(facts(xhtml, 'Tillgangar').balans0).toBe('380000')
  })

  it('tags the K2 names K3 renames under their K3 names', () => {
    const input = makeK3Input()
    input.rr.OvrigaBokslutsdispositioner = { current: -1_000, previous: 0 }
    input.br.OvrigaObeskattadeReserver = { current: 2_000, previous: 0 }
    const renamed = generateK3IxbrlDocument(input).xhtml
    expect(renamed).not.toContain('se-gen-base:OvrigaBokslutsdispositioner')
    expect(renamed).not.toContain('se-gen-base:OvrigaObeskattadeReserver')
    expect(facts(renamed, 'AndraBokslutsdispositioner').period0).toBe('-1000')
    expect(facts(renamed, 'AndraObeskattadeReserver').balans0).toBe('2000')
  })

  it('carries the förvaltningsberättelse texts K3 asks for, by concept', () => {
    expect(xhtml).toContain('se-gen-base:VerksamhetenArtInriktning')
    expect(xhtml).toContain('se-gen-base:ViktigaForhallandenVasentligaHandelser')
    expect(xhtml).toMatch(/name="se-gen-base:UppgiftAgareMerAnTioProcentAndelarRoster"[^>]*><p>Bolaget ägs till 100 procent/)
  })

  describe('förändringar i eget kapital', () => {
    it('opens at last year’s balances and closes at the balance sheet’s', () => {
      expect(facts(xhtml, 'Aktiekapital')).toMatchObject({ balans1: '25000', balans0: '25000' })
      expect(facts(xhtml, 'EgetKapital')).toEqual({ balans0: '245000', balans1: '125000' })
    })

    it('tags each movement with its post’s concept, decreases with sign="-"', () => {
      expect(facts(xhtml, 'ForandringEgetKapitalBalanseratResultatBalanserasNyRakning')).toEqual({ period0: '40000' })
      expect(facts(xhtml, 'ForandringEgetKapitalAretsResultatBalanserasNyRakning')).toEqual({ period0: '-40000' })
      expect(facts(xhtml, 'ForandringEgetKapitalTotaltBalanserasNyRakning')).toEqual({ period0: '0' })
      expect(facts(xhtml, 'ForandringEgetKapitalAretsResultatAretsResultat')).toEqual({ period0: '120000' })
      expect(facts(xhtml, 'ForandringEgetKapitalTotaltAretsResultat')).toEqual({ period0: '120000' })
    })

    it('as a statement of its own: both years, after the kassaflödesanalys, the jämförelseår from balans2', () => {
      const input = makeK3Input()
      input.k3!.equity = { ...input.k3!.equity, placement: 'separate_statement', previous: K3_EQUITY_PREVIOUS_YEAR.posts }
      const separate = generateK3IxbrlDocument(input).xhtml
      expect(XMLValidator.validate(separate)).toBe(true)
      const kfa = separate.indexOf('<h2>Kassaflödesanalys</h2>')
      const ek = separate.indexOf('<h2>Förändring av eget kapital (kr)</h2>')
      const noter = separate.indexOf('<h2>Noter</h2>')
      expect(kfa).toBeGreaterThan(0)
      expect(ek).toBeGreaterThan(kfa)
      expect(noter).toBeGreaterThan(ek)
      expect(separate).not.toContain('<h3>Förändringar i eget kapital</h3>')
      expect(facts(separate, 'EgetKapital')).toEqual({ balans0: '245000', balans1: '125000', balans2: '85000' })
      expect(facts(separate, 'BalanseratResultat')).toMatchObject({ balans2: '35000', balans1: '60000', balans0: '100000' })
      expect(facts(separate, 'ForandringEgetKapitalAretsResultatBalanserasNyRakning')).toEqual({ period1: '-25000', period0: '-40000' })
      expect(facts(separate, 'ForandringEgetKapitalTotaltAretsResultat')).toEqual({ period1: '40000', period0: '120000' })
    })

    it('declares balans2 for the jämförelseår when the flerårsöversikt did not', () => {
      const input = makeK3Input()
      input.forvaltningsberattelse.flerarsoversikt = input.forvaltningsberattelse.flerarsoversikt.slice(0, 2)
      input.forvaltningsberattelse.flerarsPerioder = input.forvaltningsberattelse.flerarsPerioder.slice(0, 2)
      // The kassaflödesanalys's jämförelseår starts there too: without it, nothing asks for the date.
      const cashFlow = input.k3!.cashFlow
      input.k3!.cashFlow = null
      expect(generateK3IxbrlDocument(input).xhtml).not.toContain('<xbrli:context id="balans2">')
      input.k3!.cashFlow = cashFlow
      const fromCashFlow = generateK3IxbrlDocument(input).xhtml
      expect(fromCashFlow).toMatch(/<xbrli:context id="balans2">[\s\S]*?<xbrli:instant>2023-12-31<\/xbrli:instant>/)
      expect(facts(fromCashFlow, 'LikvidaMedel').balans2).toBe('110000')
      input.k3!.cashFlow = null
      input.k3!.equity = { ...input.k3!.equity, placement: 'separate_statement', previous: K3_EQUITY_PREVIOUS_YEAR.posts }
      const separate = generateK3IxbrlDocument(input).xhtml
      expect(separate).toContain('<xbrli:context id="balans2">')
      expect(separate).toMatch(/<xbrli:context id="balans2">[\s\S]*?<xbrli:instant>2023-12-31<\/xbrli:instant>/)
      expect(facts(separate, 'EgetKapital').balans2).toBe('85000')
    })

    it('opens the jämförelseår on its own date when the flerårsöversikt\'s third column is an earlier year', () => {
      // Räkenskapsår 2022, 2024 and 2025 in the books: the third column is
      // 2022 and keeps balans2 (2022-12-31); the jämförelseår 2024 opens on
      // 2023-12-31, in a context of its own.
      const input = makeK3Input()
      const fb = input.forvaltningsberattelse
      fb.flerarsoversikt[2] = { ...fb.flerarsoversikt[2], year: '2022' }
      fb.flerarsPerioder[2] = { start: '2022-01-01', end: '2022-12-31' }
      input.k3!.equity = { ...input.k3!.equity, placement: 'separate_statement', previous: K3_EQUITY_PREVIOUS_YEAR.posts }
      const gap = generateK3IxbrlDocument(input).xhtml
      expect(XMLValidator.validate(gap)).toBe(true)
      const instant = (id: string) =>
        new RegExp(`<xbrli:context id="${id}">[\\s\\S]*?<xbrli:instant>([^<]+)</xbrli:instant>`).exec(gap)?.[1]
      expect(instant('balans2')).toBe('2022-12-31')
      expect(instant('balans3')).toBe('2023-12-31')
      expect(facts(gap, 'Soliditet').balans2).toBe('41,0')
      expect(facts(gap, 'LikvidaMedel')).toEqual({ balans3: '110000', balans1: '185000', balans0: '270000' })
      expect(facts(gap, 'EgetKapital')).toEqual({ balans3: '85000', balans1: '125000', balans0: '245000' })
    })

    it('names the rows as K3\'s matrix does, tags its own rows and prints the user\'s comment under the table (exempel 1)', () => {
      const input = makeK3Input()
      input.br = { ...input.br, FondUtvecklingsutgifter: { current: 30_000, previous: 0 }, BalanseratResultat: { current: 70_000, previous: 60_000 } }
      const COMMENT = 'Fonden för utvecklingsutgifter avser bolagets eget utvecklingsarbete.'
      input.k3!.equity = k3EquityFromSpecification(
        {
          kinds: ['resultatdisposition', 'aktivering_utvecklingsutgifter', 'arets_resultat'],
          row_labels: 'k3',
          comment: COMMENT,
          current: {
            posts: [
              { concept: 'Aktiekapital', label: 'Aktiekapital', bound: true, opening: 25_000, closing: 25_000, movements: {} },
              { concept: 'FondUtvecklingsutgifter', label: 'Fond för utvecklingsutgifter', bound: true, opening: 0, closing: 30_000, movements: { aktivering_utvecklingsutgifter: 30_000 } },
              { concept: 'BalanseratResultat', label: 'Balanserat resultat', bound: false, opening: 60_000, closing: 70_000, movements: { resultatdisposition: 40_000, aktivering_utvecklingsutgifter: -30_000 } },
              { concept: 'AretsResultatEgetKapital', label: 'Årets resultat', bound: false, opening: 40_000, closing: 120_000, movements: { resultatdisposition: -40_000, arets_resultat: 120_000 } },
            ],
          },
        },
        input.br,
      )
      const { xhtml: k3Rows, warnings: k3Warnings } = generateK3IxbrlDocument(input)
      expect(XMLValidator.validate(k3Rows)).toBe(true)
      expect(k3Warnings.filter((w) => w.startsWith('Förändringar i eget kapital'))).toEqual([])
      for (const label of ['Ingående balans', 'Balanseras i ny räkning', 'Aktivering av utvecklingsutgifter', 'Utgående balans']) {
        expect(k3Rows).toContain(`<th>${label}</th>`)
      }
      expect(k3Rows).not.toContain('Belopp vid årets ingång')
      expect(facts(k3Rows, 'ForandringEgetKapitalFondUtvecklingsutgifterAktiveringUtvecklingsutgifter')).toEqual({ period0: '30000' })
      expect(facts(k3Rows, 'ForandringEgetKapitalBalanseratResultatAktiveringUtvecklingsutgifter')).toEqual({ period0: '30000' })
      expect(facts(k3Rows, 'ForandringEgetKapitalTotaltAktiveringUtvecklingsutgifter')).toEqual({ period0: '0' })
      const tagged = `<ix:nonNumeric contextRef="period0" name="se-gen-base:ForandringEgetKapitalKommentar"><p>${COMMENT}</p></ix:nonNumeric>`
      expect(k3Rows.split(tagged)).toHaveLength(2)
      const table = k3Rows.indexOf('<h3>Förändringar i eget kapital</h3>')
      expect(k3Rows.indexOf(tagged)).toBeGreaterThan(k3Rows.indexOf('</table>', table))
      expect(k3Rows.indexOf(tagged)).toBeLessThan(k3Rows.indexOf('<h3>Resultatdisposition</h3>'))

      // As a statement of its own: under the year's table, the last one.
      input.k3!.equity = { ...input.k3!.equity, placement: 'separate_statement', previous: K3_EQUITY_PREVIOUS_YEAR.posts }
      const separate = generateK3IxbrlDocument(input).xhtml
      expect(XMLValidator.validate(separate)).toBe(true)
      expect(separate.split(tagged)).toHaveLength(2)
      const statement = separate.indexOf('<h2>Förändring av eget kapital (kr)</h2>')
      const lastTable = separate.indexOf('</table>', separate.indexOf('<h3>2025-01-01', statement))
      expect(lastTable).toBeGreaterThan(statement)
      expect(separate.indexOf(tagged)).toBeGreaterThan(lastTable)
      expect(separate.indexOf(tagged)).toBeLessThan(separate.indexOf('<h2>Noter</h2>'))

      // No comment, no fact.
      const { comment: _omitted, ...withoutComment } = input.k3!.equity
      input.k3!.equity = withoutComment
      expect(generateK3IxbrlDocument(input).xhtml).not.toContain('ForandringEgetKapitalKommentar')
    })

    it('opens the first K3 year after K2 with its transition: Justering av ingående balans, then Justerad ingående balans at the year\'s start', () => {
      // The transition verifikat books an accrual K2 left out, 10 000 kr, against balanserat resultat (K3 35.11).
      const input = makeK3Input({
        current: [
          { account_number: '2091', account_name: 'Balanserad vinst', closing_debit: 10_000, closing_credit: 0 },
          { account_number: '2990', account_name: 'Övriga upplupna kostnader', closing_debit: 0, closing_credit: 10_000 },
        ],
      })
      input.k3!.equity = k3EquityFromSpecification(
        {
          kinds: ['andrad_redovisningsprincip', 'resultatdisposition', 'arets_resultat'],
          row_labels: 'k3',
          current: {
            posts: [
              { concept: 'Aktiekapital', label: 'Aktiekapital', bound: true, opening: 25_000, closing: 25_000, movements: {} },
              { concept: 'BalanseratResultat', label: 'Balanserat resultat', bound: false, opening: 60_000, closing: 90_000, movements: { andrad_redovisningsprincip: -10_000, resultatdisposition: 40_000 } },
              { concept: 'AretsResultatEgetKapital', label: 'Årets resultat', bound: false, opening: 40_000, closing: 120_000, movements: { resultatdisposition: -40_000, arets_resultat: 120_000 } },
            ],
          },
        },
        input.br,
      )
      const { xhtml: first, warnings: firstWarnings } = generateK3IxbrlDocument(input)
      expect(XMLValidator.validate(first)).toBe(true)
      expect(firstWarnings.filter((w) => w.startsWith('Förändringar i eget kapital'))).toEqual([])
      const start = first.indexOf('<h3>Förändringar i eget kapital</h3>')
      const table = first.slice(start, first.indexOf('</table>', start))
      expect([...table.matchAll(/<tr[^>]*><th>([^<]*)<\/th>/g)].map((match) => match[1])).toEqual([
        'Förändringar i eget kapital',
        'Ingående balans',
        'Justering av ingående balans',
        'Effekt av byte av redovisningsprincip',
        'Justerad ingående balans',
        'Balanseras i ny räkning',
        'Årets resultat',
        'Utgående balans',
      ])
      expect(facts(first, 'ForandringEgetKapitalBalanseratResultatEffektByteRedovisningsprincip')).toEqual({ balans1: '-10000' })
      expect(facts(first, 'ForandringEgetKapitalTotaltEffektByteRedovisningsprincip')).toEqual({ balans1: '-10000' })
      expect(facts(first, 'ForandringEgetKapitalJusteradAktiekapital')).toEqual({ balans1: '25000' })
      expect(facts(first, 'ForandringEgetKapitalJusteradBalanseratResultat')).toEqual({ balans1: '50000' })
      expect(facts(first, 'ForandringEgetKapitalJusteradAretsResultat')).toEqual({ balans1: '40000' })
      expect(facts(first, 'ForandringEgetKapitalJusteradTotalt')).toEqual({ balans1: '115000' })
      // The opening is last year's balance sheet, the closing this year's.
      expect(facts(first, 'EgetKapital')).toEqual({ balans0: '235000', balans1: '125000' })

      // As a statement of its own: the jämförelseår, K2's last year, has nothing to adjust.
      input.k3!.equity = { ...input.k3!.equity, placement: 'separate_statement', previous: K3_EQUITY_PREVIOUS_YEAR.posts }
      const separate = generateK3IxbrlDocument(input).xhtml
      expect(XMLValidator.validate(separate)).toBe(true)
      expect(separate.split('<th>Justerad ingående balans</th>')).toHaveLength(2)
      expect(facts(separate, 'ForandringEgetKapitalJusteradTotalt')).toEqual({ balans1: '115000' })
    })

    it('shows the fallback built from closing balances the same way', () => {
      const input = makeK3Input()
      input.k3!.equity = k3EquityFromClosingBalances(input.br)
      const fallback = generateK3IxbrlDocument(input).xhtml
      expect(facts(fallback, 'ForandringEgetKapitalAretsResultatBalanserasNyRakning')).toEqual({ period0: '-40000' })
      expect(facts(fallback, 'EgetKapital')).toEqual({ balans0: '245000', balans1: '125000' })
    })
  })

  describe('kassaflödesanalys', () => {
    it('tags the chapter 7 lines in the context of each year', () => {
      expect(facts(xhtml, 'JusteringPosterSomInteIngarIKassaflodet')).toEqual({ period0: '20000', period1: '8000' })
      expect(facts(xhtml, 'KassaflodeLopandeVerksamhetenForeForandringarRorelsekapital')).toEqual({
        period0: '170000',
        period1: '63000',
      })
      expect(facts(xhtml, 'ForandringKassaflodeRorelsefodringar')).toEqual({ period0: '-50000', period1: '0' })
      expect(facts(xhtml, 'KassaflodeLopandeVerksamheten')).toEqual({ period0: '85000', period1: '75000' })
      expect(facts(xhtml, 'AretsKassaflode')).toEqual({ period0: '85000', period1: '75000' })
    })

    it('tags "Minskning av kassaflöde …" concepts positive with a presentational minus', () => {
      expect(facts(xhtml, 'ErlagdRanta')).toEqual({ period0: '4000', period1: '2000' })
      expect(precededByMinus(xhtml, 'ErlagdRanta', 'period0')).toBe(true)
      expect(precededByMinus(xhtml, 'ErlagdRanta', 'period1')).toBe(true)
      expect(facts(xhtml, 'BetaldSkatt')).toEqual({ period0: '1340', period1: '5000' })
      expect(facts(xhtml, 'ErhallenRanta')).toEqual({ period0: '1000', period1: '0' })
      expect(precededByMinus(xhtml, 'ErhallenRanta', 'period0')).toBe(false)
    })

    it('tags likvida medel as balances at the start and the end of each year', () => {
      expect(facts(xhtml, 'LikvidaMedel')).toEqual({ balans2: '110000', balans1: '185000', balans0: '270000' })
      // The jämförelseår's end is this year's start: the same fact twice, value-identical.
      expect(xhtml.match(/contextRef="balans1" name="se-gen-base:LikvidaMedel"[^>]*>185 000</g)).toHaveLength(2)
    })

    it('repeats the RR figure on the result line, so the duplicate fact is value-identical', () => {
      expect(new Set(Object.values(facts(xhtml, 'Rorelseresultat')))).toEqual(new Set(['154340', '62000']))
      expect(xhtml.match(/name="se-gen-base:Rorelseresultat"/g)).toHaveLength(4)
    })

    it('leaves the comparative column empty when the statement has no comparative year', () => {
      const input = makeK3Input()
      const current = Object.fromEntries(input.k3!.cashFlow!.rows.map((row) => [row.key, row.current]))
      input.k3!.cashFlow = k3CashFlowFromStatement({ current: { amounts: current, reconciliation: { is_reconciled: true } }, previous: null })
      const single = generateK3IxbrlDocument(input).xhtml
      expect(facts(single, 'KassaflodeLopandeVerksamheten')).toEqual({ period0: '85000' })
      expect(facts(single, 'LikvidaMedel')).toEqual({ balans1: '185000', balans0: '270000' })
    })

    it('fills the comparative column and prints a zero decrease as 0, not −0', () => {
      const input = makeK3Input()
      const current = Object.fromEntries(input.k3!.cashFlow!.rows.map((row) => [row.key, row.current]))
      input.k3!.cashFlow = k3CashFlowFromStatement({
        current: { amounts: current, reconciliation: { is_reconciled: true } },
        previous: {
          amounts: {
            rorelseresultat: 62_000,
            kassaflode_fore_rorelsekapital: 62_000,
            kassaflode_lopande: 62_000,
            investering_materiella: -80_000,
            kassaflode_investering: -80_000,
            arets_kassaflode: -18_000,
            likvida_medel_ib: 203_000,
            likvida_medel_ub: 185_000,
          },
          reconciliation: { is_reconciled: true },
        },
      })
      const withPrevious = generateK3IxbrlDocument(input).xhtml
      expect(facts(withPrevious, 'InvesteringMateriellaAnlaggningstillgangar')).toEqual({ period0: '0', period1: '80000' })
      expect(precededByMinus(withPrevious, 'InvesteringMateriellaAnlaggningstillgangar', 'period0')).toBe(false)
      expect(precededByMinus(withPrevious, 'InvesteringMateriellaAnlaggningstillgangar', 'period1')).toBe(true)
      expect(facts(withPrevious, 'LikvidaMedel')).toEqual({ balans2: '203000', balans1: '185000', balans0: '270000' })
    })

    it('is left out when the report has none', () => {
      const input = makeK3Input()
      input.k3!.cashFlow = null
      expect(generateK3IxbrlDocument(input).xhtml).not.toContain('Kassaflödesanalys')
    })
  })

  it('renders the revisorspåteckning with the K3 tuple', () => {
    const input = makeK3Input()
    input.revisorspateckning = {
      required: true,
      revisionsbolag: 'Revisionsbyrån AB',
      opinion: 'unmodified',
      revisorer: [
        { firstName: 'Rita', lastName: 'Revisor', titel: 'Huvudansvarig revisor', huvudansvarig: true, signedDate: '2026-02-21' },
      ],
    }
    const signed = generateK3IxbrlDocument(input).xhtml
    expect(signed).toContain('<ix:tuple name="se-gaap-ext:UnderskriftRevisorspateckningTuple"')
    expect(signed).toMatch(/name="se-cd-base:ValtRevisionsbolagsnamn">Revisionsbyrån AB/)
    expect(signed).toMatch(/name="se-gen-base:RevisorspateckningRevisionsberattelseEnligtStandardutformning">2026-02-21/)
  })

  it('passes the input warnings through', () => {
    expect(warnings).toEqual([])
  })

  it('tags the note on lån till ledande befattningshavare (ÅRL 5 kap. 18 §) as one fact with its paragraphs', () => {
    const input = makeK3Input()
    input.noter = [
      ...input.noter,
      { number: input.noter.length + 1, title: 'Lån till ledande befattningshavare', body: 'Lån om 5 000 kr.\n\nUtan ränta.' },
    ]
    const document = generateK3IxbrlDocument(input).xhtml
    expect(XMLValidator.validate(document)).toBe(true)
    expect(document).toMatch(
      /contextRef="period0" name="se-gen-base:NotLanSakerheterAtagandenFormanLedandeBefattningshavare"[^>]*><p>Lån om 5 000 kr\.<\/p>\s*<p>Utan ränta\.<\/p><\/ix:nonNumeric>/,
    )
  })

  describe('notes tagged with the concepts they carry', () => {
    const parts = [
      { concept: 'RedovisningsVarderingsprinciper', text: 'Årsredovisningen är upprättad enligt K3.' },
      { concept: 'RedovisningsVarderingsprinciper', text: 'Värderingsprinciper: anskaffningsvärde.' },
      { concept: 'RedovisningsprinciperIntakter', text: 'Intäktsredovisning: vid leverans.' },
      { concept: 'RedovisningsprinciperVarulager', text: 'Varulager: först in, först ut.' },
    ]
    const withPrinciples = (body: string) => {
      const input = makeK3Input()
      input.noter[0] = { ...input.noter[0], body, conceptTexts: parts }
      return generateK3IxbrlDocument(input).xhtml
    }

    it('tags each principle of note 1 with its own concept, one fact per concept', () => {
      const document = withPrinciples(parts.map((part) => part.text).join('\n\n'))
      expect(XMLValidator.validate(document)).toBe(true)
      expect(document).toContain(
        '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsVarderingsprinciper"><p>Årsredovisningen är upprättad enligt K3.</p>\n<p>Värderingsprinciper: anskaffningsvärde.</p></ix:nonNumeric>',
      )
      expect(document).toContain(
        '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsprinciperIntakter"><p>Intäktsredovisning: vid leverans.</p></ix:nonNumeric>',
      )
      expect(document).toContain(
        '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsprinciperVarulager"><p>Varulager: först in, först ut.</p></ix:nonNumeric>',
      )
      expect(document.match(/name="se-gen-base:RedovisningsVarderingsprinciper"/g)).toHaveLength(1)
    })

    it('tags a note 1 the user rewrote as one fact of the general concept', () => {
      const document = withPrinciples('Egen text om principerna.')
      expect(document).toContain(
        '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsVarderingsprinciper"><p>Egen text om principerna.</p></ix:nonNumeric>',
      )
      expect(document).not.toContain('se-gen-base:RedovisningsprinciperIntakter')
    })

    it('tags a note of the disclosure matrix with its concept, not as a second principles fact', () => {
      const input = makeK3Input()
      input.noter = [
        ...input.noter,
        {
          number: input.noter.length + 1,
          title: 'Avvikelser från redovisningsprinciper',
          body: 'Skälen för avvikelsen.',
          concept: 'RedovisningsprinciperAvvikelserGrundlaggandePrinciper',
        },
      ]
      const document = generateK3IxbrlDocument(input).xhtml
      expect(document).toContain(
        '<ix:nonNumeric contextRef="period0" name="se-gen-base:RedovisningsprinciperAvvikelserGrundlaggandePrinciper"><p>Skälen för avvikelsen.</p></ix:nonNumeric>',
      )
      expect(document.match(/name="se-gen-base:RedovisningsVarderingsprinciper"/g)).toHaveLength(1)
    })
  })

  describe('ArsredovisningEjTaggadInformation', () => {
    const flag = (document: string) =>
      /<ix:nonNumeric contextRef="period0" name="se-misc-base:ArsredovisningEjTaggadInformation">(true|false)<\/ix:nonNumeric>/.exec(
        document,
      )?.[1]

    it('references the race taxonomy that holds it, in the order of K3 example 1', () => {
      expect([...xhtml.matchAll(/<link:schemaRef [^>]*xlink:href="([^"]+)"/g)].map((match) => match[1])).toEqual([
        'http://xbrl.taxonomier.se/se/fr/gaap/k3/risbs/2021-10-31/se-k3-risbs-2021-10-31.xsd',
        'http://xbrl.taxonomier.se/se/fr/misc/race/2017-09-30/se-misc-race-2017-09-30.xsd',
        'http://xbrl.taxonomier.se/se/fr/gaap/coa/rplc/2020-12-01/se-coa-rplc-2020-12-01.xsd',
      ])
      expect(xhtml).toContain('xmlns:se-misc-base="http://www.taxonomier.se/se/fr/misc-base/2017-09-30"')
    })

    it('is true while a note prints information untagged (the sentence on long-term debt)', () => {
      expect(xhtml).toContain('<p>Inga skulder förfaller senare än fem år efter balansdagen.</p>')
      expect(flag(xhtml)).toBe('true')
    })

    it('is false once every piece of information is tagged', () => {
      const input = makeK3Input()
      input.noter = input.noter.filter((note) => note.title !== 'Långfristiga skulder')
      expect(flag(generateK3IxbrlDocument(input).xhtml)).toBe('false')
    })
  })

  describe('kontrollbalansräkning', () => {
    const kontrollbalansFacts = (document: string) =>
      [...document.matchAll(/name="se-gen-base:Kontrollbalansrakning">([^<]*)</g)].map((match) => match[1])

    it('prints the fixed sentence when no item of the disclosure matrix speaks for it', () => {
      const input = makeK3Input()
      input.forvaltningsberattelse.kontrollbalansrakningUpprattad = true
      expect(kontrollbalansFacts(generateK3IxbrlDocument(input).xhtml)).toEqual([
        'Kontrollbalansräkning har upprättats under räkenskapsåret enligt ABL 25 kap.',
      ])
    })

    it('tags only the company’s own text when the matrix item printed it, as the K3 PDF does', () => {
      const input = makeK3Input()
      input.forvaltningsberattelse.kontrollbalansrakningUpprattad = true
      input.k3!.forvaltningsberattelse = [
        ...input.k3!.forvaltningsberattelse,
        { concept: 'Kontrollbalansrakning', heading: 'Kontrollbalansräkning', text: 'En kontrollbalansräkning upprättades i mars.' },
      ]
      const document = generateK3IxbrlDocument(input).xhtml
      expect(document.match(/name="se-gen-base:Kontrollbalansrakning"/g)).toHaveLength(1)
      expect(document).toContain(
        'name="se-gen-base:Kontrollbalansrakning"><p>En kontrollbalansräkning upprättades i mars.</p></ix:nonNumeric>',
      )
      expect(document).not.toContain('har upprättats under räkenskapsåret enligt ABL 25 kap.')
    })
  })

  it('heads the description of the business "Verksamheten", as the K3 PDF and the taxonomy do', () => {
    expect(xhtml).toMatch(/<h3>Verksamheten<\/h3>\n<ix:nonNumeric contextRef="period0" name="se-gen-base:VerksamhetenArtInriktning">/)
    expect(xhtml).not.toContain('Allmänt om verksamheten')
  })

  it('refuses a K2 entry point and an input without its K3 part', () => {
    expect(() => generateK3IxbrlDocument(makeInput())).toThrow(/not a K3 entry point/)
    const input = makeK3Input()
    delete input.k3
    expect(() => generateK3IxbrlDocument(input)).toThrow(/no K3 part/)
  })
})

describe('generateIxbrlDocument', () => {
  it('builds the K2 document for a K2 entry point, unchanged', () => {
    const input = makeInput()
    expect(generateIxbrlDocument(input).xhtml).toBe(generateK2IxbrlDocument(input).xhtml)
  })

  it('builds the K3 document for a K3 entry point', () => {
    const input = makeK3Input()
    expect(generateIxbrlDocument(input).xhtml).toBe(generateK3IxbrlDocument(input).xhtml)
  })
})
