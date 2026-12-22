import { describe, it, expect } from 'vitest'
import {
  generateSRUSubmission,
  getZipFilename,
  Ink2SruBlockedError,
  negativeNumerisktBFields,
} from '../sru-generator'
import { validateInk2BlanketterSru } from '@/tests/sru-validators'
import type { INK2Declaration } from '../types'
import { INK2_FIELD_TABLES, ink2NonNegativeCodes } from '../field-table'
import { upplysningarTicked } from '../arsredovisning-upplysningar'

function makeDeclaration(overrides?: Partial<INK2Declaration>): INK2Declaration {
  const defaultInk2r = {
    '7201': 0, '7202': 0, '7214': 0, '7215': 50000, '7216': 0, '7217': 0,
    '7230': 0, '7231': 0, '7233': 0, '7232': 0, '7234': 0, '7235': 0,
    '7241': 0, '7242': 0, '7243': 0, '7244': 0, '7245': 0, '7246': 0,
    '7251': 25000, '7252': 0, '7261': 0, '7262': 0, '7263': 0,
    '7270': 0, '7271': 0, '7281': 100000,
    '7301': 50000, '7302': 20000,
    '7321': 0, '7322': 0, '7323': 0,
    '7331': 0, '7332': 0, '7333': 0,
    '7350': 0, '7351': 0, '7352': 0, '7353': 0, '7354': 0,
    '7360': 0, '7361': 0, '7362': 0, '7363': 0, '7364': 0,
    '7365': 30000, '7366': 0, '7367': 0, '7369': 70000, '7368': 0, '7370': 0,
    '7410': 500000, '7411': 0, '7510': 0, '7412': 0, '7413': 0,
    '7511': 0, '7512': 0, '7513': 100000, '7514': 80000, '7515': 10000, '7516': 0, '7517': 5000,
    '7414': 0, '7518': 0, '7415': 0, '7519': 0, '7423': 0, '7530': 0, '7416': 0, '7520': 0, '7417': 0,
    '7521': 0, '7522': 3000,
    '7524': 0, '7419': 0, '7420': 0, '7525': 0, '7421': 0, '7526': 0, '7422': 0, '7527': 0,
    '7528': 0,
    '7450': 302000, '7550': 0,
  } as INK2Declaration['ink2r']

  return {
    fiscalYear: {
      id: 'period-1',
      name: 'Räkenskapsår 2025',
      start: '2025-01-01',
      end: '2025-12-31',
      isClosed: true,
    },
    ink2: {
      '7011': '20250101',
      '7012': '20251231',
      '7104': 302000,
      '7114': 0,
      '7132': 0,
      '7133': 0,
    },
    ink2r: defaultInk2r,
    ink2s: {
      '7011': '20250101',
      '7012': '20251231',
      '7650': 302000,
      '7750': 0,
      '7651': 0,
      '7652': 0,
      '7653': 0,
      '7753': 0,
      '7754': 0,
      '7654': 0,
      '7673': 0,
      '7755': 0,
      '7656': 0,
      '7658': 0,
      '7757': 0,
      '7758': 0,
      '7660': 0,
      '7763': 0,
      '7671': 0,
      '7672': 0,
      '7666': 0,
      '7765': 0,
      '7670': 302000,
      '7770': 0,
    },
    breakdown: {} as INK2Declaration['breakdown'],
    totals: {
      totalAssets: 175000,
      totalEquityLiabilities: 175000,
      operatingResult: 305000,
      aretsResultat: 302000,
    },
    resultWithOre: 302000,
    resultNotInEquity: 0,
    arsredovisningUpplysningar: { uppdragstagare: null, revision: null },
    confirmedFigures: [],
    shareSales: { sales: [], figures: [], lossNotDeducted: 0 },
    companyInfo: {
      companyName: 'Test AB',
      entityType: 'aktiebolag',
      orgNumber: '556677-8899',
      addressLine1: 'Testgatan 1',
      postalCode: '11122',
      city: 'Stockholm',
      email: 'test@example.com',
    },
    fieldTableEdition: '2025P4',
    warnings: [],
    sruBlockers: [],
    ...overrides,
  }
}

