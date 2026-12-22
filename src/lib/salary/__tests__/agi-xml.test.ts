import { describe, it, expect, vi } from 'vitest'
import {
  generateAGIXml,
  buildIndividuppgifterSnapshot,
  filedIndividuppgifter,
  individuppgiftIdentities,
  planIndividuppgifter,
  AGIIncompleteDataError,
  findMissingCompanyData,
} from '../agi/xml-generator'
import type { AGICompanyData, AGIEmployeeData, AGITotals } from '../agi/xml-generator'
import { maskPersonnummerInText } from '../personnummer-format'

// Mock personnummer decryption
vi.mock('../personnummer', () => ({
  decryptPersonnummer: (encrypted: string) => {
    if (encrypted === 'emp1_encrypted') return '199001011234'
    if (encrypted === 'emp2_encrypted') return '198506159876'
    if (encrypted === 'emp3_encrypted') return '197703031234'
    return '000000000000'
  },
}))

const company: AGICompanyData = {
  orgNumber: '556123-4567',
  entityType: 'aktiebolag',
  companyName: 'Test AB',
  periodYear: 2026,
  periodMonth: 4,
  contactName: 'Anna Admin',
  contactPhone: '0701234567',
  contactEmail: 'anna@test.se',
}

const employees: AGIEmployeeData[] = [
  {
    personnummer: 'emp1_encrypted',
    specificationNumber: 1,
    grossSalary: 40000,
    taxWithheld: 12000,
    avgifterBasis: 40000,
  },
  {
    personnummer: 'emp2_encrypted',
    specificationNumber: 2,
    grossSalary: 35000,
    taxWithheld: 10500,
    avgifterBasis: 35000,
    benefitCar: 5000,
  },
]

const totals: AGITotals = {
  totalTax: 22500,
  totalAvgifterBasis: 80000,
  totalAvgifterAmount: 24075.5,
  avgifterByCategory: {
    standard: { basis: 75000, amount: 23565 },
    reduced65plus: { basis: 5000, amount: 510.5 },
  },
}

describe('generateAGIXml: root structure', () => {
  it('starts with XML declaration', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>')
  })

  it('uses the Skatteverket AGI namespace (schema 1.1)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('xmlns="http://xmls.skatteverket.se/se/skatteverket/da/instans/schema/1.1"')
    // Declares the komponent namespace for shared building blocks (Avsandare etc.)
    expect(xml).toContain('xmlns:gem="http://xmls.skatteverket.se/se/skatteverket/da/komponent/schema/1.1"')
    // Reject the old bogus namespace
    expect(xml).not.toContain('infoForBeskworksgiv')
    expect(xml).not.toContain('/ai/instans/')
  })

  it('sets omrade="Arbetsgivardeklaration" on the root element', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<Skatteverket omrade="Arbetsgivardeklaration"')
  })

  it('closes the Skatteverket element', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('</Skatteverket>')
  })
})

describe('generateAGIXml: Avsandare', () => {
  it('includes program name "gnubok"', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:Programnamn>gnubok</gem:Programnamn>')
  })

  it('emits Organisationsnummer in IDENTITET format (16 + 10-digit AB orgnr)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:Organisationsnummer>165561234567</gem:Organisationsnummer>')
    expect(xml).not.toContain('556123-4567')
  })

  it('includes technical contact (name, phone, email)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:Namn>Anna Admin</gem:Namn>')
    expect(xml).toContain('<gem:Telefon>0701234567</gem:Telefon>')
    expect(xml).toContain('<gem:Epostadress>anna@test.se</gem:Epostadress>')
  })

  it('emits Avsandare in the komponent namespace (gem: prefix)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:Avsandare>')
    expect(xml).toContain('</gem:Avsandare>')
  })
})

describe('generateAGIXml: Blankettgemensamt', () => {
  it('includes AgRegistreradId for the employer in IDENTITET format', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:AgRegistreradId>165561234567</gem:AgRegistreradId>')
  })

  it('emits Blankettgemensamt in the komponent namespace', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:Blankettgemensamt>')
    expect(xml).toContain('</gem:Blankettgemensamt>')
  })
})

describe('generateAGIXml: Huvuduppgift (HU)', () => {
  it('includes AgRegistreradId with FK201 inside HU (IDENTITET format)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:AgRegistreradId faltkod="201">165561234567</gem:AgRegistreradId>')
  })

  it('includes RedovisningsPeriod with FK006 inside HU', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:RedovisningsPeriod faltkod="006">202604</gem:RedovisningsPeriod>')
  })

  it('emits total tax as SummaSkatteavdr FK497 (not AvdragenSkatt FK001)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:SummaSkatteavdr faltkod="497">22500</gem:SummaSkatteavdr>')
    // Legacy incorrect HU element must not appear
    expect(xml).not.toMatch(/<gem:HU>[\s\S]*<AvdragenSkatt[\s\S]*<\/gem:HU>/)
  })

  it('emits total employer contributions as SummaArbAvgSlf FK487 with öre truncated', () => {
    const xml = generateAGIXml(company, employees, totals)
    // 24 075,50 declares as 24 075: öretal bortfaller (SFF 2011:1261
    // 22 kap. 1 §), truncation, never rounding. Math.round would declare
    // 1 kr more than Skatteverket draws from the skattekonto.
    expect(xml).toContain('<gem:SummaArbAvgSlf faltkod="487">24075</gem:SummaArbAvgSlf>')
  })

  it('truncates öre on every HU amount, even at ,99', () => {
    const oreTotals: AGITotals = {
      ...totals,
      totalTax: 12268,
      totalAvgifterAmount: 16073.84,
    }
    const xml = generateAGIXml(company, employees, oreTotals)
    expect(xml).toContain('<gem:SummaSkatteavdr faltkod="497">12268</gem:SummaSkatteavdr>')
    expect(xml).toContain('<gem:SummaArbAvgSlf faltkod="487">16073</gem:SummaArbAvgSlf>')
  })

  it('does not let IEEE drift under an exact krona lose it in truncation', () => {
    // 51 158 × 0,3142 = 16 073.843600000001 in floats; a raw Math.trunc of
    // a value like 16 074 stored as 16 073.999999999 would drop a whole
    // krona. truncateToWholeKronor rounds to öre first.
    const driftTotals: AGITotals = {
      ...totals,
      totalAvgifterAmount: 16073.999999999998,
    }
    const xml = generateAGIXml(company, employees, driftTotals)
    expect(xml).toContain('<gem:SummaArbAvgSlf faltkod="487">16074</gem:SummaArbAvgSlf>')
  })

  it('does NOT emit FK060/061/062: those field codes do not exist in HU', () => {
    const xml = generateAGIXml(company, employees, totals)
    // Look for those faltkoder inside the HU section
    const huMatch = xml.match(/<gem:HU>[\s\S]*?<\/gem:HU>/)
    expect(huMatch).not.toBeNull()
    const hu = huMatch![0]
    expect(hu).not.toContain('faltkod="060"')
    expect(hu).not.toContain('faltkod="061"')
    expect(hu).not.toContain('faltkod="062"')
  })

  it('emits regionalt stöd as FK471 underlag and FK476 avdrag in HU (PH 208)', () => {
    const xml = generateAGIXml(company, employees, {
      ...totals,
      // FK487 is the avgift after the avdrag (IK587, kontroll B_006).
      totalAvgifterAmount: 24075 - 7100,
      regionalSupport: { underlag: 75000, deduction: 7100 },
    })
    const hu = xml.match(/<gem:HU>[\s\S]*?<\/gem:HU>/)![0]
    expect(hu).toContain('<gem:UlagRegionaltStod faltkod="471">75000</gem:UlagRegionaltStod>')
    expect(hu).toContain('<gem:AvdragRegionaltStod faltkod="476">7100</gem:AvdragRegionaltStod>')
    expect(hu).toContain('<gem:SummaArbAvgSlf faltkod="487">16975</gem:SummaArbAvgSlf>')
  })

  it('emits neither FK471 nor FK476 without regionalt stöd (kontroll S_106/S_108)', () => {
    for (const regionalSupport of [undefined, null, { underlag: 9, deduction: 0 }]) {
      const xml = generateAGIXml(company, employees, { ...totals, regionalSupport })
      expect(xml).not.toContain('faltkod="471"')
      expect(xml).not.toContain('faltkod="476"')
    }
  })

  it('never emits FK499 TotalSjuklonekostnad: retired with högkostnadsskyddet, invalid after 202406', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).not.toContain('faltkod="499"')
    expect(xml).not.toContain('TotalSjuklonekostnad')
  })
})

