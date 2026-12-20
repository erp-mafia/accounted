import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { XMLValidator } from 'fast-xml-parser'
import { describe, expect, it } from 'vitest'
import type { TrialBalanceRow } from '@/types'
import { computeInk3Underlag } from '@/lib/reports/ink3/ink3-engine'
import { INK3_FIELD_TABLES, resolveInk3FieldTable } from '@/lib/reports/ink3/field-table'
import type { Ink3FirstPageField, Ink3Underlag } from '@/lib/reports/ink3/types'
import { incomeTaxXbrlTaxonomy } from '../element-map'
import { IncomeTaxXbrlPeriodNotSupportedError, IncomeTaxXbrlRefusedError } from '../ink2-xbrl'
import { buildInk3Xbrl, INK3_FIRST_PAGE_CODES, ink3XbrlTaxonomyFor } from '../ink3-xbrl'
import { factLines, parseInstance, type ParsedInstance } from './parse-instance'

const EXAMPLES = join(process.cwd(), 'docs', 'reference', 'inkomstdeklaration', 'exempel')

function underlag(input: {
  start: string
  end: string
  orgNumber: string
  filing?: Record<string, number | string>
  firstPage?: Record<string, number>
  /** Fields beyond the filing, as the engine gives every field of the table (zeros included). */
  fields?: Array<{ code: string; blankett: string; value: number }>
  blanketter?: string[]
  complete?: boolean
  warnings?: string[]
  blockers?: string[]
}): Ink3Underlag {
  const firstPage = Object.entries(input.firstPage ?? {}).map(
    ([ruta, value]) => ({ ruta, value, group: 'inkomstskatt', label: ruta, unit: 'kr', computed: value, source: 'input', overridable: true }) as Ink3FirstPageField,
  )
  return {
    fiscalYear: { id: 'fy', name: 'Räkenskapsår', start: input.start, end: input.end, isClosed: true },
    companyInfo: { companyName: 'Exempelföreningen', orgNumber: input.orgNumber },
    blanketter: input.blanketter ?? ['INK3R', 'INK3S', 'INK3SUF'],
    fields: input.fields ?? [],
    filing: input.filing ?? {},
    firstPage,
    complete: input.complete ?? true,
    warnings: input.warnings ?? [],
    blockers: input.blockers ?? [],
  } as unknown as Ink3Underlag
}

/**
 * Skatteverket's example, entered as the underlag's boxes: each fact back to
 * the field code it is filed from (a code of the edition's INK3R, INK3S or
 * INK3SUF, else the first page's ruta), the sign of a plus and minus pair
 * read from the value, and each ändamål to its box.
 */
function underlagFromExample(
  file: string,
  version: string,
  year?: string,
): { parsed: ParsedInstance; input: Ink3Underlag; skipped: string[] } {
  const original = parseInstance(readFileSync(join(EXAMPLES, file), 'utf8'))
  // The INK3 engine's field tables start at 2025P4: an example for 2024 is
  // read as the same declaration for the next year, which the same version
  // covers (Användningsperioder: 2024-09-12 for 2024P4 to 2026P3).
  const shift = (date: string) => (year ? `${year}${date.slice(4)}` : date)
  const parsed: ParsedInstance = {
    ...original,
    contexts: Object.fromEntries(
      Object.entries(original.contexts).map(([id, context]) => [
        id,
        {
          ...context,
          period: 'instant' in context.period ? { instant: shift(context.period.instant) } : { startDate: shift(context.period.startDate), endDate: shift(context.period.endDate) },
        },
      ]),
    ),
    facts: original.facts.map((fact) => (fact.name.startsWith('Rakenskapsar') ? { ...fact, value: shift(fact.value) } : fact)),
  }
  const taxonomy = incomeTaxXbrlTaxonomy('INK3', version)!
  const period = Object.values(parsed.contexts).find((context) => 'startDate' in context.period)!.period as { startDate: string; endDate: string }
  const table = resolveInk3FieldTable(period.endDate)
  const rutaOf: Record<string, string> = { ...Object.fromEntries(Object.entries(INK3_FIRST_PAGE_CODES).map(([ruta, code]) => [code, ruta])), '1581': '1.15', '1582': '1.15' }
  const filing: Record<string, number | string> = {}
  const firstPage: Record<string, number> = {}
  const skipped: string[] = []
  for (const fact of parsed.facts) {
    const element = taxonomy.byName.get(fact.name)!
    if (element.mandatory || element.members) continue
    if (element.enumeration) {
      const member = element.enumeration.find((value) => value.member === fact.value)!
      filing[member.code!] = 'X'
      continue
    }
    if (element.datatype === 'xbrli:booleanItemType') {
      filing[element.codes.find((code) => code.role === String(fact.value))!.code] = 'X'
      continue
    }
    const amount = Number(fact.value)
    if (element.tuple === 'FastighetensUthyrdaDelTuple') {
      // The form takes a whole percent (8614, Numeriskt_N): a fraction such
      // as 0.1965 is no box value, so the tuple is left out here.
      skipped.push(fact.name)
      continue
    }
    const role = amount < 0 ? 'minus' : 'value'
    const candidates = element.codes.filter((code) => (role === 'minus' ? code.role === 'minus' : code.role !== 'minus'))
    const inTable = candidates.find((code) => table.byCode.has(code.code))
    if (inTable) filing[inTable.code] = Math.abs(amount)
    else if (rutaOf[candidates[0].code]) firstPage[rutaOf[candidates[0].code]] = Math.abs(amount)
    else throw new Error(`no box for ${fact.name}`)
  }
  const organisationsnummer = Object.values(parsed.contexts)[0].identifier
  return {
    parsed,
    input: underlag({ start: period.startDate, end: period.endDate, orgNumber: `${organisationsnummer.slice(0, 6)}-${organisationsnummer.slice(6)}`, filing, firstPage }),
    skipped,
  }
}