describe('INK2 SRU Generator', () => {
  describe('generateSRUSubmission', () => {
    it('produces valid INFO.SRU', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      expect(submission.infoSru).toContain('#DATABESKRIVNING_START')
      expect(submission.infoSru).toContain('#PRODUKT SRU')
      expect(submission.infoSru).toContain('#FILNAMN BLANKETTER.SRU')
      expect(submission.infoSru).toContain('#DATABESKRIVNING_SLUT')
      expect(submission.infoSru).toContain('#MEDIELEV_START')
      expect(submission.infoSru).toContain('#ORGNR 165566778899')
      expect(submission.infoSru).toContain('#NAMN Test AB')
      expect(submission.infoSru).toContain('#POSTNR 11122')
      expect(submission.infoSru).toContain('#POSTORT Stockholm')
      expect(submission.infoSru).toContain('#MEDIELEV_SLUT')
    })

    it('formats org number as 12-digit with century prefix 16', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      // In INFO.SRU
      expect(submission.infoSru).toContain('#ORGNR 165566778899')
      // In BLANKETTER.SRU
      expect(submission.blanketterSru).toContain('#IDENTITET 165566778899')
    })

    it('handles org number already in 12-digit format', () => {
      const declaration = makeDeclaration({
        companyInfo: {
          companyName: 'Test AB',
          entityType: 'aktiebolag',
          orgNumber: '165566778899',
          addressLine1: null,
          postalCode: '11122',
          city: 'Stockholm',
          email: null,
        },
      })
      const submission = generateSRUSubmission(declaration)
      expect(submission.infoSru).toContain('#ORGNR 165566778899')
    })

    it('produces three blankett blocks in BLANKETTER.SRU', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      expect(submission.blanketterSru).toContain('#BLANKETT INK2-2025P4')
      expect(submission.blanketterSru).toContain('#BLANKETT INK2R-2025P4')
      expect(submission.blanketterSru).toContain('#BLANKETT INK2S-2025P4')
      expect(submission.blanketterSru).toContain('#FIL_SLUT')
    })

    it('validates the generated BLANKETTER.SRU', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)
      const validation = validateInk2BlanketterSru(submission.blanketterSru)
      expect(validation.isValid).toBe(true)
      expect(validation.errors).toEqual([])
    })

    it('uses correct period suffix for calendar year', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)
      // Dec = P4
      expect(submission.blanketterSru).toContain('INK2-2025P4')
    })

    it('uses P1 suffix for fiscal year ending in Jan-Apr', () => {
      const declaration = makeDeclaration({
        fiscalYear: {
          id: 'p1',
          name: 'FY',
          start: '2024-05-01',
          end: '2025-04-30',
          isClosed: true,
        },
      })
      const submission = generateSRUSubmission(declaration)
      expect(submission.blanketterSru).toContain('INK2-2025P1')
    })

    it('uses P3 suffix for a fiscal year ending in July or August (was P2)', () => {
      const declaration = makeDeclaration({
        fiscalYear: {
          id: 'p3',
          name: 'FY',
          start: '2024-09-01',
          end: '2025-08-31',
          isClosed: true,
        },
      })
      const submission = generateSRUSubmission(declaration)
      expect(submission.blanketterSru).toContain('#BLANKETT INK2-2025P3')
      expect(submission.blanketterSru).toContain('#BLANKETT INK2R-2025P3')
      expect(submission.blanketterSru).toContain('#BLANKETT INK2S-2025P3')
    })

    it('uses P2 suffix for fiscal year ending in May-June', () => {
      const declaration = makeDeclaration({
        fiscalYear: {
          id: 'p2',
          name: 'FY',
          start: '2024-09-01',
          end: '2025-06-30',
          isClosed: true,
        },
      })
      const submission = generateSRUSubmission(declaration)
      expect(submission.blanketterSru).toContain('INK2-2025P2')
    })

    it('excludes zero-value #UPPGIFT lines', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      // 7201 is 0, should not appear
      const ink2rBlock = extractBlock(submission.blanketterSru, 'INK2R')
      expect(ink2rBlock).not.toContain('#UPPGIFT 7201')
      // 7215 is 50000, should appear
      expect(ink2rBlock).toContain('#UPPGIFT 7215 50000')
    })

    it('includes fiscal year fields 7011 and 7012 in each block', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      // Each block should have 7011 and 7012
      const blocks = [
        extractBlock(submission.blanketterSru, 'INK2-'),
        extractBlock(submission.blanketterSru, 'INK2R'),
        extractBlock(submission.blanketterSru, 'INK2S'),
      ]
      for (const block of blocks) {
        expect(block).toContain('#UPPGIFT 7011 20250101')
        expect(block).toContain('#UPPGIFT 7012 20251231')
      }
    })

    it('each blankett block has #IDENTITET and #NAMN', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      const blocks = submission.blanketterSru.split('#BLANKETT ').slice(1)
      expect(blocks).toHaveLength(3)

      for (const block of blocks) {
        expect(block).toContain('#IDENTITET 165566778899')
        expect(block).toContain('#NAMN Test AB')
        expect(block).toContain('#BLANKETTSLUT')
      }
    })

    it('reports cost fields as positive values per Skatteverket convention', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      const ink2rBlock = extractBlock(submission.blanketterSru, 'INK2R')
      expect(ink2rBlock).toContain('#UPPGIFT 7513 100000')
      expect(ink2rBlock).toContain('#UPPGIFT 7522 3000')
    })

    it('handles bokslutsdispositioner fields with correct sign', () => {
      const declaration = makeDeclaration({
        ink2r: {
          ...makeDeclaration().ink2r,
          '7524': 50000,  // Lämnade koncernbidrag (debit-normal cost, positive)
          '7525': 30000,  // Avsättning periodiseringsfond (debit-normal cost, positive)
          '7419': 20000,  // Mottagna koncernbidrag (credit-normal income, positive)
        },
      })
      const submission = generateSRUSubmission(declaration)
      const ink2rBlock = extractBlock(submission.blanketterSru, 'INK2R')

      // All bokslutsdispositioner fields are positive in the SRU output
      expect(ink2rBlock).toContain('#UPPGIFT 7524 50000')
      expect(ink2rBlock).toContain('#UPPGIFT 7525 30000')
      expect(ink2rBlock).toContain('#UPPGIFT 7419 20000')
    })

    it('includes INK2S with överskott/underskott', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      const ink2sBlock = extractBlock(submission.blanketterSru, 'INK2S')
      expect(ink2sBlock).toContain('#UPPGIFT 7650 302000')
      expect(ink2sBlock).toContain('#UPPGIFT 7670 302000')
      // 7750 and 7770 are 0, should not appear
      expect(ink2sBlock).not.toContain('#UPPGIFT 7750')
      expect(ink2sBlock).not.toContain('#UPPGIFT 7770')
    })

    it('includes saved non-deductible and non-taxable adjustments in INK2S', () => {
      const base = makeDeclaration()
      const declaration = makeDeclaration({
        ink2s: {
          ...base.ink2s,
          '7653': 5_244,
          '7753': 0,
          '7754': 1_000,
        },
      })
      const submission = generateSRUSubmission(declaration)
      const ink2sBlock = extractBlock(submission.blanketterSru, 'INK2S')

      expect(ink2sBlock).toContain('#UPPGIFT 7653 5244')
      expect(ink2sBlock).toContain('#UPPGIFT 7754 1000')
    })

    it('files the schablonintäkt on 7654 (INK2S 4.6a) in form order and omits it at zero', () => {
      const base = makeDeclaration()
      expect(extractBlock(generateSRUSubmission(base).blanketterSru, 'INK2S')).not.toContain('#UPPGIFT 7654')

      const submission = generateSRUSubmission(makeDeclaration({
        ink2s: { ...base.ink2s, '7754': 1_000, '7654': 3_920, '7763': 100_000 },
      }))
      const ink2sBlock = extractBlock(submission.blanketterSru, 'INK2S')
      expect(ink2sBlock).toContain('#UPPGIFT 7654 3920')
      // 4.5c before 4.6a before 4.14 a.
      expect(ink2sBlock.indexOf('#UPPGIFT 7754')).toBeLessThan(ink2sBlock.indexOf('#UPPGIFT 7654'))
      expect(ink2sBlock.indexOf('#UPPGIFT 7654')).toBeLessThan(ink2sBlock.indexOf('#UPPGIFT 7763'))
    })

    it('files the prior-year deficit on 7763 (INK2S 4.14 a) and omits it at zero', () => {
      const base = makeDeclaration()
      expect(extractBlock(generateSRUSubmission(base).blanketterSru, 'INK2S')).not.toContain('#UPPGIFT 7763')

      const submission = generateSRUSubmission(makeDeclaration({
        ink2: { ...base.ink2, '7104': 202000 },
        ink2s: { ...base.ink2s, '7763': 100000, '7670': 202000 },
      }))
      const ink2sBlock = extractBlock(submission.blanketterSru, 'INK2S')
      expect(ink2sBlock).toContain('#UPPGIFT 7763 100000')
      expect(ink2sBlock).toContain('#UPPGIFT 7670 202000')
      // Field order follows the form: 4.14 a before 4.15.
      expect(ink2sBlock.indexOf('#UPPGIFT 7763')).toBeLessThan(ink2sBlock.indexOf('#UPPGIFT 7670'))
    })

    it('INK2 block includes överskott', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)

      const ink2Block = extractBlock(submission.blanketterSru, 'INK2-')
      expect(ink2Block).toContain('#UPPGIFT 7104 302000')
      // 7114 (underskott) is 0, should not appear
      expect(ink2Block).not.toContain('#UPPGIFT 7114')
    })

    it('uses CRLF line endings', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)
      expect(submission.infoSru).toContain('\r\n')
      expect(submission.blanketterSru).toContain('\r\n')
    })

    it('sanitizes # from company name', () => {
      const declaration = makeDeclaration({
        companyInfo: {
          companyName: 'Test #1 AB',
          entityType: 'aktiebolag',
          orgNumber: '556677-8899',
          addressLine1: null,
          postalCode: '11122',
          city: 'Stockholm',
          email: null,
        },
      })
      const submission = generateSRUSubmission(declaration)
      expect(submission.infoSru).toContain('#NAMN Test 1 AB')
    })
  })

  describe('negative Numeriskt_B fields', () => {
    // Numeriskt_B is "Heltal: 0 - 999999999999" (Vardeforrad); a negative
    // value is a nivå 2-fel and Skatteverket does not take the blankett.
    it('refuses the file when a Numeriskt_B field is negative, even with no blocker from the engine', () => {
      const declaration = makeDeclaration({ ink2r: { ...makeDeclaration().ink2r, '7525': -40000 } })
      expect(negativeNumerisktBFields(declaration)).toEqual([
        'Fält 7525 på INK2R är -40000 kr, men fältet kan inte vara negativt i SRU-filen. Skatteverket tar då inte emot blanketten, så filen skapas inte.',
      ])
      expect(() => generateSRUSubmission(declaration)).toThrow(Ink2SruBlockedError)
    })

    it('names a negative field on every form', () => {
      const base = makeDeclaration()
      const declaration = makeDeclaration({
        ink2: { ...base.ink2, '7132': -1 },
        ink2s: { ...base.ink2s, '7763': -500 },
      })
      const found = negativeNumerisktBFields(declaration)
      expect(found).toHaveLength(2)
      expect(found[0]).toContain('Fält 7132 på INK2')
      expect(found[1]).toContain('Fält 7763 på INK2S')
    })

    it('lets Numeriskt_A fields be negative', () => {
      // 7522 is Numeriskt_A, "Heltal: (-999999999999) - 999999999999".
      const declaration = makeDeclaration({ ink2r: { ...makeDeclaration().ink2r, '7522': -3000 } })
      expect(ink2NonNegativeCodes(INK2_FIELD_TABLES['2025P4'], 'INK2R').has('7522')).toBe(false)
      expect(negativeNumerisktBFields(declaration)).toEqual([])
    })

    it('ignores öre below zero that truncate to 0 kr', () => {
      const declaration = makeDeclaration({ ink2r: { ...makeDeclaration().ink2r, '7525': -0.4 } })
      expect(negativeNumerisktBFields(declaration)).toEqual([])
    })
  })

  describe('validateInk2BlanketterSru', () => {
    it('validates a correct BLANKETTER.SRU', () => {
      const declaration = makeDeclaration()
      const submission = generateSRUSubmission(declaration)
      const result = validateInk2BlanketterSru(submission.blanketterSru)
      expect(result.isValid).toBe(true)
    })

    it('detects missing INK2R block', () => {
      const result = validateInk2BlanketterSru(
        '#BLANKETT INK2-2025P4\r\n#IDENTITET 165566778899 20250101 100000\r\n#NAMN Test\r\n#BLANKETTSLUT\r\n' +
        '#BLANKETT INK2S-2025P4\r\n#IDENTITET 165566778899 20250101 100002\r\n#NAMN Test\r\n#BLANKETTSLUT\r\n' +
        '#FIL_SLUT\r\n'
      )
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain('Missing INK2R blankett block')
    })

    it('detects missing #FIL_SLUT', () => {
      const result = validateInk2BlanketterSru(
        '#BLANKETT INK2-2025P4\r\n#IDENTITET x\r\n#NAMN T\r\n#BLANKETTSLUT\r\n' +
        '#BLANKETT INK2R-2025P4\r\n#IDENTITET x\r\n#NAMN T\r\n#BLANKETTSLUT\r\n' +
        '#BLANKETT INK2S-2025P4\r\n#IDENTITET x\r\n#NAMN T\r\n#BLANKETTSLUT\r\n'
      )
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain('Missing #FIL_SLUT terminator')
    })
  })

  describe('getZipFilename', () => {
    it('returns correct filename format', () => {
      const declaration = makeDeclaration()
      expect(getZipFilename(declaration)).toBe('INK2_SRU_5566778899_2025.zip')
    })

    it('handles missing org number', () => {
      const declaration = makeDeclaration({
        companyInfo: {
          companyName: 'Test AB',
          entityType: 'aktiebolag',
          orgNumber: null,
          addressLine1: null,
          postalCode: null,
          city: null,
          email: null,
        },
      })
      expect(getZipFilename(declaration)).toBe('INK2_SRU_unknown_2025.zip')
    })
  })
})