describe('generateAGIXml: Individuppgift (IU)', () => {
  it('uses BetalningsmottagarId FK215 (not Personnummer) for the payment recipient', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:BetalningsmottagarId faltkod="215">199001011234</gem:BetalningsmottagarId>')
    expect(xml).toContain('<gem:BetalningsmottagarId faltkod="215">198506159876</gem:BetalningsmottagarId>')
    expect(xml).not.toContain('<Personnummer faltkod="215">')
  })

  it('wraps BetalningsmottagarId in BetalningsmottagareIUGROUP → BetalningsmottagareIDChoice', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:BetalningsmottagareIUGROUP>')
    expect(xml).toContain('<gem:BetalningsmottagareIDChoice>')
    expect(xml).toContain('</gem:BetalningsmottagareIDChoice>')
    expect(xml).toContain('</gem:BetalningsmottagareIUGROUP>')
    // Ensure correct nesting order (IUGROUP contains IDChoice which contains the id)
    expect(xml).toMatch(/<gem:BetalningsmottagareIUGROUP>\s*<gem:BetalningsmottagareIDChoice>\s*<gem:BetalningsmottagarId/)
  })

  it('wraps AgRegistreradId in ArbetsgivareIUGROUP inside IU', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:ArbetsgivareIUGROUP>')
    expect(xml).toContain('</gem:ArbetsgivareIUGROUP>')
  })

  it('preserves Specifikationsnummer FK570 per employee', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:Specifikationsnummer faltkod="570">1</gem:Specifikationsnummer>')
    expect(xml).toContain('<gem:Specifikationsnummer faltkod="570">2</gem:Specifikationsnummer>')
  })

  it('uses KontantErsattningUlagAG FK011 (not KontantBruttoloen) for gross salary', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:KontantErsattningUlagAG faltkod="011">40000</gem:KontantErsattningUlagAG>')
    expect(xml).toContain('<gem:KontantErsattningUlagAG faltkod="011">35000</gem:KontantErsattningUlagAG>')
    expect(xml).not.toContain('KontantBruttoloen')
  })

  it('uses AvdrPrelSkatt FK001 (not AvdragenSkatt) for withheld tax in IU', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:AvdrPrelSkatt faltkod="001">12000</gem:AvdrPrelSkatt>')
    expect(xml).toContain('<gem:AvdrPrelSkatt faltkod="001">10500</gem:AvdrPrelSkatt>')
  })

  it('includes AgRegistreradId and RedovisningsPeriod in every IU', () => {
    const xml = generateAGIXml(company, employees, totals)
    // 1 HU + 2 IU = 3 occurrences each
    const agRegMatches = xml.match(/AgRegistreradId faltkod="201"/g)
    const periodMatches = xml.match(/RedovisningsPeriod faltkod="006"/g)
    expect(agRegMatches?.length).toBe(3)
    expect(periodMatches?.length).toBe(3)
  })

  it('maps benefit_car to SkatteplBilformanUlagAG FK013 (not FormanBil FK012)', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).toContain('<gem:SkatteplBilformanUlagAG faltkod="013">5000</gem:SkatteplBilformanUlagAG>')
    expect(xml).not.toContain('FormanBil')
  })

  it('omits empty/zero fields', () => {
    // Both fixtures withhold tax. FK001 is the one field declared even at 0
    // (kontroll S_183): see the skattefält block below.
    const xml = generateAGIXml(company, employees, totals)
    const lines = xml.split('\n')
    for (const line of lines) {
      if (line.includes('faltkod')) {
        expect(line).not.toMatch(/>0<\//)
      }
    }
  })

  it('escapes XML special characters in contact info', () => {
    // < and > never reach the writer: the schema refuses them in Namn
    // (TEXT50), so findMissingCompanyData stops the file first.
    const specialCompany = { ...company, contactName: 'A&B "Admin" O\'Neil' }
    const xml = generateAGIXml(specialCompany, employees, totals)
    expect(xml).not.toContain('A&B "Admin" O\'Neil')
    expect(xml).toContain('A&amp;B &quot;Admin&quot; O&apos;Neil')
  })
})

describe('generateAGIXml: ej underlag för socialavgifter IU (FK131)', () => {
  // The underlag picks the cash field: the same payment must never appear as
  // both FK011 (underlag AG) and FK131 (ej underlag SA).
  const ejUlagSAEmployee: AGIEmployeeData = {
    personnummer: 'emp2_encrypted',
    specificationNumber: 3,
    grossSalary: 15000,
    taxWithheld: 0,
    avgifterBasis: 0,
    underlag: 'ej_socialavgifter',
  }

  it('emits KontantErsattningEjUlagSA FK131 with the payment amount', () => {
    const xml = generateAGIXml(company, [ejUlagSAEmployee], totals)
    expect(xml).toContain(
      '<gem:KontantErsattningEjUlagSA faltkod="131">15000</gem:KontantErsattningEjUlagSA>'
    )
  })

  it('does not emit FK011 for the payment, and declares FK001 as 0', () => {
    const xml = generateAGIXml(company, [ejUlagSAEmployee], totals)
    expect(xml).not.toContain('faltkod="011"')
    // Teknisk beskrivning 5.4: no tax withheld on FK131 means 0 in FK001.
    expect(xml).toContain('<gem:AvdrPrelSkatt faltkod="001">0</gem:AvdrPrelSkatt>')
  })

  it('declares every benefit in its ej-UlagSA field, never the UlagAG one (crm#1372)', () => {
    // Fältlista 1.1.18.1: FK132 övriga förmåner (housing amount included),
    // FK133 bil, FK134 drivmedel, FK137/FK138 housing flags.
    const withBenefits: AGIEmployeeData = {
      ...ejUlagSAEmployee,
      grossSalary: 600,
      benefitOther: 450,
      benefitCar: 900,
      benefitFuel: 120,
      housingBenefit: 'smahus',
    }
    const xml = generateAGIXml(company, [withBenefits], totals)
    expect(xml).toContain('<gem:KontantErsattningEjUlagSA faltkod="131">600</gem:KontantErsattningEjUlagSA>')
    expect(xml).toContain('<gem:SkatteplOvrigaFormanerEjUlagSA faltkod="132">450</gem:SkatteplOvrigaFormanerEjUlagSA>')
    expect(xml).toContain('<gem:SkatteplBilformanEjUlagSA faltkod="133">900</gem:SkatteplBilformanEjUlagSA>')
    expect(xml).toContain('<gem:DrivmVidBilformanEjUlagSA faltkod="134">120</gem:DrivmVidBilformanEjUlagSA>')
    expect(xml).toContain('<gem:BostadsformanSmahusEjUlagSA faltkod="137">1</gem:BostadsformanSmahusEjUlagSA>')
    for (const fk of ['011', '012', '013', '018', '041', '043']) {
      expect(xml).not.toContain(`faltkod="${fk}"`)
    }
  })

  it('keeps the default underlag on FK011/FK012/FK013/FK018/FK043', () => {
    const regular: AGIEmployeeData = {
      ...ejUlagSAEmployee,
      underlag: undefined,
      grossSalary: 600,
      benefitOther: 450,
      benefitCar: 900,
      benefitFuel: 120,
      housingBenefit: 'ej_smahus',
    }
    const xml = generateAGIXml(company, [regular], totals)
    expect(xml).toContain('<gem:KontantErsattningUlagAG faltkod="011">600</gem:KontantErsattningUlagAG>')
    expect(xml).toContain('<gem:SkatteplOvrigaFormanerUlagAG faltkod="012">450</gem:SkatteplOvrigaFormanerUlagAG>')
    expect(xml).toContain('<gem:SkatteplBilformanUlagAG faltkod="013">900</gem:SkatteplBilformanUlagAG>')
    expect(xml).toContain('<gem:DrivmVidBilformanUlagAG faltkod="018">120</gem:DrivmVidBilformanUlagAG>')
    expect(xml).toContain('<gem:BostadsformanEjSmahusUlagAG faltkod="043">1</gem:BostadsformanEjSmahusUlagAG>')
    for (const fk of ['131', '132', '133', '134', '137', '138']) {
      expect(xml).not.toContain(`faltkod="${fk}"`)
    }
  })
})

