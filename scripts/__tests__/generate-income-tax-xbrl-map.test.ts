/**
 * The generator of the inkomstdeklaration XBRL maps holds Skatteverket's
 * workbook against the taxonomy package and stops when they disagree. These
 * tests feed it broken copies of a sheet, so a check that passes is known to
 * be able to fail.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import {
  FORMS,
  checkAgainstPackage,
  loadTaxonomyPackage,
  parseFaltkod,
  readFormSheet,
  stableJson,
  type ElementOut,
  type TaxonomyPackage,
} from '../generate-income-tax-xbrl-map'

const INK2 = FORMS.find((spec) => spec.form === 'INK2')!
const INK3 = FORMS.find((spec) => spec.form === 'INK3')!

describe('parseFaltkod', () => {
  it('reads the four forms the workbook uses', () => {
    expect(parseFaltkod('7104', 'x')).toEqual([{ code: '7104', role: 'value' }])
    expect(parseFaltkod('7411 (+), 7510 (-)', 'x')).toEqual([
      { code: '7411', role: 'plus' },
      { code: '7510', role: 'minus' },
    ])
    expect(parseFaltkod('7450/7650 (+), 7550/7750 (-)', 'x')).toEqual([
      { code: '7450', role: 'plus' },
      { code: '7650', role: 'plus' },
      { code: '7550', role: 'minus' },
      { code: '7750', role: 'minus' },
    ])
    expect(parseFaltkod('8040 (ja), 8041 (nej)', 'x')).toEqual([
      { code: '8040', role: 'true' },
      { code: '8041', role: 'false' },
    ])
    expect(parseFaltkod('8854 (ja)', 'x')).toEqual([{ code: '8854', role: 'true' }])
    expect(parseFaltkod('PersOrgNr', 'x')).toEqual([])
  })

  it('refuses a form it does not know instead of guessing', () => {
    expect(() => parseFaltkod('7411 (+) 7510 (-)', 'sheet row 9')).toThrow(/sheet row 9: Fältkod "7411 \(\+\) 7510 \(-\)"/)
  })
})

describe('stableJson', () => {
  it('writes an array of objects one object per line and everything else as JSON', () => {
    expect(stableJson({ a: [{ b: 1 }, { b: 2 }], c: [1, 2], d: null })).toBe(
      '{\n  "a": [\n    {"b":1},\n    {"b":2}\n  ],\n  "c": [1,2],\n  "d": null\n}',
    )
    expect(JSON.parse(stableJson({ a: [{ b: 1 }], e: {} }))).toEqual({ a: [{ b: 1 }], e: {} })
  })
})

describe('checkAgainstPackage', () => {
  let pkg: TaxonomyPackage
  let sheet: ElementOut[]

  beforeAll(async () => {
    pkg = await loadTaxonomyPackage()
    sheet = readFormSheet(INK2, '2024-09-12')
  })

  /** A copy of the 2024-09-12 sheet with one element changed. */
  function changed(name: string, change: (element: ElementOut) => void): ElementOut[] {
    const copy = structuredClone(sheet)
    const element = copy.find((candidate) => candidate.name === name)
    if (!element) throw new Error(`no ${name}`)
    change(element)
    return copy
  }

  it('passes the sheet as Skatteverket publishes it, with the package entry point and namespaces', async () => {
    await expect(checkAgainstPackage(pkg, INK2, '2024-09-12', sheet)).resolves.toEqual({
      entryPoint: 'http://xbrl.taxonomier.se/se/fr/tax/ink2/rink2/2024-09-12/se-ink2-rink2-2024-09-12.xsd',
      namespaces: {
        'se-cd-base': 'http://www.taxonomier.se/se/fr/cd-base/2021-10-31',
        'se-gen-base': 'http://www.taxonomier.se/se/fr/gen-base/2021-10-31',
        'se-tax-base': 'http://www.taxonomier.se/se/fr/tax-base/2022-09-12',
      },
    })
  })

  it('stops when an element is declared otherwise than the workbook says', async () => {
    const broken = changed('Nettoomsattning', (element) => {
      element.periodType = 'instant'
    })
    await expect(checkAgainstPackage(pkg, INK2, '2024-09-12', broken)).rejects.toThrow(/Nettoomsattning is declared/)
  })

  it('stops on an element the package does not declare', async () => {
    const broken = changed('Nettoomsattning', (element) => {
      element.name = 'Nettoomsattningen'
    })
    await expect(checkAgainstPackage(pkg, INK2, '2024-09-12', broken)).rejects.toThrow(/Nettoomsattningen is not declared/)
  })

  it('stops when the sheet lacks an element of the form', async () => {
    const broken = sheet.filter((element) => element.name !== 'KassaBank')
    await expect(checkAgainstPackage(pkg, INK2, '2024-09-12', broken)).rejects.toThrow(
      /presentation linkbase: only in the workbook: none; only in the taxonomy: se-gen-base_KassaBank/,
    )
  })

  it('stops when a Summeringsterm or Operator differs from the calculation linkbase', async () => {
    const broken = changed('OvrigaExternaKostnader', (element) => {
      element.summations = [{ total: 'AretsResultat', weight: 1 }]
    })
    await expect(checkAgainstPackage(pkg, INK2, '2024-09-12', broken)).rejects.toThrow(/calculation linkbase/)
  })

  it("stops when a Fältkod differs from the taxonomy's own reference (2024-09-12 still carries them)", async () => {
    const broken = changed('Nettoomsattning', (element) => {
      element.faltkod = '7411'
    })
    await expect(checkAgainstPackage(pkg, INK2, '2024-09-12', broken)).rejects.toThrow(/Fältkod against .*reference-faltkod\.xml/)
  })

  describe('INK3, with tuples and enumerations', () => {
    let ink3Sheet: ElementOut[]
    beforeAll(() => {
      ink3Sheet = readFormSheet(INK3, '2026-08-31')
    })

    it('passes the sheet as Skatteverket publishes it, binding the ändamål members\' prefix too', async () => {
      const { namespaces } = await checkAgainstPackage(pkg, INK3, '2026-08-31', ink3Sheet)
      expect(Object.keys(namespaces)).toEqual(['se-cd-base', 'se-gen-base', 'se-ink3-ext', 'se-mem-base', 'se-tax-base'])
    })

    it('stops when a tuple lists a member its content model does not hold', async () => {
      const broken = structuredClone(ink3Sheet)
      broken.find((element) => element.name === 'FastighetensUthyrdaDelTuple')!.members!.push('Medlemsavgifter')
      await expect(checkAgainstPackage(pkg, INK3, '2026-08-31', broken)).rejects.toThrow(/the tuple FastighetensUthyrdaDelTuple does not hold Medlemsavgifter/)
    })

    it('stops when an enumeration offers a value its definition linkbase does not', async () => {
      const broken = structuredClone(ink3Sheet)
      broken
        .find((element) => element.name === 'ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaList')!
        .enumeration!.push({ member: 'se-mem-base:IdrottMember2', label: 'Idrott', code: null })
      await expect(checkAgainstPackage(pkg, INK3, '2026-08-31', broken)).rejects.toThrow(/members of ForeningensEllerTrossamfundetsAndamalEnligtStadgarnaList against its definition linkbase/)
    })
  })

  it('stops on a version the package has no entry point for', async () => {
    await expect(checkAgainstPackage(pkg, INK2, '2027-09-12', sheet)).rejects.toThrow(/no entry point "\[2027-09-12\] Inkomstdeklaration 2"/)
  })
})