/** Extract a specific blankett block from BLANKETTER.SRU content */
function extractBlock(content: string, blockPrefix: string): string {
  const regex = new RegExp(`#BLANKETT ${blockPrefix}[^\\r\\n]*[\\s\\S]*?#BLANKETTSLUT`)
  const match = content.match(regex)
  return match ? match[0] : ''
}

describe('INK2 SRU Generator: 1.16 Underlag för skattereduktion gåva (1581)', () => {
  const gava = (confirmed: number | null) => ({
    code: '1581' as const,
    blankett: 'INK2' as const,
    ruta: '1.16',
    label: 'Underlag för skattereduktion gåva',
    guidance: '',
    proposal: null,
    accounts: [],
    assets: [],
    withoutPlan: [],
    confirmed,
  })
  const year2026 = (confirmed: number | null) => {
    const base = makeDeclaration({ confirmedFigures: [gava(confirmed)] })
    return {
      ...base,
      fiscalYear: { ...base.fiscalYear, start: '2026-01-01', end: '2026-12-31' },
      ink2: { ...base.ink2, '7011': '20260101', '7012': '20261231' },
      ink2s: { ...base.ink2s, '7011': '20260101', '7012': '20261231' },
      ink2r: { ...base.ink2r, '7011': '20260101', '7012': '20261231' },
    } as INK2Declaration
  }

  it('writes the saved amount on the first page, in the 2026P4 edition', () => {
    const sru = generateSRUSubmission(year2026(25_000)).blanketterSru
    expect(extractBlock(sru, 'INK2-')).toContain('#UPPGIFT 1581 25000')
    expect(extractBlock(sru, 'INK2S')).not.toContain('1581')
  })

  it('writes nothing for no amount or 0', () => {
    for (const confirmed of [null, 0]) {
      expect(generateSRUSubmission(year2026(confirmed)).blanketterSru).not.toContain('#UPPGIFT 1581')
    }
  })
})