describe('generateAGIXml: F-skatt payee IU (FK125, #82)', () => {
  // Bilaga Fältlista 1.1.18.1 FK125: "Det kan till exempel vara inkomst av
  // tjänst för mottagare med F-skatt". Underlag for the recipient's
  // egenavgifter (SAL 3 kap. 8 §), not FK131 (no underlag for SA at all).
  const fSkattEmployee: AGIEmployeeData = {
    personnummer: 'emp2_encrypted',
    specificationNumber: 3,
    grossSalary: 15000,
    taxWithheld: 0,
    avgifterBasis: 0,
    underlag: 'egenavgifter',
    benefitOther: 1200,
    benefitCar: 900,
    benefitFuel: 120,
    housingBenefit: 'smahus',
  }

  it('declares cash in FK125 and every benefit in its UlagEA field', () => {
    const xml = generateAGIXml(company, [fSkattEmployee], totals)
    expect(xml).toContain('<gem:KontantErsattningUlagEA faltkod="125">15000</gem:KontantErsattningUlagEA>')
    expect(xml).toContain('<gem:SkatteplOvrigaFormanerUlagEA faltkod="126">1200</gem:SkatteplOvrigaFormanerUlagEA>')
    expect(xml).toContain('<gem:SkatteplBilformanUlagEA faltkod="127">900</gem:SkatteplBilformanUlagEA>')
    expect(xml).toContain('<gem:DrivmVidBilformanUlagEA faltkod="128">120</gem:DrivmVidBilformanUlagEA>')
    // S_157: FK123/FK124 need FK126, which carries the housing amount.
    expect(xml).toContain('<gem:BostadsformanSmahusUlagEA faltkod="123">1</gem:BostadsformanSmahusUlagEA>')
    expect(xml).toContain('<gem:AvdrPrelSkatt faltkod="001">0</gem:AvdrPrelSkatt>')
    for (const fk of ['011', '012', '013', '018', '041', '131', '132', '133', '134', '137']) {
      expect(xml).not.toContain(`faltkod="${fk}"`)
    }
  })

  it('uses FK124 for a housing benefit outside a småhus', () => {
    const xml = generateAGIXml(company, [{ ...fSkattEmployee, housingBenefit: 'ej_smahus' }], totals)
    expect(xml).toContain('<gem:BostadsformanEjSmahusUlagEA faltkod="124">1</gem:BostadsformanEjSmahusUlagEA>')
    expect(xml).not.toContain('faltkod="123"')
  })
})

describe('generateAGIXml: FK048 only next to a benefit S_017 accepts (#82)', () => {
  // Kontroll S_017 (Bilaga Kontroller 1.1.18.1): "Om FK048 finns måste FK012
  // eller FK013 eller FK132 eller FK133 eller FK126 eller FK127 finnas".
  const S_017_FIELDS = ['012', '013', '132', '133', '126', '127']
  const base: AGIEmployeeData = {
    personnummer: 'emp1_encrypted',
    specificationNumber: 1,
    grossSalary: 30000,
    taxWithheld: 9000,
    avgifterBasis: 30000,
    benefitsAdjusted: true,
  }
  const FK048 = '<gem:FormanHarJusterats faltkod="048">1</gem:FormanHarJusterats>'

  function passesS017(xml: string): boolean {
    return !xml.includes('faltkod="048"') || S_017_FIELDS.some((fk) => xml.includes(`faltkod="${fk}"`))
  }

  const cases: Array<[string, AGIEmployeeData, string]> = [
    ['an employee with kost (FK012)', { ...base, benefitOther: 1200 }, '012'],
    ['an employee with bilförmån (FK013)', { ...base, benefitCar: 4000 }, '013'],
    ['an F-skatt payee with kost (FK126)', { ...base, underlag: 'egenavgifter', benefitOther: 1200 }, '126'],
    ['an F-skatt payee with bilförmån (FK127)', { ...base, underlag: 'egenavgifter', benefitCar: 4000 }, '127'],
    ['pay with no avgiftsunderlag and kost (FK132)', { ...base, underlag: 'ej_socialavgifter', benefitOther: 450 }, '132'],
    ['pay with no avgiftsunderlag and bilförmån (FK133)', { ...base, underlag: 'ej_socialavgifter', benefitCar: 4000 }, '133'],
  ]
  for (const [label, emp, field] of cases) {
    it(`emits FK048 for ${label}`, () => {
      const xml = generateAGIXml(company, [emp], totals)
      expect(xml).toContain(FK048)
      expect(xml).toContain(`faltkod="${field}"`)
      expect(passesS017(xml)).toBe(true)
    })
  }

  const without: Array<[string, AGIEmployeeData]> = [
    ['cash only', base],
    ['only drivmedel (FK018 is not in S_017)', { ...base, benefitFuel: 600 }],
    ['an F-skatt payee with cash only', { ...base, underlag: 'egenavgifter' }],
    ['pay with no avgiftsunderlag and no benefit', { ...base, underlag: 'ej_socialavgifter' }],
  ]
  for (const [label, emp] of without) {
    it(`drops FK048 for ${label}, which S_017 would reject`, () => {
      const xml = generateAGIXml(company, [emp], totals)
      expect(xml).not.toContain('faltkod="048"')
      expect(passesS017(xml)).toBe(true)
    })
  }

  it('never emits FK048 when no decision is recorded', () => {
    const xml = generateAGIXml(company, [{ ...base, benefitsAdjusted: false, benefitOther: 1200 }], totals)
    expect(xml).not.toContain('faltkod="048"')
  })
})

describe('generateAGIXml: a benefit paid in full by nettolöneavdrag is declared as 0', () => {
  // Teknisk beskrivning 1.1.18.2 avsnitt 5.3: the field "ska ändå redovisas"
  // with the value 0. Undefined means no such benefit and stays out.
  const base: AGIEmployeeData = {
    personnummer: 'emp1_encrypted',
    specificationNumber: 1,
    grossSalary: 30000,
    taxWithheld: 9000,
    avgifterBasis: 30000,
  }

  it('emits FK013 = 0 and FK012 = 0 for a benefit valued at 0', () => {
    const xml = generateAGIXml(company, [{ ...base, benefitCar: 0, benefitOther: 0 }], totals)
    expect(xml).toContain('<gem:SkatteplBilformanUlagAG faltkod="013">0</gem:SkatteplBilformanUlagAG>')
    expect(xml).toContain('<gem:SkatteplOvrigaFormanerUlagAG faltkod="012">0</gem:SkatteplOvrigaFormanerUlagAG>')
  })

  it('uses the family field for the 0 as well (FK127 for an F-skatt payee, FK133 with no avgiftsunderlag)', () => {
    expect(generateAGIXml(company, [{ ...base, underlag: 'egenavgifter', benefitCar: 0 }], totals)).toContain(
      '<gem:SkatteplBilformanUlagEA faltkod="127">0</gem:SkatteplBilformanUlagEA>',
    )
    expect(generateAGIXml(company, [{ ...base, underlag: 'ej_socialavgifter', benefitCar: 0 }], totals)).toContain(
      '<gem:SkatteplBilformanEjUlagSA faltkod="133">0</gem:SkatteplBilformanEjUlagSA>',
    )
  })

  it('leaves both fields out when there is no benefit', () => {
    const xml = generateAGIXml(company, [base], totals)
    expect(xml).not.toContain('faltkod="012"')
    expect(xml).not.toContain('faltkod="013"')
  })

  it('keeps FK048 next to an FK013 of 0: the field is there, so S_017 holds', () => {
    const xml = generateAGIXml(company, [{ ...base, benefitCar: 0, benefitsAdjusted: true }], totals)
    expect(xml).toContain('<gem:FormanHarJusterats faltkod="048">1</gem:FormanHarJusterats>')
  })
})

describe('generateAGIXml: FK050 Bilersattning and FK051 Traktamente flags', () => {
  // Bilaga Fältlista 1.1.18.1: FK050 and FK051 are KRYSS fields, "Sätts till
  // 1 eller true om ikryssad, annars utelämnas fältet".
  const base: AGIEmployeeData = {
    personnummer: 'emp1_encrypted',
    specificationNumber: 1,
    grossSalary: 30000,
    taxWithheld: 9000,
    avgifterBasis: 30000,
  }
  const FK050 = '<gem:Bilersattning faltkod="050">1</gem:Bilersattning>'
  const FK051 = '<gem:Traktamente faltkod="051">1</gem:Traktamente>'

  it('emits FK050 when a tax-free milersättning was paid', () => {
    const xml = generateAGIXml(company, [{ ...base, mileageAllowancePaid: true }], totals)
    expect(xml).toContain(FK050)
    expect(xml).not.toContain('faltkod="051"')
  })

  it('emits FK051 when a tax-free traktamente was paid', () => {
    const xml = generateAGIXml(company, [{ ...base, traktamentePaid: true }], totals)
    expect(xml).toContain(FK051)
    expect(xml).not.toContain('faltkod="050"')
  })

  it('emits both flags once each when both were paid', () => {
    const xml = generateAGIXml(company, [{ ...base, mileageAllowancePaid: true, traktamentePaid: true }], totals)
    expect(xml.split(FK050)).toHaveLength(2)
    expect(xml.split(FK051)).toHaveLength(2)
  })

  it('leaves both fields out when neither was paid', () => {
    for (const emp of [base, { ...base, mileageAllowancePaid: false, traktamentePaid: false }]) {
      const xml = generateAGIXml(company, [emp], totals)
      expect(xml).not.toContain('faltkod="050"')
      expect(xml).not.toContain('faltkod="051"')
    }
  })

  it('sets the flags in every underlag family: they have no UlagEA or EjUlagSA variant', () => {
    for (const underlag of ['egenavgifter', 'ej_socialavgifter'] as const) {
      const xml = generateAGIXml(
        company,
        [{ ...base, underlag, mileageAllowancePaid: true, traktamentePaid: true }],
        totals,
      )
      expect(xml).toContain(FK050)
      expect(xml).toContain(FK051)
    }
  })

  it('keeps a borttag IU free of the flags (S_003: identity fields only)', () => {
    const xml = generateAGIXml(
      company,
      [{ ...base, removed: true, mileageAllowancePaid: true, traktamentePaid: true }],
      totals,
    )
    expect(xml).toContain('<gem:Borttag faltkod="205">1</gem:Borttag>')
    expect(xml).not.toContain('faltkod="050"')
    expect(xml).not.toContain('faltkod="051"')
  })
})

