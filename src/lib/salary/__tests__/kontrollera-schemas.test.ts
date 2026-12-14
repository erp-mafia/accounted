import { describe, it, expect, vi } from 'vitest'
import { AGIKontrolleraHUSchema, AGIKontrolleraIUSchema } from '../agi/kontrollera-schemas'
import { generateAGIXml, type AGIEmployeeData, type AGIUnderlag } from '../agi/xml-generator'

vi.mock('../personnummer', () => ({
  decryptPersonnummer: () => '198506159876',
}))

const IU = {
  agRegistreradId: '165560000167',
  redovisningsPeriod: '202609',
  betalningsmottagarId: '198001019876',
  specifikationsnummer: 1,
  kontantErsattningUlagAG: 35000,
  avdrPrelSkatt: 8200,
}

describe('AGIKontrolleraIUSchema: växa-stöd fields (FK062/FK063)', () => {
  it('refuses vaxaStod from redovisningsperiod 202601 with the rule, in Swedish', () => {
    const parsed = AGIKontrolleraIUSchema.safeParse({ ...IU, redovisningsPeriod: '202601', vaxaStod: true })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues).toHaveLength(1)
    expect(parsed.error.issues[0].path).toEqual(['vaxaStod'])
    expect(parsed.error.issues[0].message).toContain('redovisas inte i arbetsgivardeklarationen från redovisningsperiod 202601')
    expect(parsed.error.issues[0].message).toContain('ansök om återbetalning')
  })

  it('refuses forstaAnstalld for a later period too', () => {
    const parsed = AGIKontrolleraIUSchema.safeParse({ ...IU, forstaAnstalld: true })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues.map((i) => i.path)).toEqual([['forstaAnstalld']])
  })

  it('accepts an explicit false and an IU without the fields', () => {
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, vaxaStod: false, forstaAnstalld: false }).success).toBe(true)
    expect(AGIKontrolleraIUSchema.safeParse(IU).success).toBe(true)
  })

  it('still accepts the fields for 202512, the last period they were valid in', () => {
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, redovisningsPeriod: '202512', vaxaStod: true }).success).toBe(true)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, redovisningsPeriod: '202512', forstaAnstalld: true }).success).toBe(true)
  })

  it('keeps them mutually exclusive in the periods they were valid in', () => {
    const parsed = AGIKontrolleraIUSchema.safeParse({
      ...IU,
      redovisningsPeriod: '202512',
      forstaAnstalld: true,
      vaxaStod: true,
    })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues[0].message).toContain('ömsesidigt uteslutande')
  })
})

describe('AGIKontrolleraIUSchema: kostförmån has no field of its own (#81)', () => {
  // Skatteverket's schema and AGI API define no kostförmån property: kost is
  // summed into skatteplOvrigaFormanerUlagAG (FK012) / EjUlagSA (FK132).
  it('refuses kostformanUlagAG and kostformanEjUlagSA locally instead of forwarding them', () => {
    for (const field of ['kostformanUlagAG', 'kostformanEjUlagSA']) {
      const parsed = AGIKontrolleraIUSchema.safeParse({ ...IU, [field]: 1200 })
      expect(parsed.success, field).toBe(false)
      if (parsed.success) continue
      expect(parsed.error.issues[0].code).toBe('unrecognized_keys')
    }
  })

  it('accepts kost declared in FK012 and FK132', () => {
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, skatteplOvrigaFormanerUlagAG: 1200 }).success).toBe(true)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, skatteplOvrigaFormanerEjUlagSA: 1200 }).success).toBe(true)
  })
})