describe("buildInk3Xbrl against Skatteverket's examples", () => {
  it('files example 1 for 2024-09-12 fact for fact, ändamål tuples included', () => {
    const { parsed: theirs, input, skipped } = underlagFromExample('exempel-1-ink3-2024-09-12_rev20251119.xbrl', '2024-09-12', '2025')
    expect(skipped).toEqual(['FastighetensUthyrdaAndelTotalYta', 'FastighetensUthyrdaDelKvadratmeter'])
    const ours = parseInstance(buildInk3Xbrl(input))
    expect(factLines(ours)).toEqual(factLines({ ...theirs, facts: theirs.facts.filter((fact) => !skipped.includes(fact.name)) }))
    expect(ours.facts.filter((fact) => fact.tuple?.endsWith('AndamalEnligtStadgarnaTuple')).map((fact) => fact.value)).toEqual([
      'se-mem-base:ReligiosVerksamhetMember',
      'se-mem-base:SocialHjalpverksamhetMember',
    ])
  })

  it('files example 1 for 2026-08-31 fact for fact, with the balansdag at the year end', () => {
    const { parsed: theirs, input } = underlagFromExample('exempel-1-ink3-2026-08-31.xbrl', '2026-08-31')
    const ours = parseInstance(buildInk3Xbrl(input))
    // As in the INK2 example of the same version, BALANS0 is the räkenskapsår's first day.
    const balans = Object.entries(theirs.contexts).find(([, context]) => 'instant' in context.period)!
    expect(balans[1].period).toEqual({ instant: '2026-01-01' })
    expect(factLines(ours)).toEqual(
      factLines({ ...theirs, contexts: { ...theirs.contexts, [balans[0]]: { ...balans[1], period: { instant: '2026-12-31' } } } }),
    )
  })
})

/** Trial balance rows from signed balances (debit positive), as the INK3 engine's own tests build them. */
function tb(balances: Record<string, number>): TrialBalanceRow[] {
  return Object.entries(balances).map(([account, balance]) => ({
    account_number: account,
    account_name: `Konto ${account}`,
    account_class: Number(account.charAt(0)),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: balance > 0 ? balance : 0,
    closing_credit: balance < 0 ? -balance : 0,
  }))
}