describe('generateAGIXml: every IU carries a skattefält (kontroll S_183, crm#1265)', () => {
  // S_183: without FK205 at least one of FK001, FK274, FK275, FK094, FK114,
  // FK253, FK276 must have a value; S_175: at most one of them.
  const SKATTEFALT = ['001', '274', '275', '094', '114', '253', '276']

  function iuBlocks(xml: string): string[] {
    return xml.split('<gem:IU>').slice(1).map((b) => b.split('</gem:IU>')[0])
  }

  function skattefaltIn(iu: string): string[] {
    return SKATTEFALT.filter((fk) => iu.includes(`faltkod="${fk}"`))
  }

  const zeroTaxEmployee: AGIEmployeeData = {
    personnummer: 'emp2_encrypted',
    specificationNumber: 2,
    grossSalary: 9000,
    taxWithheld: 0,
    avgifterBasis: 9000,
  }

  it('declares FK001 as 0 for a paid employee with no tax withheld', () => {
    const [iu] = iuBlocks(generateAGIXml(company, [zeroTaxEmployee], totals))
    expect(iu).toContain('<gem:KontantErsattningUlagAG faltkod="011">9000</gem:KontantErsattningUlagAG>')
    expect(iu).toContain('<gem:AvdrPrelSkatt faltkod="001">0</gem:AvdrPrelSkatt>')
  })

  it('declares FK001 as 0 on a benefit-only IU with no cash and no tax', () => {
    const benefitOnly: AGIEmployeeData = {
      personnummer: 'emp2_encrypted',
      specificationNumber: 2,
      grossSalary: 0,
      taxWithheld: 0,
      avgifterBasis: 0,
      benefitOther: 1200,
    }
    const [iu] = iuBlocks(generateAGIXml(company, [benefitOnly], totals))
    expect(iu).not.toContain('faltkod="011"')
    expect(iu).toContain('<gem:SkatteplOvrigaFormanerUlagAG faltkod="012">1200</gem:SkatteplOvrigaFormanerUlagAG>')
    expect(iu).toContain('<gem:AvdrPrelSkatt faltkod="001">0</gem:AvdrPrelSkatt>')
  })

  it('declares FK001 as 0 when the withheld tax is below one krona', () => {
    const [iu] = iuBlocks(generateAGIXml(company, [{ ...zeroTaxEmployee, taxWithheld: 0.6 }], totals))
    expect(iu).toContain('<gem:AvdrPrelSkatt faltkod="001">0</gem:AvdrPrelSkatt>')
  })

  it('leaves a normal employee unchanged: FK011 and the withheld FK001', () => {
    const [iu] = iuBlocks(generateAGIXml(company, [employees[0]], totals))
    expect(iu).toContain('<gem:KontantErsattningUlagAG faltkod="011">40000</gem:KontantErsattningUlagAG>')
    expect(iu).toContain('<gem:AvdrPrelSkatt faltkod="001">12000</gem:AvdrPrelSkatt>')
  })

  it('keeps a borttag IU free of FK001 (S_003: identity fields only)', () => {
    const removed: AGIEmployeeData = { ...zeroTaxEmployee, removed: true }
    const [iu] = iuBlocks(generateAGIXml(company, [removed], totals))
    expect(iu).toContain('<gem:Borttag faltkod="205">1</gem:Borttag>')
    expect(skattefaltIn(iu)).toEqual([])
  })

  it('gives every non-borttag IU of a mixed roster exactly one skattefält', () => {
    const roster: AGIEmployeeData[] = [
      ...employees,
      { ...zeroTaxEmployee, specificationNumber: 3 },
      { ...zeroTaxEmployee, specificationNumber: 4, grossSalary: 5000, avgifterBasis: 0, underlag: 'ej_socialavgifter' },
      { ...zeroTaxEmployee, specificationNumber: 5, removed: true },
    ]
    const ius = iuBlocks(generateAGIXml(company, roster, totals))
    expect(ius).toHaveLength(5)
    for (const iu of ius) {
      const expected = iu.includes('faltkod="205"') ? [] : ['001']
      expect(skattefaltIn(iu)).toEqual(expected)
    }
  })
})

describe('generateAGIXml: fail-fast on missing data', () => {
  it('throws AGIIncompleteDataError when org number is missing', () => {
    const bad = { ...company, orgNumber: '' }
    expect(() => generateAGIXml(bad, employees, totals)).toThrow(AGIIncompleteDataError)
    expect(() => generateAGIXml(bad, employees, totals)).toThrow(/organisationsnummer/i)
  })

  it('throws when org number has too few digits', () => {
    const bad = { ...company, orgNumber: '12345' }
    expect(() => generateAGIXml(bad, employees, totals)).toThrow(AGIIncompleteDataError)
  })

  it('throws when contact phone is missing', () => {
    const bad = { ...company, contactPhone: '' }
    expect(() => generateAGIXml(bad, employees, totals)).toThrow(/telefon/i)
  })

  it('throws when contact email is missing', () => {
    const bad = { ...company, contactEmail: '' }
    expect(() => generateAGIXml(bad, employees, totals)).toThrow(/e-post/i)
  })

  it('lists all missing fields on the error', () => {
    const bad = { ...company, orgNumber: '', contactPhone: '', contactEmail: '' }
    try {
      generateAGIXml(bad, employees, totals)
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(AGIIncompleteDataError)
      expect((err as AGIIncompleteDataError).missingFields).toEqual(
        expect.arrayContaining(['organisationsnummer', 'telefon', 'e-post'])
      )
    }
  })
})

describe('findMissingCompanyData: the check generation and staging share (crm#1435)', () => {
  it('finds nothing when the company data is complete', () => {
    expect(findMissingCompanyData(company)).toBeNull()
  })

  it('names only the missing fields and the settings page each is filled in under', () => {
    const gap = findMissingCompanyData({ ...company, orgNumber: '', contactPhone: ' ' })
    expect(gap).toBeInstanceOf(AGIIncompleteDataError)
    expect(gap?.missingFields).toEqual(['organisationsnummer', 'telefon'])
    expect(gap?.message).toBe(
      'Organisationsnummer saknas. Telefonnummer till kontaktpersonen saknas. ' +
        'Organisationsnumret fylls i under Inställningar → Företagsuppgifter. ' +
        'Kontaktpersonen fylls i under Inställningar → Moms och skatt → Kontaktperson för skatteärenden.',
    )
    // The reason tells the doors to word it field by field.
    expect(gap?.toRefusalDetails()).toEqual({
      missing_fields: ['organisationsnummer', 'telefon'],
      message: gap?.message,
      reason: 'company_data_missing',
    })
  })

  it('refuses a number that does not fit the legal form without the missing-data reason', () => {
    const gap = findMissingCompanyData({ ...company, orgNumber: '420694-2069' })
    expect(gap).toBeInstanceOf(AGIIncompleteDataError)
    expect(gap?.toRefusalDetails().reason).toBeUndefined()
  })
})

