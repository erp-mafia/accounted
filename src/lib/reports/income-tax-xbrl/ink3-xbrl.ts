import { toRedovisare12 } from '@/lib/invariants/org-number'
import { resolveInk3FieldTable } from '@/lib/reports/ink3/field-table'
import type { Ink3Underlag } from '@/lib/reports/ink3/types'
import { incomeTaxXbrlTaxonomy, type IncomeTaxXbrlElement, type IncomeTaxXbrlTaxonomy } from './element-map'
import { IncomeTaxXbrlPeriodNotSupportedError, IncomeTaxXbrlRefusedError } from './ink2-xbrl'
import { writeInstance, xmlText, type InstanceFact } from './instance'
import { taxonomyFor } from './taxonomy'

/**
 * INK3 (ideell förening) as the XBRL instance Skatteverket's API
 * Inkomstdeklaration 2-4 takes; for INK3 the API is the only software
 * channel for the whole declaration ("lämna in hela Inkomstdeklaration 1 och
 * 2 samt bilagor till Inkomstdeklaration 3 och 4", Skatteverket, Teknisk
 * information om filöverföring).
 *
 * The facts are the underlag's (lib/reports/ink3): its `filing` (INK3R,
 * INK3S and, for an allmännyttig förening, INK3SUF, by SRU field code) and
 * its first page, which has no SRU codes and is mapped by printed ruta to
 * the workbook's codes (INK3_FIRST_PAGE_CODES). Each code is filed under
 * the element Skatteverket's INK3 workbook gives it in the version its table
 * of användningsperioder names for the räkenskapsår, as for INK2
 * (ink2-xbrl.ts), and:
 *
 *   - each ticked ändamål (INK3SUF 8619, 8820-8833) is a tuple of its own
 *     holding the List element, whose value is the ändamål's domain member,
 *     as Skatteverket's example writes it (se-mem-base:ReligiosVerksamhetMember);
 *   - the let-out share of a fastighet is one tuple of procent (8614, the
 *     form's whole percent written as a fraction: "75,00 % som ”0.7500”",
 *     Tillämpningsanvisning 2.6.2) and kvadratmeter (8615), both
 *     "Obligatorisk i tuple";
 *   - an element two parts of the form share (Medlemsavgifter is 8640 on
 *     INK3SUF and 8650 on INK3R) is one fact, so its parts must agree
 *     ("FÅR INTE innehålla flera element med samma namn och context", 2.2.1).
 *
 * Refused with Swedish reasons (IncomeTaxXbrlRefusedError): an underlag that
 * is not complete (its warnings say why), an INK3R that does not tie to the
 * books (the underlag's blockers), parts of one element that differ
 * (a filed part's 0 included, which the filing leaves out),
 * a figure outside its box's Min/Max, text longer than the workbook takes,
 * 1.3 with 1.4, a fastighet tuple with one of its two members, a Summeringsterm
 * that does not add up, and 1.15 förnybar el in kilowattimmar (2024-09-12),
 * whose unit Skatteverket's examples never show. A räkenskapsår outside the
 * versions Accounted writes is IncomeTaxXbrlPeriodNotSupportedError.
 */

/**
 * The first page's printed rutor (SKV 2003, Inkomstdeklaration 3) and the
 * workbook's field codes for them: each code's Radrubrik is the ruta's
 * printed label ("1.1 Överskott", "1.9 Småhus/ägarlägenhet: tomtmark,
 * byggnad under uppförande", ...). 1.15 depends on the version.
 */
export const INK3_FIRST_PAGE_CODES: Readonly<Record<string, string>> = {
  '1.1': '7106',
  '1.2': '7116',
  '1.3': '7132',
  '1.4': '7133',
  '1.7': '80',
  '1.8': '93',
  '1.9': '84',
  '1.10': '86',
  '1.11': '95',
  '1.12': '96',
  '1.13': '97',
  '1.14': '98',
}

/** 1.15: gåva (1581) from 2026-08-31, förnybar el in kilowattimmar (1582) before. */
const RUTA_1_15: Readonly<Record<string, string>> = { '2024-09-12': '1582', '2026-08-31': '1581' }

/** The INK3 taxonomy version of the räkenskapsår ending `raTom`, or null when Accounted does not write it. */
export function ink3XbrlTaxonomyFor(raTom: string): IncomeTaxXbrlTaxonomy | null {
  const usage = taxonomyFor('INK3', raTom)
  return usage ? incomeTaxXbrlTaxonomy('INK3', usage.taxonomyVersion) : null
}

interface Box {
  /** 'INK3' for the first page, else the bilaga the code is on. */
  part: string
  code: string
  value: number | string
}

/** "0.7500" for 75: the form's whole percent (0-100) as the fraction xbrli:pure takes, without floating point. */
function fraction(percent: number): string {
  return percent === 100 ? '1.0000' : `0.${String(percent).padStart(2, '0')}00`
}