describe('buildInk3Xbrl on an underlag the INK3 engine computes', () => {
  // The INK3 engine test's förening: medlemsavgifter 42 000, försäljning
  // 120 000, bidrag 10 000, varor 60 000, lokal 80 000, telefon 14 000.
  const engine = (treatments: Record<string, 'taxable' | 'exempt' | 'shared'>, fieldOverrides: Record<string, number | boolean | string> = {}) =>
    computeInk3Underlag({
      table: INK3_FIELD_TABLES['2026P4'],
      inputs: { allmannyttig: true, accountTreatments: treatments, fieldOverrides },
      closedRows: tb({ '1930': 50_000, '2068': -20_000, '2069': -18_000, '2440': -12_000 }),
      preClosingRows: tb({ '1930': 50_000, '2068': -20_000, '2440': -12_000, '3901': -42_000, '3010': -120_000, '3990': -10_000, '4010': 60_000, '5010': 80_000, '6110': 14_000 }),
      closingAccount: '2069',
      fonder: [],
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      isClosed: true,
      hasLinkedClosingEntry: true,
      equityVerifikat: null,
    })
  const asUnderlag = (result: ReturnType<typeof engine>) =>
    ({
      ...result,
      fiscalYear: { id: 'fy', name: 'Räkenskapsår 2026', start: '2026-01-01', end: '2026-12-31', isClosed: true },
      companyInfo: { companyName: 'Exempelföreningen', orgNumber: '802400-1234' },
    }) as unknown as Ink3Underlag

  it('builds the instance, every total adding up, once each account is classified and an ändamål ticked', () => {
    const result = engine({ '3901': 'exempt', '3010': 'taxable', '3990': 'exempt', '4010': 'taxable', '5010': 'taxable', '6110': 'taxable' }, { '8822': true })
    expect(result.complete).toBe(true)
    const parsed = parseInstance(buildInk3Xbrl(asUnderlag(result)))
    const value = (name: string) => parsed.facts.find((fact) => fact.name === name)?.value
    expect(value('AretsResultat')).toBe('18000')
    expect(parsed.facts.filter((fact) => fact.tuple?.endsWith('AndamalEnligtStadgarnaTuple')).map((fact) => fact.value)).toEqual(['se-mem-base:IdrottMember'])
  })

  it('refuses an underlag the engine says is not complete, with its warnings', () => {
    const result = engine({ '3010': 'taxable', '5010': 'shared' })
    expect(result.complete).toBe(false)
    expect(() => buildInk3Xbrl(asUnderlag(result))).toThrow(IncomeTaxXbrlRefusedError)
  })

  it('refuses a filed 0 on one part of a shared element when the other part has an amount', () => {
    // The user sets INK3SUF 4.1 Medlemsavgifter to 0; INK3R 6.1 keeps the books' 42 000.
    // The filing leaves the 0 out, and Skatteverket would read 42 000 on both.
    const result = engine({ '3901': 'exempt', '3010': 'taxable', '3990': 'exempt', '4010': 'taxable', '5010': 'taxable', '6110': 'taxable' }, { '8822': true, '8640': 0 })
    expect(result.complete).toBe(true)
    expect(result.filing['8640']).toBeUndefined()
    expect(() => buildInk3Xbrl(asUnderlag(result))).toThrow(
      expect.objectContaining({
        reasons: ['"Medlemsavgifter" är 42000 kr på INK3R (fält 8650) men 0 kr på INK3SUF (fält 8640). Skatteverkets taxonomi har ett enda värde för båda, så de måste vara lika.'],
      }),
    )
  })
})