// Skatteverket's schema (arbetsgivardeklaration_component_1.1.xsd) refuses the
// whole file over one contact value: Namn is TEXT50, Telefon TEXT20,
// Epostadress EPOST. Every case below was checked with xmllint against it.
describe('findMissingCompanyData: the contact as Skatteverket\'s schema takes it', () => {
  const refusedFields = (contact: Partial<AGICompanyData>) => findMissingCompanyData({ ...company, ...contact })?.missingFields ?? []

  it('takes a name of 50 characters, å, ä and ö included, and refuses one of 51', () => {
    expect(refusedFields({ contactName: 'Åsa Öberg-Ängström ' + 'x'.repeat(31) })).toEqual([])
    expect(refusedFields({ contactName: 'Åsa Öberg-Ängström ' + 'x'.repeat(32) })).toEqual(['kontaktperson (namn)'])
  })

  it('counts characters as the schema does, not UTF-16 code units', () => {
    expect(refusedFields({ contactName: '\u{1F600}'.repeat(50) })).toEqual([])
    expect(refusedFields({ contactName: '\u{1F600}'.repeat(51) })).toEqual(['kontaktperson (namn)'])
  })

  it('refuses < and > in the name and the phone, and takes &', () => {
    expect(refusedFields({ contactName: 'Anna <Admin>' })).toEqual(['kontaktperson (namn)'])
    expect(refusedFields({ contactPhone: '070>1234567' })).toEqual(['telefon'])
    expect(refusedFields({ contactName: 'Anna & Bo' })).toEqual([])
  })

  it('takes a phone of 20 characters and refuses one of 21', () => {
    expect(refusedFields({ contactPhone: '+46 70-123 45 67 891' })).toEqual([])
    expect(refusedFields({ contactPhone: '+46 70-123 45 67 8912' })).toEqual(['telefon'])
  })

  it.each([
    "o'neil+agi@sub.test-domain.se",
    'ANNA_K@TEST.SE',
    'a@b.c',
    'a'.repeat(246) + '@test.se',
  ])('takes the e-mail %s', (contactEmail) => {
    expect(refusedFields({ contactEmail })).toEqual([])
  })

  it.each([
    ['å, ä or ö', 'anna.karin@företaget.se'],
    ['a space', 'anna karin@test.se'],
    ['no dot in the domain', 'anna@test'],
    ['two dots in a row', 'anna..k@test.se'],
    ['a dot at the end', 'anna@test.se.'],
    ['a plus in the domain', 'anna@te+st.se'],
    ['fewer than 5 characters', 'a@b.'],
    ['more than 254 characters', 'a'.repeat(247) + '@test.se'],
  ])('refuses an e-mail with %s', (_case, contactEmail) => {
    expect(refusedFields({ contactEmail })).toEqual(['e-post'])
  })

  it('names a refused value as missing and invalid, with words that say what is wrong', () => {
    const gap = findMissingCompanyData({ ...company, contactName: 'x'.repeat(53), contactEmail: 'anna.karin@företaget.se', contactPhone: '' })
    expect(gap?.missingFields).toEqual(['kontaktperson (namn)', 'telefon', 'e-post'])
    expect(gap?.toRefusalDetails()).toEqual({
      missing_fields: ['kontaktperson (namn)', 'telefon', 'e-post'],
      invalid_fields: ['kontaktperson (namn)', 'e-post'],
      message: gap?.message,
      reason: 'company_data_missing',
    })
    expect(gap?.message).toBe(
      'Namnet på kontaktpersonen tas inte emot av Skatteverket: det får vara högst 50 tecken och inte innehålla < eller >. ' +
        'Telefonnummer till kontaktpersonen saknas. ' +
        'E-postadressen till kontaktpersonen tas inte emot av Skatteverket: den får bara innehålla bokstäverna a-z (inte å, ä eller ö), ' +
        'siffror, _, punkt och bindestreck, före @ även plus och apostrof, och vara högst 254 tecken. ' +
        'Kontaktpersonen fylls i under Inställningar → Moms och skatt → Kontaktperson för skatteärenden.',
    )
  })

  it('stops generation before any XML is written', () => {
    expect(() => generateAGIXml({ ...company, contactPhone: '070-123 45 67, växel 08-123 456' }, employees, totals)).toThrow(
      AGIIncompleteDataError,
    )
  })
})

describe('generateAGIXml: a negative tax is refused, never written to FK001 or FK497', () => {
  const withTax = (specificationNumber: number, taxWithheld: number): AGIEmployeeData => ({
    ...employees[0],
    specificationNumber,
    taxWithheld,
  })

  it('names every IU with a negative tax by its specifikationsnummer', () => {
    try {
      generateAGIXml(company, [withTax(1, 12000), withTax(2, -600), withTax(3, -45.9)], { ...totals, totalTax: 11355 })
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(AGIIncompleteDataError)
      const refusal = err as AGIIncompleteDataError
      expect(refusal.missingFields).toEqual(['avdragen skatt'])
      // The quotes are Skatteverket's own (Rätta en arbetsgivardeklaration,
      // "Så gör du om du har betalat ut för mycket ersättning" and Återkrav).
      expect(refusal.message).toBe(
        'Avdragen skatt kan inte vara negativ i arbetsgivardeklarationen (ruta 001), men lönekörningen har negativ skatt ' +
          'för specifikationsnummer 2 (-600 kr), specifikationsnummer 3 (-45 kr). ' +
          'Skatteverket: "Ett redovisat skatteavdrag kan aldrig betalas tillbaka från Skatteverket." ' +
          'Skatt som redan dragits tillgodoförs i stället den anställda vid beslutet om slutlig skatt. ' +
          'Har en tidigare månad fått för mycket lön kan du "kvitta löneskulden, genom att minska en senare månads löneutbetalning, ' +
          'eller kräva tillbaka bruttoersättningen från den anställda". ' +
          'Vid återkrav rättar du arbetsgivardeklarationen för den månaden: "Du ska göra rättelsen för den redovisningsperiod som den ' +
          'felaktiga utbetalningen gjordes. Du ska bara rätta redovisad ersättning. Skatteavdraget ska inte ändras." ' +
          'Ändra lönekörningen så att skatten inte blir negativ (rätta körningen om den redan är bokförd) och skapa deklarationen igen.',
      )
    }
  })

  it('refuses a negative FK497 even when no IU names it', () => {
    expect(() => generateAGIXml(company, [withTax(1, 0)], { ...totals, totalTax: -600 })).toThrow(
      /negativ skatt för hela lönekörningen \(-600 kr\)/,
    )
  })

  it('writes 0 for less than a krona below zero: öretal bortfaller', () => {
    const xml = generateAGIXml(company, [withTax(1, -0.5)], { ...totals, totalTax: 0 })
    expect(xml).toContain('<gem:AvdrPrelSkatt faltkod="001">0</gem:AvdrPrelSkatt>')
    expect(xml).not.toContain('>-')
  })

  it('leaves a borttag alone: it carries no FK001', () => {
    const xml = generateAGIXml(company, [withTax(1, 12000), { ...withTax(2, -600), removed: true }], { ...totals, totalTax: 12000 })
    expect(xml).toContain('<gem:Borttag faltkod="205">1</gem:Borttag>')
    expect(xml).not.toContain('>-')
  })
})

describe('buildIndividuppgifterSnapshot', () => {
  it('stores no personnummer, in clear or sealed: FK570 rides on specificationNumber (#58)', () => {
    const snapshot = buildIndividuppgifterSnapshot(employees)
    expect(snapshot).toEqual([
      { specificationNumber: 1, grossSalary: 40000, taxWithheld: 12000, avgifterBasis: 40000, removed: false },
      { specificationNumber: 2, grossSalary: 35000, taxWithheld: 10500, avgifterBasis: 35000, removed: false },
    ])
    const stored = JSON.stringify(snapshot)
    expect(maskPersonnummerInText(stored)).toBe(stored)
  })

  it('preserves specificationNumber for correction reference', () => {
    const snapshot = buildIndividuppgifterSnapshot(employees)
    expect(snapshot[0].specificationNumber).toBe(1)
    expect(snapshot[1].specificationNumber).toBe(2)
  })

  it('includes the core IU amounts', () => {
    const snapshot = buildIndividuppgifterSnapshot(employees)
    expect(snapshot[0]).toHaveProperty('grossSalary', 40000)
    expect(snapshot[0]).toHaveProperty('taxWithheld', 12000)
    expect(snapshot[0]).toHaveProperty('avgifterBasis', 40000)
  })
})

// ─── Frånvarouppgift (FK820-827) ────────────────────────────────────