export function buildInk3Xbrl(underlag: Ink3Underlag): string {
  const { start, end } = underlag.fiscalYear
  const taxonomy = ink3XbrlTaxonomyFor(end)
  if (!taxonomy) throw new IncomeTaxXbrlPeriodNotSupportedError(end, taxonomyFor('INK3', end)?.taxonomyVersion ?? null, 'INK3')
  if (underlag.blockers.length > 0) throw new IncomeTaxXbrlRefusedError(underlag.blockers)
  const identity12 = toRedovisare12(underlag.companyInfo.orgNumber ?? '', 'ideell_forening')
  if (!/^16\d{10}$/.test(identity12)) throw new Error('INK3 is filed for a legal person, and the identity is not one')
  const orgNumber = identity12.slice(2)
  const table = resolveInk3FieldTable(end)

  const boxes: Box[] = []
  for (const field of underlag.firstPage) {
    if (field.value === null || field.value === 0) continue
    const code = field.ruta === '1.15' ? RUTA_1_15[taxonomy.version] : INK3_FIRST_PAGE_CODES[field.ruta]
    if (!code) throw new Error(`INK3 ruta ${field.ruta} has no field code`)
    boxes.push({ part: 'INK3', code, value: field.value })
  }
  for (const [code, value] of Object.entries(underlag.filing)) {
    const definition = table.byCode.get(code)
    if (!definition) throw new Error(`INK3 ${code} is not a field of the ${table.beskattningsperiod} edition`)
    boxes.push({ part: definition.blankett, code, value })
  }

  const refusals: string[] = []
  const amounts = new Map<string, Map<string, { value: number; codes: string[] }>>() // element → part → sum
  const booleans = new Map<string, { value: boolean; code: string }>()
  const texts = new Map<string, string>()
  const andamal: Array<{ element: IncomeTaxXbrlElement; member: string }> = []
  for (const box of boxes) {
    const mapped = taxonomy.byCode.get(box.code)
    if (!mapped) throw new Error(`INK3 ${box.code} has no element in the INK3 taxonomy ${taxonomy.version}`)
    const { element, role } = mapped
    if (role === 'member') {
      if (box.value !== 'X') throw new Error(`INK3 ${box.code} is a box, not ${box.value}`)
      andamal.push({ element, member: mapped.member! })
      continue
    }
    if (role === 'true' || role === 'false') {
      if (box.value !== 'X') throw new Error(`INK3 ${box.code} is a box, not ${box.value}`)
      const earlier = booleans.get(element.name)
      if (earlier && earlier.value !== (role === 'true')) {
        refusals.push(`Både ${earlier.code} och ${box.code} är ikryssade för "${element.label}". Bara ett av svaren kan lämnas.`)
      }
      booleans.set(element.name, { value: role === 'true', code: box.code })
      continue
    }
    if (element.datatype === 'xbrli:stringItemType') {
      const text = xmlText(String(box.value)).trim()
      if (element.maxLength !== undefined && [...text].length > element.maxLength) {
        refusals.push(`Fält ${box.code} "${element.label}" har ${[...text].length} tecken, men Skatteverkets taxonomi tar högst ${element.maxLength}.`)
      }
      texts.set(element.name, text)
      continue
    }
    if (typeof box.value !== 'number' || !Number.isInteger(box.value)) throw new Error(`INK3 ${box.code} is ${box.value}, not a whole number`)
    if (element.datatype === 'num:energyItemType') {
      refusals.push(
        'Punkt 1.15 Förnybar el anges i kilowattimmar, och Skatteverkets exempel visar inte hur det skrivs i underlaget till API:t. Lämna deklarationen i Skatteverkets e-tjänst, eller ta bort beloppet i punkt 1.15 och fyll i det på Mina sidor före underskriften.',
      )
      continue
    }
    const min = mapped.min !== undefined ? mapped.min : element.min
    const max = mapped.max !== undefined ? mapped.max : element.max
    if (element.datatype !== 'xbrli:pureItemType' && min !== null && box.value < min) {
      refusals.push(`Fält ${box.code} "${element.label}" blir ${box.value} kr, men Skatteverkets taxonomi tar inte emot under ${min} kr i fältet.`)
    }
    if (element.datatype !== 'xbrli:pureItemType' && max !== null && box.value > max) {
      refusals.push(`Fält ${box.code} "${element.label}" blir ${box.value} kr, men Skatteverkets taxonomi tar inte emot över ${max} kr i fältet.`)
    }
    if (element.datatype === 'xbrli:pureItemType' && (box.value < 0 || box.value > 100)) {
      refusals.push(`Fält ${box.code} "${element.label}" är ${box.value} procent, men andelen kan bara vara 0 till 100 procent.`)
    }
    const perPart = amounts.get(element.name) ?? new Map<string, { value: number; codes: string[] }>()
    const sum = perPart.get(box.part) ?? { value: 0, codes: [] }
    perPart.set(box.part, { value: sum.value + (role === 'minus' ? -box.value : box.value), codes: [...sum.codes, box.code] })
    amounts.set(element.name, perPart)
  }

  // A filed part's 0 is an answer too, though the filing leaves it out: an
  // element two parts share is one fact, so a part that files 0 must agree
  // with one that files an amount. A part that is not filed has no say.
  for (const field of underlag.fields) {
    if (field.value !== 0 || !underlag.blanketter.includes(field.blankett)) continue
    const mapped = taxonomy.byCode.get(field.code)
    const perPart = mapped ? amounts.get(mapped.element.name) : undefined
    const part = perPart?.get(field.blankett)
    if (!perPart || (part && part.value !== 0)) continue
    perPart.set(field.blankett, { value: 0, codes: [...(part?.codes ?? []), field.code] })
  }

  // The facts in the workbook's order. A shared element's parts must agree.
  const facts: InstanceFact[] = []
  const valueOf = new Map<string, number>()
  const conflicted = new Set<string>()
  const memberFact = (name: string): InstanceFact | null => {
    const element = taxonomy.byName.get(name)!
    const parts = amounts.get(name)
    if (!parts) return null
    const values = [...new Set([...parts.values()].map((part) => part.value))]
    if (values.length > 1) {
      conflicted.add(name)
      refusals.push(
        `"${element.label}" är ${[...parts].map(([part, { value, codes }]) => `${value} kr på ${part} (fält ${codes.join(', ')})`).join(' men ')}. Skatteverkets taxonomi har ett enda värde för båda, så de måste vara lika.`,
      )
      return null
    }
    const value = values[0]
    if (value === 0) return null
    valueOf.set(name, value)
    return { element, value: element.datatype === 'xbrli:pureItemType' ? fraction(value) : String(value) }
  }
  for (const element of taxonomy.elements) {
    if (element.tuple) continue // written inside its tuple
    if (element.mandatory) {
      const code = element.codes[0]?.code
      const value = element.faltkod === 'PersOrgNr' ? orgNumber : code === '7011' ? start : code === '7012' ? end : null
      if (value === null) throw new Error(`No value for the mandatory element ${element.name}`)
      facts.push({ element, value })
      continue
    }
    if (element.members) {
      const enumeration = element.members.map((name) => taxonomy.byName.get(name)!).find((member) => member.enumeration)
      if (enumeration) {
        // One tuple per ticked ändamål, holding its List value.
        for (const chosen of andamal.filter((pick) => pick.element.name === enumeration.name)) {
          facts.push({ element, value: '', members: [{ element: enumeration, value: chosen.member }] })
        }
        continue
      }
      const members = element.members.map((name) => ({ name, fact: memberFact(name) }))
      const present = members.filter((member) => member.fact !== null)
      if (present.length === 0) continue
      const missing = members.filter(
        (member) => member.fact === null && taxonomy.byName.get(member.name)?.requiredInTuple && !amounts.has(member.name),
      )
      if (missing.length > 0) {
        refusals.push(
          `"${element.label}" behöver både ${element.members.map((name) => `"${taxonomy.byName.get(name)!.label}"`).join(' och ')}: ${missing.map((member) => `"${taxonomy.byName.get(member.name)!.label}"`).join(' och ')} saknas.`,
        )
        continue
      }
      facts.push({ element, value: '', members: present.map((member) => member.fact!) })
      continue
    }
    const box = booleans.get(element.name)
    if (box) {
      facts.push({ element, value: box.value ? 'true' : 'false' })
      continue
    }
    const text = texts.get(element.name)
    if (text) {
      facts.push({ element, value: text })
      continue
    }
    const fact = memberFact(element.name)
    if (fact) facts.push(fact)
  }

  for (const element of taxonomy.elements) {
    const other = element.excludedWhenNonZero
    if (other && valueOf.has(element.name) && valueOf.has(other) && element.name < other) {
      refusals.push(`"${element.label}" och "${taxonomy.byName.get(other)?.label}" kan inte lämnas båda: ${element.rule}`)
    }
  }

  // The form's Summeringsterm: a total the underlag gives must be what its terms add up to.
  const totals = new Map<string, number>()
  // A total with a term whose parts differ has no sum to hold it to; that term's refusal says why.
  const unsummable = new Set<string>()
  for (const element of taxonomy.elements) {
    for (const { total, weight } of element.summations) {
      totals.set(total, (totals.get(total) ?? 0) + weight * (valueOf.get(element.name) ?? 0))
      if (conflicted.has(element.name)) unsummable.add(total)
    }
  }
  // As an XBRL calculation, a total is held to its terms when it is there:
  // an element two parts share also counts toward a total of the other part
  // (INK3K's), which the underlag does not file.
  for (const [total, sum] of totals) {
    if (valueOf.has(total) && !unsummable.has(total) && valueOf.get(total) !== sum) {
      refusals.push(`"${taxonomy.byName.get(total)?.label}" är ${valueOf.get(total) ?? 0} kr, men delarna blir ${sum} kr. Rätta underlaget så att summan stämmer.`)
    }
  }
  if (refusals.length > 0) throw new IncomeTaxXbrlRefusedError([...new Set(refusals)])

  return writeInstance(taxonomy, orgNumber, start, end, facts)
}