describe('AGIKontrolleraIUSchema: an F-skatt payee\'s IU in FK123-FK128 (#91)', () => {
  // The AGI declares an F-skatt payee's pay in FK125 with benefits in
  // FK126/FK127/FK128 and the housing flags FK123/FK124 (#82). The pre-check
  // must accept exactly what the generator writes, so these tests turn a
  // generated IU into its kontrollera JSON (property = the XML element name
  // with a lower-case first letter, Tjänstebeskrivning 8.2) and parse it.
  const COMPANY = {
    orgNumber: '556123-4567',
    entityType: 'aktiebolag' as const,
    companyName: 'Test AB',
    periodYear: 2026,
    periodMonth: 9,
    contactName: 'Anna Admin',
    contactPhone: '0701234567',
    contactEmail: 'anna@test.se',
  }
  const TOTALS = { totalTax: 0, totalAvgifterBasis: 0, totalAvgifterAmount: 0, avgifterByCategory: {} }
  const KRYSS = new Set([
    'BostadsformanSmahusUlagAG',
    'BostadsformanEjSmahusUlagAG',
    'BostadsformanSmahusUlagEA',
    'BostadsformanEjSmahusUlagEA',
    'BostadsformanSmahusEjUlagSA',
    'BostadsformanEjSmahusEjUlagSA',
    'FormanHarJusterats',
    'Borttag',
  ])
  const IDENTITY_STRINGS = new Set(['AgRegistreradId', 'BetalningsmottagarId', 'RedovisningsPeriod'])

  function generatedIuPayload(employee: AGIEmployeeData): Record<string, unknown> {
    const xml = generateAGIXml(COMPANY, [employee], TOTALS)
    const iu = xml.split('<gem:IU>')[1].split('</gem:IU>')[0]
    const payload: Record<string, unknown> = {}
    for (const [, element, value] of iu.matchAll(/<gem:(\w+) faltkod="\d+">([^<]*)<\/gem:\1>/g)) {
      const property = element[0].toLowerCase() + element.slice(1)
      payload[property] = KRYSS.has(element) ? value === '1' : IDENTITY_STRINGS.has(element) ? value : Number(value)
    }
    return payload
  }

  const F_SKATT_PAYEE: AGIEmployeeData = {
    personnummer: 'encrypted',
    specificationNumber: 3,
    grossSalary: 15000,
    taxWithheld: 0,
    avgifterBasis: 0,
    underlag: 'egenavgifter',
    benefitCar: 4000,
    benefitFuel: 600,
    housingBenefit: 'smahus',
    benefitOther: 5200,
    benefitsAdjusted: true,
  }

  it('accepts a generated IU for an F-skatt payee with cash, bil, drivmedel and bostad', () => {
    const payload = generatedIuPayload(F_SKATT_PAYEE)
    expect(payload).toEqual({
      agRegistreradId: '165561234567',
      betalningsmottagarId: '198506159876',
      redovisningsPeriod: '202609',
      specifikationsnummer: 3,
      kontantErsattningUlagEA: 15000,
      avdrPrelSkatt: 0,
      skatteplBilformanUlagEA: 4000,
      drivmVidBilformanUlagEA: 600,
      bostadsformanSmahusUlagEA: true,
      skatteplOvrigaFormanerUlagEA: 5200,
      formanHarJusterats: true,
    })
    const parsed = AGIKontrolleraIUSchema.safeParse(payload)
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
  })

  it('accepts the ej-småhus flag FK124 and a cash-only F-skatt IU', () => {
    for (const employee of [
      { ...F_SKATT_PAYEE, housingBenefit: 'ej_smahus' as const },
      { ...F_SKATT_PAYEE, benefitCar: undefined, benefitFuel: undefined, housingBenefit: undefined, benefitOther: undefined, benefitsAdjusted: false },
    ]) {
      const payload = generatedIuPayload(employee)
      expect(AGIKontrolleraIUSchema.safeParse(payload).success, JSON.stringify(payload)).toBe(true)
    }
    expect(generatedIuPayload({ ...F_SKATT_PAYEE, housingBenefit: 'ej_smahus' })).toMatchObject({
      bostadsformanEjSmahusUlagEA: true,
    })
  })

  it('accepts what the generator writes in every underlag family', () => {
    for (const underlag of ['arbetsgivaravgifter', 'egenavgifter', 'ej_socialavgifter'] satisfies AGIUnderlag[]) {
      const payload = generatedIuPayload({ ...F_SKATT_PAYEE, underlag, taxWithheld: 4500 })
      const parsed = AGIKontrolleraIUSchema.safeParse(payload)
      expect(parsed.success, `${underlag}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
    }
  })

  it('refuses a malformed F-skatt IU locally instead of forwarding it', () => {
    const good = generatedIuPayload(F_SKATT_PAYEE)
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['öre in FK125', { ...good, kontantErsattningUlagEA: 15000.5 }, 'kontantErsattningUlagEA'],
      ['a negative FK127', { ...good, skatteplBilformanUlagEA: -4000 }, 'skatteplBilformanUlagEA'],
      ['FK128 as a string', { ...good, drivmVidBilformanUlagEA: '600' }, 'drivmVidBilformanUlagEA'],
      ['FK123 as an amount', { ...good, bostadsformanSmahusUlagEA: 5200 }, 'bostadsformanSmahusUlagEA'],
      ['FK124 as a string', { ...good, bostadsformanEjSmahusUlagEA: 'ja' }, 'bostadsformanEjSmahusUlagEA'],
      ['FK126 above the BELOPP10 cap', { ...good, skatteplOvrigaFormanerUlagEA: 10_000_000_000 }, 'skatteplOvrigaFormanerUlagEA'],
    ]
    for (const [label, payload, field] of cases) {
      const parsed = AGIKontrolleraIUSchema.safeParse(payload)
      expect(parsed.success, label).toBe(false)
      if (parsed.success) continue
      expect(parsed.error.issues.map((i) => i.path[0]), label).toContain(field)
    }
  })

  it('refuses a misspelt UlagEA property as unknown', () => {
    const parsed = AGIKontrolleraIUSchema.safeParse({ ...IU, kontantErsattningUlagEa: 15000 })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues[0].code).toBe('unrecognized_keys')
  })
})

describe('AGIKontrolleraIUSchema: where the employee works (FK245, FK246, FK060)', () => {
  it('takes the arbetsplats street and ort together, and an arbetsställenummer', () => {
    expect(
      AGIKontrolleraIUSchema.safeParse({ ...IU, arbetsplatsensGatuadress: 'Storgatan 1', arbetsplatsensOrt: 'Sundsvall', arbetsstallenummer: 4711 }).success,
    ).toBe(true)
  })

  it('refuses one without the other (kontroll S_186, S_187)', () => {
    for (const half of [{ arbetsplatsensGatuadress: 'Storgatan 1' }, { arbetsplatsensOrt: 'Sundsvall' }]) {
      const parsed = AGIKontrolleraIUSchema.safeParse({ ...IU, ...half })
      expect(parsed.success).toBe(false)
      if (parsed.success) return
      expect(parsed.error.issues[0].message).toContain('S_186')
    }
  })

  it('holds the address to TEXT50 and the number to 0-99999', () => {
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, arbetsplatsensGatuadress: 'x'.repeat(51), arbetsplatsensOrt: 'Sundsvall' }).success).toBe(false)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, arbetsplatsensGatuadress: '<a>', arbetsplatsensOrt: 'Sundsvall' }).success).toBe(false)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, arbetsstallenummer: 100000 }).success).toBe(false)
  })
})

// Skatteverket's own JSON schemas for the kontrollera operations
// (huvuduppgift.json, individuppgift.json, Arbetsgivardeklaration inlämning
// RAML library 1.0.13) and their example requests. The examples' identities
// are swapped for test ones; every other value is Skatteverket's.
describe('the kontrollera schemas take what Skatteverket\'s own schema takes', () => {
  const ORG = '165560000167'
  const PAYEE = '199001012385'

  const EXEMPEL_HUVUDUPPGIFT = {
    agRegistreradId: ORG,
    redovisningsPeriod: '201807',
    summaArbAvgSlf: 75558,
    ulagSlfVinstandel: 16000,
    slfVinstandelFK486: 3881,
    ulagFoU: 0,
    ulagRegionaltStod: 0,
    avdragFoU: 0,
    avdragRegionaltStod: 0,
    summaSkatteavdr: 384001,
    ulagSkatteavdrPensFors: 128000,
    ulagSkatteavdrRantaUtd: 256000,
    skatteavdrPensFors: 128000,
    skatteavdrRantaUtd: 256000,
    totalSjuklonekostnad: 4096000,
  }

  const EXEMPEL_INDIVIDUPPGIFT = {
    agRegistreradId: ORG,
    betalningsmottagarId: PAYEE,
    landskodPostort: 'US',
    gatuadress2: 'asdf dsaf adsf',
    friAdress: '1234567890'.repeat(20),
    tIN: 'asdf dsaf adsf',
    landskodTIN: 'BG',
    redovisningsPeriod: '201807',
    forstaAnstalld: true,
    specifikationsnummer: 1,
    arbetsstallenummer: 99999,
    avdrPrelSkatt: 1,
    avrakningAvgiftsfriErs: 1000,
    kontantErsattningUlagAG: 11,
    skatteplOvrigaFormanerUlagAG: 200000,
    skatteplBilformanUlagAG: 45000,
    drivmVidBilformanUlagAG: 6,
    avdragUtgiftArbetet: 10,
    bostadsformanSmahusUlagAG: true,
    bostadsformanEjSmahusUlagAG: true,
    bilersattning: true,
    traktamente: true,
    andraKostnadsers: 7,
    kontantErsattningEjUlagSA: 20,
    skatteplBilformanEjUlagSA: 22,
    drivmVidBilformanEjUlagSA: 23,
    formanSomPensionEjUlagSA: true,
    ersEjSocAvgEjJobbavd: 11,
    ersattningsKod1: 101,
    ersattningsKod2: 100,
    ersattningsKod3: 102,
    ersattningsKod4: 103,
    ersattningsBelopp1: 2,
    ersattningsBelopp2: 10,
    ersattningsBelopp3: 10,
    ersattningsBelopp4: 10,
    tjanstepension: 10,
    forskarskattenamnden: 3,
    vissaAvdrag: 14,
    kontantErsattningUlagEA: 16,
    skatteplBilformanUlagEA: 18,
    drivmVidBilformanUlagEA: 19,
    fartygssignal: 'BOAT',
    antalDagarSjoinkomst: 34,
    narfartFjarrfart: 'N',
    fartygetsNamn: 'dsafdsafa',
    underlagRutarbete: 8,
    underlagRotarbete: 9,
    hyresersattning: 15,
    formanHarJusterats: true,
    personaloption: true,
  }

  function issues(result: { success: boolean; error?: { issues: unknown[] } }): string {
    return JSON.stringify(result.error?.issues)
  }

  it('accepts Skatteverket\'s example huvuduppgift', () => {
    const parsed = AGIKontrolleraHUSchema.safeParse(EXEMPEL_HUVUDUPPGIFT)
    expect(parsed.success, issues(parsed)).toBe(true)
  })

  it('accepts Skatteverket\'s example individuppgift', () => {
    const parsed = AGIKontrolleraIUSchema.safeParse(EXEMPEL_INDIVIDUPPGIFT)
    expect(parsed.success, issues(parsed)).toBe(true)
  })

  it('accepts the HU fields the generator writes for regionalt stöd (FK471, FK476)', () => {
    const xml = generateAGIXml(
      { orgNumber: '556123-4567', entityType: 'aktiebolag', companyName: 'Test AB', periodYear: 2026, periodMonth: 9, contactName: 'Anna Admin', contactPhone: '0701234567', contactEmail: 'anna@test.se' },
      [],
      { totalTax: 8200, totalAvgifterBasis: 35000, totalAvgifterAmount: 7497, avgifterByCategory: {}, regionalSupport: { underlag: 35000, deduction: 3500 } },
    )
    const hu = xml.split('<gem:HU>')[1].split('</gem:HU>')[0]
    const payload: Record<string, unknown> = {}
    for (const [, element, value] of hu.matchAll(/<gem:(\w+) faltkod="\d+">([^<]*)<\/gem:\1>/g)) {
      const property = element[0].toLowerCase() + element.slice(1)
      payload[property] = ['AgRegistreradId', 'RedovisningsPeriod'].includes(element) ? value : Number(value)
    }
    expect(payload).toEqual({
      agRegistreradId: '165561234567',
      redovisningsPeriod: '202609',
      summaSkatteavdr: 8200,
      summaArbAvgSlf: 7497,
      ulagRegionaltStod: 35000,
      avdragRegionaltStod: 3500,
    })
    const parsed = AGIKontrolleraHUSchema.safeParse(payload)
    expect(parsed.success, issues(parsed)).toBe(true)
  })

  it('accepts a specifikationsnummer of up to ten digits (FK570, max 9 999 999 999)', () => {
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, specifikationsnummer: 9_999_999_999 }).success).toBe(true)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, specifikationsnummer: 1_000_000_000 }).success).toBe(true)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, specifikationsnummer: 10_000_000_000 }).success).toBe(false)
    expect(AGIKontrolleraIUSchema.safeParse({ ...IU, specifikationsnummer: 0 }).success).toBe(false)
  })

  it('accepts a payee named by födelsetid and name instead of a Swedish number, as the official schema does', () => {
    const { betalningsmottagarId: _id, ...withoutId } = IU
    const parsed = AGIKontrolleraIUSchema.safeParse({
      ...withoutId,
      fodelsetid: '19900101123',
      fornamn: 'Anna',
      efternamn: 'Andersson',
      gatuadress: 'Main Street 1',
      postort: 'Springfield',
      landskodPostort: 'US',
    })
    expect(parsed.success, issues(parsed)).toBe(true)
    // 30 February is no födelsetid.
    expect(AGIKontrolleraIUSchema.safeParse({ ...withoutId, fodelsetid: '19900230123' }).success).toBe(false)
  })

  it('keeps each field\'s own limit from the official schema', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['FK013 above BELOPP7', { ...IU, skatteplBilformanUlagAG: 10_000_000 }, 'skatteplBilformanUlagAG'],
      ['FK476 above BELOPP6', { ...EXEMPEL_HUVUDUPPGIFT, avdragRegionaltStod: 1_000_000 }, 'avdragRegionaltStod'],
      ['FK245 over 50 characters', { ...IU, arbetsplatsensGatuadress: 'x'.repeat(51) }, 'arbetsplatsensGatuadress'],
      ['FK060 above 99999', { ...IU, arbetsstallenummer: 100_000 }, 'arbetsstallenummer'],
      ['FK004 below 100', { ...IU, ersattningsKod1: 99 }, 'ersattningsKod1'],
      ['FK091 outside A, B, C', { ...IU, utsandUnderTid: 'D' }, 'utsandUnderTid'],
      ['FK027 above 34 days', { ...IU, antalDagarSjoinkomst: 35 }, 'antalDagarSjoinkomst'],
    ]
    for (const [label, payload, field] of cases) {
      const schema = 'summaArbAvgSlf' in payload ? AGIKontrolleraHUSchema : AGIKontrolleraIUSchema
      const parsed = schema.safeParse(payload)
      expect(parsed.success, label).toBe(false)
      if (parsed.success) continue
      expect(parsed.error.issues.map((i) => i.path[0]), label).toContain(field)
    }
  })

  it('still refuses a property neither schema has', () => {
    for (const [schema, payload] of [
      [AGIKontrolleraHUSchema, { ...EXEMPEL_HUVUDUPPGIFT, personnummer: PAYEE }],
      [AGIKontrolleraIUSchema, { ...IU, kostformanUlagAG: 1200 }],
    ] as const) {
      const parsed = schema.safeParse(payload)
      expect(parsed.success).toBe(false)
      if (parsed.success) continue
      expect(parsed.error.issues[0].code).toBe('unrecognized_keys')
    }
  })
})

describe('AGIKontrolleraIUSchema: tax-free bilersättning and traktamente (FK050, FK051)', () => {
  it('accepts the flags the generator writes for them', () => {
    const xml = generateAGIXml(
      { orgNumber: '556123-4567', entityType: 'aktiebolag', companyName: 'Test AB', periodYear: 2026, periodMonth: 9, contactName: 'Anna Admin', contactPhone: '0701234567', contactEmail: 'anna@test.se' },
      [{
        personnummer: 'encrypted',
        specificationNumber: 2,
        grossSalary: 30000,
        taxWithheld: 7000,
        avgifterBasis: 30000,
        mileageAllowancePaid: true,
        traktamentePaid: true,
      }],
      { totalTax: 7000, totalAvgifterBasis: 30000, totalAvgifterAmount: 9426, avgifterByCategory: {} },
    )
    const iu = xml.split('<gem:IU>')[1].split('</gem:IU>')[0]
    expect(iu).toContain('<gem:Bilersattning faltkod="050">1</gem:Bilersattning>')
    expect(iu).toContain('<gem:Traktamente faltkod="051">1</gem:Traktamente>')
    const parsed = AGIKontrolleraIUSchema.safeParse({ ...IU, specifikationsnummer: 2, bilersattning: true, traktamente: true })
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
  })
})
