import { describe, expect, it } from 'vitest'
import {
  representationVatDeduction,
  type RepresentationVatLine,
  type RepresentationVatRule,
} from '@/lib/vat/representation-cap'

/**
 * The cap per person and occasion (ML 13 kap 24-25 §§; Skatteverket's
 * ställningstagande dnr 8-125142-2026 and rättslig vägledning 2026.14): 300 kr
 * base excl. moms, 18 kr at 6 %, 36 kr at 12 %, 75 kr at 25 %; several rates
 * above the base share it by proportion, or take the schablon (46 kr for 12 %
 * and 25 %, 33 kr for 6 % beside 25 %) when the VAT charged reaches it and it
 * is higher; no deduction without participants. Both sides of every threshold.
 */

const food = (net: number, vat: number): RepresentationVatLine => ({ rate: 0.12, net, vat })
const drink = (net: number, vat: number): RepresentationVatLine => ({ rate: 0.25, net, vat })
const tip = (net: number): RepresentationVatLine => ({ rate: 0, net, vat: 0 })

interface Case {
  name: string
  participants: number
  lines: RepresentationVatLine[]
  deductible: number
  nonDeductible: number
  rule: RepresentationVatRule
  perPersonCap: number | null
}

const cases: Case[] = [
  // Nobody documented as taking part: no deduction, however good the receipt.
  { name: 'no participants, food', participants: 0, lines: [food(1000, 120)], deductible: 0, nonDeductible: 120, rule: 'no_participants', perPersonCap: null },
  { name: 'no participants, food and drink', participants: 0, lines: [food(200, 24), drink(100, 25)], deductible: 0, nonDeductible: 49, rule: 'no_participants', perPersonCap: null },

  // Food only at 12 %: at most 36 kr per person (300 kr x 12 %).
  { name: '12 %, under the cap', participants: 2, lines: [food(500, 60)], deductible: 60, nonDeductible: 0, rule: 'actual', perPersonCap: 36 },
  { name: '12 %, exactly the cap (300 kr per person)', participants: 2, lines: [food(600, 72)], deductible: 72, nonDeductible: 0, rule: 'actual', perPersonCap: 36 },
  { name: '12 %, one krona above the base', participants: 2, lines: [food(601, 72.12)], deductible: 72, nonDeductible: 0.12, rule: 'cap_single_rate', perPersonCap: 36 },
  { name: '12 %, lunch for one at 500 kr', participants: 1, lines: [food(500, 60)], deductible: 36, nonDeductible: 24, rule: 'cap_single_rate', perPersonCap: 36 },
  { name: '12 %, ten people', participants: 10, lines: [food(5000, 600)], deductible: 360, nonDeductible: 240, rule: 'cap_single_rate', perPersonCap: 36 },
  { name: '12 % in percent reads the same', participants: 1, lines: [{ rate: 12, net: 500, vat: 60 }], deductible: 36, nonDeductible: 24, rule: 'cap_single_rate', perPersonCap: 36 },
  { name: '12 %, two lines add up in öre', participants: 1, lines: [food(0.83, 0.1), food(1.67, 0.2)], deductible: 0.3, nonDeductible: 0, rule: 'actual', perPersonCap: 36 },

  // Everything at 25 %: at most 75 kr per person (300 kr x 25 %).
  { name: '25 %, exactly the cap', participants: 1, lines: [drink(300, 75)], deductible: 75, nonDeductible: 0, rule: 'actual', perPersonCap: 75 },
  { name: '25 %, above the base', participants: 1, lines: [drink(400, 100)], deductible: 75, nonDeductible: 25, rule: 'cap_single_rate', perPersonCap: 75 },
  { name: '25 %, three people', participants: 3, lines: [drink(1000, 250)], deductible: 225, nonDeductible: 25, rule: 'cap_single_rate', perPersonCap: 75 },

  // Food and alcohol: the VAT charged within 300 kr per person; above it the higher of the proportional share and the schablon.
  { name: 'mixed, exactly 300 kr per person', participants: 4, lines: [food(800, 96), drink(400, 100)], deductible: 196, nonDeductible: 0, rule: 'actual', perPersonCap: null },
  // No cliff at the base: one öre above it the proportional share is still all but nothing of the VAT.
  { name: 'mixed, one öre above the base', participants: 4, lines: [food(800, 96), drink(400.01, 100)], deductible: 196, nonDeductible: 0, rule: 'proportional_mixed', perPersonCap: null },
  // swedish-daily-bookkeeping B1's dinner for four, 4 800 kr incl. moms: the schablon gives 184 kr, the proportional share more.
  { name: 'mixed, the skill’s customer dinner', participants: 4, lines: [food(2500, 300), drink(1600, 400)], deductible: 204.88, nonDeductible: 495.12, rule: 'proportional_mixed', perPersonCap: null },
  { name: 'mixed, VAT charged exactly the schablon', participants: 1, lines: [food(250, 30), drink(64, 16)], deductible: 46, nonDeductible: 0, rule: 'schablon_mixed', perPersonCap: 46 },
  // The schablon needs the VAT charged to reach it: below, the 300 kr base is shared by proportion.
  { name: 'mixed, one öre under the schablon', participants: 1, lines: [food(250, 30), drink(63.96, 15.99)], deductible: 43.95, nonDeductible: 2.04, rule: 'proportional_mixed', perPersonCap: null },
  // 291,43 kr at 12 % and 8,57 kr at 25 %: 34,97 + 2,14.
  { name: 'mixed, mostly food above the base', participants: 1, lines: [food(340, 40.8), drink(10, 2.5)], deductible: 37.11, nonDeductible: 6.19, rule: 'proportional_mixed', perPersonCap: null },
  { name: 'mixed, two people under the schablon', participants: 2, lines: [food(700, 84), drink(20, 5)], deductible: 74.17, nonDeductible: 14.83, rule: 'proportional_mixed', perPersonCap: null },

  // Food at 6 %: at most 18 kr per person; beside 12 % only the proportional share.
  { name: '6 %, food from a shop under the cap', participants: 2, lines: [{ rate: 0.06, net: 400, vat: 24 }], deductible: 24, nonDeductible: 0, rule: 'actual', perPersonCap: 18 },
  { name: '6 % beside 12 % within the base', participants: 2, lines: [food(400, 48), { rate: 0.06, net: 100, vat: 6 }], deductible: 54, nonDeductible: 0, rule: 'actual', perPersonCap: null },

  // An empty line (a receipt's "25 % 0,00" summary row) adds no rate and changes no branch.
  { name: 'an empty 25 % row beside food stays one rate', participants: 1, lines: [food(500, 60), drink(0, 0)], deductible: 36, nonDeductible: 24, rule: 'cap_single_rate', perPersonCap: 36 },
  { name: 'an empty 12 % row beside drinks stays one rate', participants: 1, lines: [food(0, 0), drink(400, 100)], deductible: 75, nonDeductible: 25, rule: 'cap_single_rate', perPersonCap: 75 },
  { name: 'an empty 6 % row is not a 6 % receipt', participants: 1, lines: [food(500, 60), { rate: 0.06, net: 0, vat: 0 }], deductible: 36, nonDeductible: 24, rule: 'cap_single_rate', perPersonCap: 36 },

  // The base shared by proportion rounds the exact half öre up: 37,62 x 300 / 304 = 37,125.
  { name: 'mixed, proportional share on an exact half öre', participants: 1, lines: [food(295.23, 35.43), drink(8.77, 2.19)], deductible: 37.13, nonDeductible: 0.49, rule: 'proportional_mixed', perPersonCap: null },

  // A tie between the schablon and the proportional share is the proportional share (the main rule).
  { name: 'mixed, schablon equal to the proportional share', participants: 1, lines: [food(446.15, 53.54), drink(153.85, 38.46)], deductible: 46, nonDeductible: 46, rule: 'proportional_mixed', perPersonCap: null },
  // The 33 kr schablon also needs the VAT charged to reach it.
  { name: '6 % and 25 %, one öre under the 33 kr schablon', participants: 1, lines: [{ rate: 0.06, net: 300, vat: 18 }, drink(59.96, 14.99)], deductible: 27.49, nonDeductible: 5.5, rule: 'proportional_mixed', perPersonCap: null },

  // A rate written with float noise reads as the rate.
  { name: '12 % with float noise', participants: 1, lines: [{ rate: 0.12000000001, net: 500, vat: 60 }], deductible: 36, nonDeductible: 24, rule: 'cap_single_rate', perPersonCap: 36 },
  { name: '12 % in percent with float noise', participants: 1, lines: [{ rate: 12.000000001, net: 500, vat: 60 }], deductible: 36, nonDeductible: 24, rule: 'cap_single_rate', perPersonCap: 36 },

  // A line without VAT (a tip) is outside the base.
  { name: 'a tip does not push the base over 300 kr', participants: 1, lines: [food(200, 24), drink(100, 25), tip(100)], deductible: 49, nonDeductible: 0, rule: 'actual', perPersonCap: null },
  { name: 'only a line without VAT', participants: 2, lines: [tip(100)], deductible: 0, nonDeductible: 0, rule: 'actual', perPersonCap: null },
  { name: 'no lines', participants: 2, lines: [], deductible: 0, nonDeductible: 0, rule: 'actual', perPersonCap: null },
]