describe('generateAGIXml: Frånvarouppgift', () => {
  const employeesWithAbsence: AGIEmployeeData[] = [
    {
      personnummer: 'emp1_encrypted',
      specificationNumber: 1,
      grossSalary: 40000,
      taxWithheld: 12000,
      avgifterBasis: 40000,
      absenceEvents: [
        { date: '2026-04-15', type: 'vab', hours: 8, specifikationsnummer: 1 },
        { date: '2026-04-16', type: 'vab', hours: 4, specifikationsnummer: 2 },
      ],
    },
    {
      personnummer: 'emp2_encrypted',
      specificationNumber: 2,
      grossSalary: 35000,
      taxWithheld: 10500,
      avgifterBasis: 35000,
      absenceEvents: [
        { date: '2026-04-20', type: 'parental', hours: 8, specifikationsnummer: 1 },
      ],
    },
  ]

  it('emits a <gem:Franvarouppgift> per absence event', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    const matches = xml.match(/<gem:Franvarouppgift>/g) ?? []
    expect(matches).toHaveLength(3)
  })

  it('emits TILLFALLIG_FORALDRAPENNING with FranvaroTimmarTFP for VAB', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    expect(xml).toContain('<gem:FranvaroTyp faltkod="823">TILLFALLIG_FORALDRAPENNING</gem:FranvaroTyp>')
    expect(xml).toContain('<gem:FranvaroTimmarTFP faltkod="825">8</gem:FranvaroTimmarTFP>')
    expect(xml).toContain('<gem:FranvaroTimmarTFP faltkod="825">4</gem:FranvaroTimmarTFP>')
  })

  it('emits FORALDRAPENNING with FranvaroTimmarFP for parental leave', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    expect(xml).toContain('<gem:FranvaroTyp faltkod="823">FORALDRAPENNING</gem:FranvaroTyp>')
    expect(xml).toContain('<gem:FranvaroTimmarFP faltkod="827">8</gem:FranvaroTimmarFP>')
  })

  it('does NOT emit TFP hour-fields for parental events', () => {
    const xml = generateAGIXml(
      company,
      [{
        ...employeesWithAbsence[1],
        absenceEvents: [{ date: '2026-04-20', type: 'parental', hours: 8, specifikationsnummer: 1 }],
      }],
      totals,
    )
    expect(xml).not.toMatch(/FranvaroTimmarTFP|FranvaroProcentTFP/)
  })

  it('emits the persisted specifikationsnummer per event (stable across corrections)', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    // emp1 has two events with specnummer 1 and 2 (assigned by DB trigger);
    // emp2 has one event with specnummer 1. The values come from the
    // event object: they are NOT recomputed from array index.
    expect(xml).toContain('<gem:FranvaroSpecifikationsnummer faltkod="822">1</gem:FranvaroSpecifikationsnummer>')
    expect(xml).toContain('<gem:FranvaroSpecifikationsnummer faltkod="822">2</gem:FranvaroSpecifikationsnummer>')
  })

  it('preserves the persisted specnummer even when an earlier event is removed', () => {
    // Simulates the correction scenario the persistence is designed for:
    // the first vab day was deleted, so the remaining day keeps its
    // original specnummer (2). Without persistence the index would shift
    // to 1 and Skatteverket would treat it as a replacement of the day-1
    // event already saved in the draft (Bilaga Fältlista FK822). Once the
    // period is filed no Frånvarouppgift is sent at all (ba_824).
    const xml = generateAGIXml(
      company,
      [{
        ...employeesWithAbsence[0],
        absenceEvents: [
          { date: '2026-04-16', type: 'vab', hours: 4, specifikationsnummer: 2 },
        ],
      }],
      totals,
    )
    expect(xml).toContain('<gem:FranvaroSpecifikationsnummer faltkod="822">2</gem:FranvaroSpecifikationsnummer>')
    expect(xml).not.toContain('<gem:FranvaroSpecifikationsnummer faltkod="822">1</gem:FranvaroSpecifikationsnummer>')
  })

  it('formats fractional hours with up to 2 decimals', () => {
    const xml = generateAGIXml(
      company,
      [{
        ...employeesWithAbsence[0],
        absenceEvents: [{ date: '2026-04-15', type: 'vab', hours: 4.5, specifikationsnummer: 1 }],
      }],
      totals,
    )
    expect(xml).toContain('<gem:FranvaroTimmarTFP faltkod="825">4.5</gem:FranvaroTimmarTFP>')
  })

  it('clamps hours into the spec range (0.01-24.00)', () => {
    const xml = generateAGIXml(
      company,
      [{
        ...employeesWithAbsence[0],
        absenceEvents: [{ date: '2026-04-15', type: 'vab', hours: 50, specifikationsnummer: 1 }],
      }],
      totals,
    )
    expect(xml).toContain('<gem:FranvaroTimmarTFP faltkod="825">24</gem:FranvaroTimmarTFP>')
  })

  it('skips Frånvarouppgift entirely for periods before 202501', () => {
    const xml = generateAGIXml(
      { ...company, periodYear: 2024, periodMonth: 12 },
      employeesWithAbsence,
      totals,
    )
    expect(xml).not.toContain('Franvarouppgift')
  })

  it('emits Frånvarouppgift for the boundary period 202501', () => {
    const xml = generateAGIXml(
      { ...company, periodYear: 2025, periodMonth: 1 },
      [{
        ...employeesWithAbsence[0],
        absenceEvents: [{ date: '2025-01-15', type: 'vab', hours: 8, specifikationsnummer: 1 }],
      }],
      totals,
    )
    expect(xml).toContain('<gem:Franvarouppgift>')
    expect(xml).toContain('<gem:FranvaroDatum faltkod="821">2025-01-15</gem:FranvaroDatum>')
  })

  it('places Frånvarouppgift after IU Blanketts and before </Skatteverket>', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    const lastBlankettClose = xml.lastIndexOf('</gem:Blankett>')
    const firstFranvaro = xml.indexOf('<gem:Franvarouppgift>')
    const closeRoot = xml.indexOf('</Skatteverket>')
    expect(firstFranvaro).toBeGreaterThan(lastBlankettClose)
    expect(closeRoot).toBeGreaterThan(firstFranvaro)
  })

  it('emits FK820/824/826 absence-removal and percent fields not at all (Accounted always sends timmar)', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    expect(xml).not.toContain('faltkod="820"')
    expect(xml).not.toContain('faltkod="824"')
    expect(xml).not.toContain('faltkod="826"')
  })

  it('preserves date order across employees with mixed types', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    const idx15 = xml.indexOf('2026-04-15')
    const idx16 = xml.indexOf('2026-04-16')
    const idx20 = xml.indexOf('2026-04-20')
    expect(idx15).toBeLessThan(idx16)
    expect(idx16).toBeLessThan(idx20)
  })

  it('emits required fields per Frånvarouppgift (AgRegistreradId, RedovisningsPeriod, FranvaroDatum, BetalningsmottagarId, Specifikationsnummer, FranvaroTyp)', () => {
    const xml = generateAGIXml(
      company,
      [{
        ...employeesWithAbsence[0],
        absenceEvents: [{ date: '2026-04-15', type: 'vab', hours: 8, specifikationsnummer: 1 }],
      }],
      totals,
    )
    // Single Frånvarouppgift block
    const block = xml.slice(xml.indexOf('<gem:Franvarouppgift>'), xml.indexOf('</gem:Franvarouppgift>'))
    expect(block).toContain('faltkod="201"') // AgRegistreradId
    expect(block).toContain('faltkod="006"') // RedovisningsPeriod
    expect(block).toContain('faltkod="821"') // FranvaroDatum
    expect(block).toContain('faltkod="215"') // BetalningsmottagarId
    expect(block).toContain('faltkod="822"') // FranvaroSpecifikationsnummer
    expect(block).toContain('faltkod="823"') // FranvaroTyp
  })

  // PH 217: Skatteverket rejected every file with frånvaro ("Det angivna
  // elementnamnet FranvaroChoice är inte giltigt"). Franvarouppgift is an
  // xs:all in komponent schema 1.1 (arbetsgivardeklaration_component_1.1.xsd):
  // FranvaroTyp and the timmar field are direct children, there is no
  // wrapper element. The expected blocks mirror Skatteverket's example
  // files 17 and 18 (Bilaga Exempelfiler 1.1.18.1).
  it('emits FranvaroTyp as a direct child, never inside a FranvaroChoice wrapper (PH 217)', () => {
    const xml = generateAGIXml(company, employeesWithAbsence, totals)
    expect(xml).not.toContain('FranvaroChoice')

    const blocks = xml.match(/ {2}<gem:Franvarouppgift>\n[\s\S]*?\n {2}<\/gem:Franvarouppgift>/g) ?? []
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toBe([
      '  <gem:Franvarouppgift>',
      '    <gem:AgRegistreradId faltkod="201">165561234567</gem:AgRegistreradId>',
      '    <gem:RedovisningsPeriod faltkod="006">202604</gem:RedovisningsPeriod>',
      '    <gem:FranvaroDatum faltkod="821">2026-04-15</gem:FranvaroDatum>',
      '    <gem:BetalningsmottagarId faltkod="215">199001011234</gem:BetalningsmottagarId>',
      '    <gem:FranvaroSpecifikationsnummer faltkod="822">1</gem:FranvaroSpecifikationsnummer>',
      '    <gem:FranvaroTyp faltkod="823">TILLFALLIG_FORALDRAPENNING</gem:FranvaroTyp>',
      '    <gem:FranvaroTimmarTFP faltkod="825">8</gem:FranvaroTimmarTFP>',
      '  </gem:Franvarouppgift>',
    ].join('\n'))
    expect(blocks[2]).toBe([
      '  <gem:Franvarouppgift>',
      '    <gem:AgRegistreradId faltkod="201">165561234567</gem:AgRegistreradId>',
      '    <gem:RedovisningsPeriod faltkod="006">202604</gem:RedovisningsPeriod>',
      '    <gem:FranvaroDatum faltkod="821">2026-04-20</gem:FranvaroDatum>',
      '    <gem:BetalningsmottagarId faltkod="215">198506159876</gem:BetalningsmottagarId>',
      '    <gem:FranvaroSpecifikationsnummer faltkod="822">1</gem:FranvaroSpecifikationsnummer>',
      '    <gem:FranvaroTyp faltkod="823">FORALDRAPENNING</gem:FranvaroTyp>',
      '    <gem:FranvaroTimmarFP faltkod="827">8</gem:FranvaroTimmarFP>',
      '  </gem:Franvarouppgift>',
    ].join('\n'))
  })

  it('omits the section entirely when no employee has absenceEvents', () => {
    const xml = generateAGIXml(company, employees, totals)
    expect(xml).not.toContain('Franvarouppgift')
  })

  // "Frånvarouppgifter får inte finnas för RedovisningsPeriod, FK006, där
  // första deklaration redan har skickats in" (Skatteverket, Bilaga Kontroller
  // 1.1.18.1, ba_824). It is a Bearbetningskontroll: a file that breaks it is
  // not uploaded at all (Teknisk beskrivning 1.1.18.2, 12.5.1).
  it("emits no Frånvarouppgift once the period's first declaration is filed, and nothing else changes (ba_824)", () => {
    const first = generateAGIXml(company, employeesWithAbsence, totals)
    const rattelse = generateAGIXml(company, employeesWithAbsence, totals, true)

    expect(first.match(/<gem:Franvarouppgift>/g)).toHaveLength(3)
    expect(rattelse).not.toContain('Franvarouppgift')
    const withoutFranvaro = (xml: string) =>
      xml
        .replace(/ {2}<gem:Franvarouppgift>\n[\s\S]*?\n {2}<\/gem:Franvarouppgift>\n/g, '')
        .replace(/<gem:Skapad>[^<]*<\/gem:Skapad>/, '')
    expect(withoutFranvaro(rattelse)).toBe(withoutFranvaro(first))
  })
})