describe('INK2 SRU Generator: sales of shares (4.7 and 4.8 a/c)', () => {
  it('writes 4.7 a, b, e, f and 4.8 a, c on INK2S in the form\'s order, between 4.6d and 4.9', () => {
    const base = makeDeclaration()
    const sru = generateSRUSubmission(
      makeDeclaration({
        ink2s: {
          ...base.ink2s,
          '7673': 1_000,
          '7755': 30_000,
          '7656': 200_000,
          '7658': 30_000,
          '7757': 30_000,
          '7758': 5_000,
          '7660': 1_000,
          '7666': 2_000,
        },
      }),
    ).blanketterSru
    const ink2s = sru.slice(sru.indexOf('#BLANKETT INK2S-'))
    const codes = [...ink2s.matchAll(/#UPPGIFT (\d+) /g)].map((m) => m[1])
    expect(codes.filter((code) => ['7673', '7755', '7656', '7658', '7757', '7758', '7660', '7666'].includes(code))).toEqual([
      '7673', '7755', '7656', '7658', '7757', '7758', '7660', '7666',
    ])
    expect(ink2s).toContain('#UPPGIFT 7656 200000')
  })

  it('writes none of them at 0', () => {
    const sru = generateSRUSubmission(makeDeclaration()).blanketterSru
    expect(sru).not.toMatch(/#UPPGIFT (7755|7656|7658|7757|7758|7660) /)
  })
})


describe('INK2 SRU Generator: upplysningar om årsredovisningen (8040/8041, 8044/8045)', () => {
  const answers = [null, true, false] as const
  const cases = answers.flatMap((uppdragstagare) => answers.map((revision) => ({ uppdragstagare, revision })))

  it.each(cases)('uppdragstagare $uppdragstagare, revision $revision: the file ticks exactly the boxes upplysningarTicked names', (upplysningar) => {
    const sru = generateSRUSubmission(makeDeclaration({ arsredovisningUpplysningar: upplysningar })).blanketterSru
    const ticked = [...sru.matchAll(/#UPPGIFT (804[0145]) X/g)].map((m) => m[1])
    const expected = [
      ...(upplysningar.uppdragstagare === null ? [] : [upplysningar.uppdragstagare ? '8040' : '8041']),
      ...(upplysningar.revision === null ? [] : [upplysningar.revision ? '8044' : '8045']),
    ]
    expect(ticked).toEqual(expected)
    expect(upplysningarTicked(upplysningar).map((box) => box.code)).toEqual(expected)
  })
})