describe('representationVatDeduction', () => {
  it.each(cases)('$name', ({ participants, lines, deductible, nonDeductible, rule, perPersonCap }) => {
    expect(representationVatDeduction({ participants, lines })).toEqual({
      ok: true,
      deductibleVat: deductible,
      nonDeductibleVat: nonDeductible,
      rule,
      perPersonCap,
    })
  })

  it.each(cases)('$name: the two parts add up to the VAT charged', ({ participants, lines }) => {
    const result = representationVatDeduction({ participants, lines })
    if (!result.ok) throw new Error('expected a result')
    const charged = lines.reduce((sum, line) => sum + line.vat, 0)
    expect(result.deductibleVat + result.nonDeductibleVat).toBeCloseTo(charged, 2)
    expect(result.deductibleVat).toBeLessThanOrEqual(charged + 0.001)
  })

  it.each([
    { name: 'a foreign rate', participants: 1, lines: [{ rate: 0.19, net: 100, vat: 19 }] },
    { name: 'a misread rate', participants: 1, lines: [{ rate: 7, net: 100, vat: 7 }] },
    { name: 'a foreign rate beside 6 %', participants: 2, lines: [{ rate: 0.06, net: 400, vat: 24 }, { rate: 0.19, net: 100, vat: 19 }] },
    { name: 'the rate decides before the head count', participants: 0, lines: [{ rate: 19, net: 400, vat: 76 }] },
  ])('$name is not decided here', ({ participants, lines }) => {
    expect(representationVatDeduction({ participants, lines })).toEqual({ ok: false, reason: 'rate_unsupported' })
  })

  it.each([
    { name: 'negative participants', input: { participants: -1, lines: [food(100, 12)] } },
    { name: 'a fraction of a participant', input: { participants: 1.5, lines: [food(100, 12)] } },
    { name: 'participants not a number', input: { participants: Number.NaN, lines: [food(100, 12)] } },
    { name: 'lines not a list', input: { participants: 1, lines: null } },
    { name: 'a negative net', input: { participants: 1, lines: [food(-100, 12)] } },
    { name: 'VAT not a number', input: { participants: 1, lines: [food(100, Number.NaN)] } },
    { name: 'a negative rate', input: { participants: 1, lines: [{ rate: -0.12, net: 100, vat: 12 }] } },
    { name: 'a rate above 100', input: { participants: 1, lines: [{ rate: 250, net: 100, vat: 12 }] } },
    { name: 'VAT on a line without a rate', input: { participants: 1, lines: [{ rate: 0, net: 100, vat: 5 }] } },
    { name: 'VAT on nothing', input: { participants: 1, lines: [food(0, 12)] } },
    { name: 'nothing charged at 25 % on a real amount', input: { participants: 1, lines: [food(500, 60), drink(1, 0)] } },
    // Without VAT these would otherwise read as a tip.
    { name: 'a rate above 100 on a line without VAT', input: { participants: 1, lines: [food(500, 60), { rate: 250, net: 100, vat: 0 }] } },
    { name: 'a rate not a number on a line without VAT', input: { participants: 1, lines: [food(500, 60), { rate: Number.NaN, net: 100, vat: 0 }] } },
    { name: 'a negative rate on a line without VAT', input: { participants: 1, lines: [food(500, 60), { rate: -0.12, net: 100, vat: 0 }] } },
    { name: 'a missing line', input: { participants: 1, lines: [null] } },
    { name: 'no input', input: undefined },
  ])('$name is invalid input', ({ input }) => {
    expect(representationVatDeduction(input as never)).toEqual({ ok: false, reason: 'invalid_input' })
  })
})