describe('buildInk3Xbrl', () => {
  const base = { start: '2026-01-01', end: '2026-12-31', orgNumber: '802400-1234' }

  it('writes one tuple per ticked ändamål, its value the member, and the description beside them', () => {
    const xml = buildInk3Xbrl(underlag({ ...base, filing: { '8822': 'X', '8828': 'X', '8619': 'X', '8620': 'Körsång för barn' } }))
    expect(XMLValidator.validate(xml)).toBe(true)
    expect(xml.match(/<se-ink3-ext:ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaTuple>/g)).toHaveLength(3)
    expect(xml).toContain('<se-tax-base:ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaList contextRef="period0">se-mem-base:IdrottMember</se-tax-base:ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaList>')
    expect(xml).toContain('Körsång för barn</se-tax-base:AnnanLikvardigVerksamhetEnligtForeningensEllerTrossamfundetsStadgar>')
    expect(parseInstance(xml).namespaces['se-mem-base']).toBe('http://www.taxonomier.se/se/fr/mem-base/2021-10-31')
  })

  it('writes a text without the characters XML 1.0 cannot carry, and counts its length without them', () => {
    // A vertical tab and a U+0001 pasted into the description: invisible, and not an XML Char (XML 1.0, 2.2).
    const xml = buildInk3Xbrl(underlag({ ...base, filing: { '8619': 'X', '8620': 'Körsång\u000B för barn\u0001 ' } }))
    expect(xml).not.toMatch(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u)
    expect(xml).toContain('>Körsång för barn</se-tax-base:AnnanLikvardigVerksamhetEnligtForeningensEllerTrossamfundetsStadgar>')
    expect(() => buildInk3Xbrl(underlag({ ...base, filing: { '8619': 'X', '8620': `${'x'.repeat(36)}\u0001` } }))).not.toThrow()
  })

  it('writes the let-out share of a fastighet as procent (a fraction) and kvm in their units', () => {
    const xml = buildInk3Xbrl(underlag({ ...base, filing: { '8614': 75, '8615': 120 } }))
    expect(xml).toContain('<se-gen-base:FastighetensUthyrdaAndelTotalYta contextRef="period0" unitRef="procent" decimals="4">0.7500</se-gen-base:FastighetensUthyrdaAndelTotalYta>')
    expect(xml).toContain('<se-gen-base:FastighetensUthyrdaDelKvadratmeter contextRef="period0" unitRef="kvm" decimals="0">120</se-gen-base:FastighetensUthyrdaDelKvadratmeter>')
    expect(parseInstance(xml).units).toEqual({ procent: 'xbrli:pure', kvm: 'utr:sqm' })
  })

  it('maps the first page by ruta, and 1.15 to the version\'s gåva', () => {
    const facts = parseInstance(buildInk3Xbrl(underlag({ ...base, firstPage: { '1.1': 5000, '1.15': 2000 } }))).facts
    expect(facts.filter((fact) => fact.unitRef).map((fact) => `${fact.name} ${fact.value}`)).toEqual([
      'OverskottAvNaringsverksamhet 5000',
      'UnderlagForSkattereduktionForGava 2000',
    ])
  })

  describe('refuses', () => {
    const refusal = (input: Ink3Underlag) => {
      try {
        buildInk3Xbrl(input)
      } catch (err) {
        expect(err).toBeInstanceOf(IncomeTaxXbrlRefusedError)
        return (err as IncomeTaxXbrlRefusedError).reasons
      }
      throw new Error('not refused')
    }

    it('an underlag that has something to put right first, with those reasons and not the other warnings', () => {
      const blockers = ['Balansräkningen är inte i balans.', 'Ange om föreningen är allmännyttig.']
      expect(refusal(underlag({ ...base, complete: false, blockers, warnings: [...blockers, 'Räkenskapsåret är inte stängt.'] }))).toEqual(blockers)
    })

    it('two parts of one element that differ (Medlemsavgifter on INK3SUF and INK3R)', () => {
      expect(refusal(underlag({ ...base, filing: { '8640': 1000, '8650': 900 } }))[0]).toMatch(/^"Medlemsavgifter" är 1000 kr på INK3SUF \(fält 8640\) men 900 kr på INK3R \(fält 8650\)\./)
    })

    it('a filed part that says 0 where the other part has an amount, though the filing leaves the 0 out', () => {
      const zero = [{ code: '8650', blankett: 'INK3R', value: 0 }]
      expect(refusal(underlag({ ...base, filing: { '8640': 1000 }, fields: zero }))).toEqual([
        '"Medlemsavgifter" är 1000 kr på INK3SUF (fält 8640) men 0 kr på INK3R (fält 8650). Skatteverkets taxonomi har ett enda värde för båda, så de måste vara lika.',
      ])
      // A part that is not filed (INK3SUF alone, for a förening with only tax-exempt activity) has nothing to agree with.
      const facts = parseInstance(buildInk3Xbrl(underlag({ ...base, filing: { '8640': 1000 }, fields: zero, blanketter: ['INK3SUF'] }))).facts
      expect(facts.find((fact) => fact.name === 'Medlemsavgifter')?.value).toBe('1000')
    })

    it('a fastighet tuple with one of its two members', () => {
      expect(refusal(underlag({ ...base, filing: { '8615': 120 } }))[0]).toMatch(/behöver både "Procent" och "Kvadratmeter": "Procent" saknas\.$/)
    })

    it('a description longer than the workbook takes', () => {
      expect(refusal(underlag({ ...base, filing: { '8619': 'X', '8620': 'x'.repeat(37) } }))).toEqual([
        'Fält 8620 "Beskrivning av annan likvärdig verksamhet" har 37 tecken, men Skatteverkets taxonomi tar högst 36.',
      ])
    })

    it('1.15 förnybar el in kilowattimmar (2024-09-12), whose unit the examples never show', () => {
      expect(refusal(underlag({ start: '2025-01-01', end: '2025-12-31', orgNumber: '802400-1234', firstPage: { '1.15': 3000 } }))[0]).toMatch(/^Punkt 1\.15 Förnybar el anges i kilowattimmar/)
    })

    it('a total its terms do not add up to', () => {
      expect(refusal(underlag({ ...base, filing: { '8650': 1000, '8663': 900 } }))).toEqual(['"Årets resultat enligt bokföringen" är 900 kr, men delarna blir 1000 kr. Rätta underlaget så att summan stämmer.'])
    })

    it('a räkenskapsår before 2024-09-01', () => {
      expect(ink3XbrlTaxonomyFor('2024-08-31')).toBeNull()
      expect(() => buildInk3Xbrl(underlag({ start: '2023-09-01', end: '2024-08-31', orgNumber: '802400-1234' }))).toThrow(IncomeTaxXbrlPeriodNotSupportedError)
      expect(() => buildInk3Xbrl(underlag({ start: '2023-09-01', end: '2024-08-31', orgNumber: '802400-1234' }))).toThrow(
        'Räkenskapsåret slutar 2024-08-31, och underlaget till Skatteverkets API skapas för räkenskapsår som slutar 2024-09-01 eller senare. Lämna deklarationen i Skatteverkets e-tjänst i stället.',
      )
    })
  })
})