describe('generateAGIXml: nolldeklaration (HU-only, no IU)', () => {
  const zeroTotals: AGITotals = {
    totalTax: 0,
    totalAvgifterBasis: 0,
    totalAvgifterAmount: 0,
    avgifterByCategory: {},
  }

  it('produces a valid declaration with an HU but no individuppgifter when the roster is empty', () => {
    const xml = generateAGIXml(company, [], zeroTotals)
    // Root + HU present
    expect(xml).toContain('<Skatteverket omrade="Arbetsgivardeklaration"')
    expect(xml).toContain('</Skatteverket>')
    expect(xml).toContain('<gem:RedovisningsPeriod faltkod="006">202604</gem:RedovisningsPeriod>')
    expect(xml).toContain('<gem:AgRegistreradId faltkod="201">165561234567</gem:AgRegistreradId>')
    // No individuppgifter and no absence section
    expect(xml).not.toContain('<gem:IU>')
    expect(xml).not.toContain('Franvarouppgift')
  })

  it('omits every zero HU total field (FK497/FK487)', () => {
    const xml = generateAGIXml(company, [], zeroTotals)
    expect(xml).not.toContain('faltkod="497"') // SummaSkatteavdr
    expect(xml).not.toContain('faltkod="487"') // SummaArbAvgSlf
    expect(xml).not.toContain('faltkod="499"') // TotalSjuklonekostnad: retired, never emitted
  })

  it('still validates required company data for a nolldeklaration', () => {
    expect(() =>
      generateAGIXml({ ...company, orgNumber: '' }, [], zeroTotals),
    ).toThrow(AGIIncompleteDataError)
  })
})

// ============================================================
// Individuppgifter on file: a correction withdraws what it no longer repeats
// (Teknisk beskrivning 1.1.18.2, 9.1 and 9.2)
// ============================================================