/**
 * The independent source check of 2026-12-14 (Skatteverket's page on avdrag för
 * moms vid representation, rättslig vägledning 2026.14, dnr 8-125142-2026):
 * every vector re-computed by hand against the sources.
 */
const six = (net: number, vat: number): RepresentationVatLine => ({ rate: 0.06, net, vat })

const sourceVectors: Array<[number, number, RepresentationVatLine[], number, number, RepresentationVatRule, number | null]> = [
  [1, 0, [food(500, 60)], 0, 60, 'no_participants', null],
  [2, 2, [food(600, 72)], 72, 0, 'actual', 36],
  [3, 2, [food(600.1, 72.01)], 72, 0.01, 'cap_single_rate', 36],
  [4, 3, [food(1000, 120)], 108, 12, 'cap_single_rate', 36],
  [5, 1, [drink(300, 75)], 75, 0, 'actual', 75],
  [6, 1, [drink(300.04, 75.01)], 75, 0.01, 'cap_single_rate', 75],
  [7, 4, [drink(1600, 400)], 300, 100, 'cap_single_rate', 75],
  [8, 3, [food(600, 72), drink(300, 75)], 147, 0, 'actual', null],
  [9, 3, [food(600.03, 72), drink(300, 75)], 147, 0, 'proportional_mixed', null],
  // Skatteverket's own example: three people, 1 500 kr excl. moms.
  [10, 3, [food(900, 108), drink(600, 150)], 154.8, 103.2, 'proportional_mixed', null],
  [11, 1, [food(300, 36), drink(200, 50)], 51.6, 34.4, 'proportional_mixed', null],
  [12, 1, [food(300, 36), drink(40, 10)], 46, 0, 'schablon_mixed', 46],
  [13, 1, [food(300, 36), drink(39.96, 9.99)], 40.58, 5.41, 'proportional_mixed', null],
  [14, 1, [food(307, 36.84), drink(5, 1.25)], 36.63, 1.46, 'proportional_mixed', null],
  [15, 1, [food(340, 40.8), drink(10, 2.5)], 37.11, 6.19, 'proportional_mixed', null],
  [16, 2, [food(400, 48), drink(200, 50), tip(100)], 98, 0, 'actual', null],
  [17, 2, [food(560, 67.2), food(50, 6)], 72, 1.2, 'cap_single_rate', 36],
  [18, 2, [six(400, 24), drink(300, 75)], 84.86, 14.14, 'proportional_mixed', null],
  [19, 5, [six(250, 15)], 15, 0, 'actual', 18],
  // One meal on two bills, passed together: per bill would deduct 123 kr.
  [20, 2, [food(400, 48), drink(300, 75)], 105.43, 17.57, 'proportional_mixed', null],
  [21, 1, [six(400, 24)], 18, 6, 'cap_single_rate', 18],
  [22, 1, [six(200, 12), food(200, 24)], 27, 9, 'proportional_mixed', null],
  [23, 1, [six(300, 18), drink(60, 15)], 33, 0, 'schablon_mixed', 33],
  [24, 1, [six(100, 6), food(200, 24), drink(100, 25)], 41.25, 13.75, 'proportional_mixed', null],
]

describe('representationVatDeduction against the source check', () => {
  it.each(sourceVectors)('v%i: %i people', (_vector, participants, lines, deductible, nonDeductible, rule, perPersonCap) => {
    expect(representationVatDeduction({ participants, lines })).toEqual({
      ok: true,
      deductibleVat: deductible,
      nonDeductibleVat: nonDeductible,
      rule,
      perPersonCap,
    })
  })
})