describe('individuppgifter on file and their borttagsuppgift (TB 1.1.18.2, 9.2)', () => {
  const EMP1 = '199001011234'
  const EMP2 = '198506159876'
  const emp3: AGIEmployeeData = {
    personnummer: 'emp3_encrypted',
    specificationNumber: 3,
    grossSalary: 20000,
    taxWithheld: 4000,
    avgifterBasis: 20000,
  }

  function iuBlocks(xml: string): string[] {
    return xml.split('<gem:IU>').slice(1).map((b) => b.split('</gem:IU>')[0])
  }

  /** The XML elements of an IU block, in order, without the wrapping groups. */
  function fieldsOf(iu: string): string[] {
    return [...iu.matchAll(/<gem:(\w+) faltkod="(\d+)">/g)].map(([, , fk]) => fk)
  }

  // The period's filed declaration: two IUs, the first ones Accounted sent.
  const filedXml = generateAGIXml(company, employees, totals)
  const filedRow = { status: 'submitted', xml_content: filedXml }

  it('reads every IU of a declaration: FK215, FK570 and whether it is a borttag', () => {
    const xml = generateAGIXml(company, [employees[0], { ...employees[1], removed: true }], totals)
    expect(individuppgiftIdentities(xml)).toEqual([
      { betalningsmottagarId: EMP1, specificationNumber: 1, borttag: false },
      { betalningsmottagarId: EMP2, specificationNumber: 2, borttag: true },
    ])
  })

  it('reads only what sits inside an IU: a frånvarouppgift names the payee outside one', () => {
    const xml = generateAGIXml(
      company,
      [{ ...employees[0], absenceEvents: [{ date: '2026-04-03', type: 'vab', hours: 8, specifikationsnummer: 7 }] }],
      totals,
    )
    expect(xml).toContain('<gem:FranvaroSpecifikationsnummer faltkod="822">7</gem:FranvaroSpecifikationsnummer>')
    expect(individuppgiftIdentities(xml)).toEqual([{ betalningsmottagarId: EMP1, specificationNumber: 1, borttag: false }])
  })

  it('keeps an IU no borttag could name, as read, so a correction refuses instead of leaving it on file', () => {
    const xml = filedXml
      .replace(`<gem:BetalningsmottagarId faltkod="215">${EMP1}<`, '<gem:BetalningsmottagarId faltkod="215">12345<')
      .replace('<gem:Specifikationsnummer faltkod="570">2<', '<gem:Specifikationsnummer faltkod="570">0<')
    expect(individuppgiftIdentities(xml)).toEqual([
      { betalningsmottagarId: '', specificationNumber: 1, borttag: false },
      { betalningsmottagarId: EMP2, specificationNumber: 0, borttag: false },
    ])
    const plan = planIndividuppgifter([employees[0]], filedIndividuppgifter({ status: 'accepted', xml_content: xml }))
    expect(() => generateAGIXml(company, [employees[0]], totals, true, plan.withdrawn)).toThrow(AGIIncompleteDataError)
  })

  it('a filed declaration has every IU of its XML on file, its borttag IUs excepted', () => {
    const withBorttag = generateAGIXml(company, [employees[0], { ...employees[1], removed: true }], totals)
    expect(filedIndividuppgifter({ status: 'accepted', xml_content: withBorttag })).toEqual([
      { betalningsmottagarId: EMP1, specificationNumber: 1 },
    ])
    expect(filedIndividuppgifter(filedRow)).toEqual([
      { betalningsmottagarId: EMP1, specificationNumber: 1 },
      { betalningsmottagarId: EMP2, specificationNumber: 2 },
    ])
  })

  it('a period never filed has nothing on file: its first declaration withdraws nothing', () => {
    expect(filedIndividuppgifter(null)).toEqual([])
    expect(filedIndividuppgifter({ status: 'generated', xml_content: filedXml, individuppgifter: [] })).toEqual([])
    expect(filedIndividuppgifter({ status: 'pending_signature', xml_content: filedXml })).toEqual([])
    expect(filedIndividuppgifter({ status: 'submitted', xml_content: null })).toEqual([])
  })

  it('plans a correction: a repeated IU replaces its filed one, a filed IU no one repeats is withdrawn', () => {
    const plan = planIndividuppgifter([employees[0], emp3], filedIndividuppgifter(filedRow))
    expect(plan.replacesFiled).toEqual([true, false])
    expect(plan.withdrawn).toEqual([{ betalningsmottagarId: EMP2, specificationNumber: 2 }])
  })

  it('withdraws the IU filed under a personnummer that has since changed, and files the new one as new', () => {
    const renumbered = { ...employees[1], personnummer: 'emp3_encrypted' } // same FK570, another FK215
    const plan = planIndividuppgifter([employees[0], renumbered], filedIndividuppgifter(filedRow))
    expect(plan.replacesFiled).toEqual([true, false])
    expect(plan.withdrawn).toEqual([{ betalningsmottagarId: EMP2, specificationNumber: 2 }])
  })

  it('does not withdraw twice what a removed employee already withdraws (FK205 on its own IU)', () => {
    const plan = planIndividuppgifter([employees[0], { ...employees[1], removed: true }], filedIndividuppgifter(filedRow))
    expect(plan.withdrawn).toEqual([])
    expect(plan.replacesFiled).toEqual([true, true])
  })

  it('writes a borttagsuppgift for each withdrawn IU, after the IUs, with the identity it was filed with and nothing else (S_003)', () => {
    const plan = planIndividuppgifter([employees[0]], filedIndividuppgifter(filedRow))
    const xml = generateAGIXml(company, [employees[0]], totals, true, plan.withdrawn)
    const blocks = iuBlocks(xml)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toContain(EMP1)
    expect(blocks[0]).not.toContain('Borttag')
    const borttag = blocks[1]
    expect(fieldsOf(borttag)).toEqual(['201', '215', '006', '570', '205'])
    expect(borttag).toContain(`<gem:BetalningsmottagarId faltkod="215">${EMP2}</gem:BetalningsmottagarId>`)
    expect(borttag).toContain('<gem:Specifikationsnummer faltkod="570">2</gem:Specifikationsnummer>')
    expect(borttag).toContain('<gem:RedovisningsPeriod faltkod="006">202604</gem:RedovisningsPeriod>')
    expect(borttag).toContain('<gem:Borttag faltkod="205">1</gem:Borttag>')
    // The borttag is read back as one: the next correction knows it withdrew it.
    expect(individuppgiftIdentities(xml).map((iu) => iu.borttag)).toEqual([false, true])
  })

  it('withdraws every filed IU of a correction that declares no one, next to an HU at 0', () => {
    const zero = { totalTax: 0, totalAvgifterBasis: 0, totalAvgifterAmount: 0, avgifterByCategory: {} }
    const plan = planIndividuppgifter([], filedIndividuppgifter(filedRow))
    const xml = generateAGIXml(company, [], zero, true, plan.withdrawn)
    expect(xml).toContain('<gem:HU>')
    expect(iuBlocks(xml).map(fieldsOf)).toEqual([
      ['201', '215', '006', '570', '205'],
      ['201', '215', '006', '570', '205'],
    ])
  })

  it('refuses a withdrawn IU it cannot name exactly rather than send a borttag for the wrong one', () => {
    expect(() =>
      generateAGIXml(company, [], totals, true, [{ betalningsmottagarId: '1990', specificationNumber: 2 }]),
    ).toThrow(AGIIncompleteDataError)
    expect(() =>
      generateAGIXml(company, [], totals, true, [{ betalningsmottagarId: EMP2, specificationNumber: 0 }]),
    ).toThrow(AGIIncompleteDataError)
  })

  it('marks in the snapshot which IUs are on file, and appends the withdrawn ones, still without a personnummer', () => {
    const plan = planIndividuppgifter([employees[0], emp3], filedIndividuppgifter(filedRow))
    const snapshot = buildIndividuppgifterSnapshot([employees[0], emp3], plan)
    expect(snapshot).toEqual([
      { specificationNumber: 1, grossSalary: 40000, taxWithheld: 12000, avgifterBasis: 40000, removed: false, onFile: true },
      { specificationNumber: 3, grossSalary: 20000, taxWithheld: 4000, avgifterBasis: 20000, removed: false },
      { specificationNumber: 2, grossSalary: 0, taxWithheld: 0, avgifterBasis: 0, removed: true, onFile: true },
    ])
    const stored = JSON.stringify(snapshot)
    expect(maskPersonnummerInText(stored)).toBe(stored)
  })

  it('an unfiled correction still knows what is on file: what it repeats and what it withdraws', () => {
    // The correction took over the filed row: its XML and snapshot replace the filed ones.
    const roster = [employees[0], emp3]
    const plan = planIndividuppgifter(roster, filedIndividuppgifter(filedRow))
    const correction = {
      status: 'generated',
      xml_content: generateAGIXml(company, roster, totals, true, plan.withdrawn),
      individuppgifter: buildIndividuppgifterSnapshot(roster, plan),
    }
    // emp3 is new in the correction, so taking it out again withdraws nothing.
    expect(filedIndividuppgifter(correction)).toEqual([
      { betalningsmottagarId: EMP1, specificationNumber: 1 },
      { betalningsmottagarId: EMP2, specificationNumber: 2 },
    ])
    // Regenerated as it stands, it says the same again.
    const again = planIndividuppgifter(roster, filedIndividuppgifter(correction))
    expect(again).toEqual(plan)
    // emp2 put back on the run: it replaces its filed IU, and no borttag is left.
    const back = planIndividuppgifter([...employees, emp3], filedIndividuppgifter(correction))
    expect(back).toEqual({ replacesFiled: [true, true, false], withdrawn: [] })
  })
})

describe('generateAGIXml: where the employee works (fält 245, 246, 060)', () => {
  // SFL 26 kap. 19 a § första stycket 7; Fältlista 1.1.18.1; S_186, S_187.
  const withWorkplace = (workplace: AGIEmployeeData['workplace'], removed = false): AGIEmployeeData[] => [
    { ...employees[0], workplace, removed },
  ]

  it('states the one tjänsteställe street and ort together, escaped, and the arbetsställenummer', () => {
    const xml = generateAGIXml(company, withWorkplace({ address: { street: 'Storgatan 1 & 3', city: 'Sundsvall' }, arbetsstallenummer: 4711 }), totals)
    expect(xml).toContain('<gem:ArbetsplatsensGatuadress faltkod="245">Storgatan 1 &amp; 3</gem:ArbetsplatsensGatuadress>')
    expect(xml).toContain('<gem:ArbetsplatsensOrt faltkod="246">Sundsvall</gem:ArbetsplatsensOrt>')
    expect(xml).toContain('<gem:Arbetsstallenummer faltkod="060">4711</gem:Arbetsstallenummer>')
  })

  it('leaves the address out for several tjänsteställen or no answer, and states an arbetsställenummer 0', () => {
    const xml = generateAGIXml(company, withWorkplace({ address: null, arbetsstallenummer: 0 }), totals)
    expect(xml).not.toContain('Arbetsplatsens')
    expect(xml).toContain('<gem:Arbetsstallenummer faltkod="060">0</gem:Arbetsstallenummer>')
    expect(generateAGIXml(company, employees, totals)).not.toMatch(/Arbetsplatsens|Arbetsstallenummer/)
  })

  it('never puts them on a borttag', () => {
    const xml = generateAGIXml(company, withWorkplace({ address: { street: 'Storgatan 1', city: 'Sundsvall' }, arbetsstallenummer: 1 }, true), totals)
    expect(xml).toContain('<gem:Borttag faltkod="205">1</gem:Borttag>')
    expect(xml).not.toMatch(/Arbetsplatsens|Arbetsstallenummer/)
  })
})

describe('generateAGIXml: skatteavdrag på kontoförd ränta (FK492/FK496)', () => {
  it('files a HU of its own for a month with interest and no salary: FK492, FK496 and FK497 = FK496', () => {
    const xml = generateAGIXml(company, [], {
      totalTax: 190,
      totalAvgifterBasis: 0,
      totalAvgifterAmount: 0,
      avgifterByCategory: {},
      capitalWithholding: { underlag: 634, tax: 190 },
    })
    expect(xml).toContain('<gem:UlagSkatteavdrRantaUtd faltkod="492">634</gem:UlagSkatteavdrRantaUtd>')
    expect(xml).toContain('<gem:SkatteavdrRantaUtd faltkod="496">190</gem:SkatteavdrRantaUtd>')
    expect(xml).toContain('<gem:SummaSkatteavdr faltkod="497">190</gem:SummaSkatteavdr>')
    expect(xml).not.toContain('<gem:IU>')
  })

  it('leaves both fields out without interest', () => {
    const xml = generateAGIXml(company, [], { ...totals, capitalWithholding: null })
    expect(xml).not.toContain('faltkod="492"')
    expect(xml).not.toContain('faltkod="496"')
  })

  it('refuses a negative interest underlag or tax', () => {
    expect(() =>
      generateAGIXml(company, [], { totalTax: 0, totalAvgifterBasis: 0, totalAvgifterAmount: 0, avgifterByCategory: {}, capitalWithholding: { underlag: -5, tax: 0 } }),
    ).toThrow(AGIIncompleteDataError)
  })
})
