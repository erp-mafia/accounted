import { describe, it, expect } from 'vitest'
import {
  generateNESRUSubmission,
  getZipFilename,
  NESruBlockedError,
} from '../sru-generator'
import { validateNeBlanketterSru } from '@/tests/sru-validators'
import { encodeISO88591 } from '@/lib/reports/sru-encoding'
import type { NEDeclaration, NEDeclarationRutor } from '../types'

function makeDeclaration(opts: {
  rutor?: Partial<NEDeclarationRutor>
  companyInfo?: Partial<NEDeclaration['companyInfo']>
  fiscalYear?: Partial<NEDeclaration['fiscalYear']>
  extra?: Partial<Pick<NEDeclaration, 'bookedResult' | 'sruBlockers' | 'warnings' | 'balans'>>
  sida2?: { R13?: number; R14?: number }
} = {}): NEDeclaration {
  const rutor: NEDeclarationRutor = {
    R1: 500000, R2: 0, R3: 0, R4: 1200,
    R5: 120000, R6: 80000, R7: 0, R8: 3000,
    R9: 0, R10: 20000, R11: 198200,
    ...opts.rutor,
  }
  const breakdown = Object.fromEntries(
    (Object.keys(rutor) as (keyof NEDeclarationRutor)[]).map((k) => [
      k,
      { accounts: [] as { accountNumber: string; accountName: string; amount: number }[], total: rutor[k] },
    ])
  ) as NEDeclaration['breakdown']

  return {
    fiscalYear: {
      id: 'fp-1',
      name: 'Räkenskapsår 2024',
      start: '2024-01-01',
      end: '2024-12-31',
      isClosed: true,
      ...opts.fiscalYear,
    },
    rutor,
    breakdown,
    companyInfo: {
      companyName: 'Östgöta Träförädling',
      orgNumber: '199001019802',
      entityType: 'enskild_firma',
      addressLine1: 'Storgatan 1',
      postalCode: '111 22',
      city: 'Stockholm',
      email: 'agare@example.se',
      ...opts.companyInfo,
    },
    warnings: [],
    bookedResult: rutor.R11,
    resultWithOre: rutor.R11,
    sruBlockers: [],
    balans: { B1: 0, B2: 0, B3: 0, B4: 0, B5: 0, B6: 0, B7: 0, B8: 0, B9: 0, B10: 0, B11: 0, B12: 0, B13: 0, B14: 0, B15: 0, B16: 0 },
    balansBreakdown: Object.fromEntries(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16'].map((b) => [b, { accounts: [], total: 0 }])) as never,
    sida2: { R12: rutor.R11, R13: opts.sida2?.R13 ?? 0, R14: opts.sida2?.R14 ?? 0 },
    sida2Breakdown: {
      R13: { items: [], total: opts.sida2?.R13 ?? 0 },
      R14: { items: [], total: opts.sida2?.R14 ?? 0 },
    },
    ...opts.extra,
  }
}

describe('NE-bilaga SRU generator', () => {
  describe('INFO.SRU', () => {
    it('declares #PRODUKT SRU (never the KU code KONTROLLUPPGIFTER)', () => {
      const { infoSru } = generateNESRUSubmission(makeDeclaration())
      expect(infoSru).toContain('#PRODUKT SRU')
      expect(infoSru).not.toContain('KONTROLLUPPGIFTER')
    })

    it('uses the valid #SKAPAD post (not the legacy #SKAPAT typo)', () => {
      const { infoSru } = generateNESRUSubmission(makeDeclaration())
      expect(infoSru).toMatch(/#SKAPAD \d{8} \d{6}/)
      expect(infoSru).not.toContain('#SKAPAT')
    })

    it('has the DATABESKRIVNING + MEDIELEV blocks with mandatory posts', () => {
      const { infoSru } = generateNESRUSubmission(makeDeclaration())
      expect(infoSru).toContain('#DATABESKRIVNING_START')
      expect(infoSru).toContain('#FILNAMN BLANKETTER.SRU')
      expect(infoSru).toContain('#DATABESKRIVNING_SLUT')
      expect(infoSru).toContain('#MEDIELEV_START')
      expect(infoSru).toContain('#ORGNR 199001019802')
      expect(infoSru).toContain('#NAMN Östgöta Träförädling')
      expect(infoSru).toContain('#POSTNR 11122')
      expect(infoSru).toContain('#POSTORT Stockholm')
      expect(infoSru).toContain('#MEDIELEV_SLUT')
    })
  })

  describe('BLANKETTER.SRU', () => {
    it('emits a single NE blankett block terminated by #FIL_SLUT', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      expect(blanketterSru).toMatch(/#BLANKETT NE-2024P4/)
      expect(blanketterSru).toMatch(/#IDENTITET 199001019802 \d{8} \d{6}/)
      // #NAMN is the declarant's own name and optional; the firm's name is not it.
      expect(blanketterSru).not.toContain('#NAMN')
      expect(blanketterSru).not.toContain('Östgöta Träförädling')
      expect(blanketterSru).toContain('#BLANKETTSLUT')
      expect(blanketterSru).toContain('#FIL_SLUT')
    })

    // Skatteverket's period table has P1-P3 only for "(INK234 bilagor)"; an
    // INK1 bilaga is always YYYYP4 of the year the räkenskapsår ends in.
    it.each([
      ['2025-01-01', '2025-12-31', 'NE-2025P4'],
      ['2025-05-01', '2026-04-30', 'NE-2026P4'],
      ['2026-01-01', '2026-06-30', 'NE-2026P4'],
      ['2025-09-01', '2026-08-31', 'NE-2026P4'],
    ])('files a räkenskapsår %s to %s as %s', (start, end, blankett) => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration({ fiscalYear: { start, end } }))
      expect(blanketterSru).toContain(`#BLANKETT ${blankett}\r\n`)
    })

    it('emits the fiscal-year date fields 7011/7012', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      expect(blanketterSru).toContain('#UPPGIFT 7011 20240101')
      expect(blanketterSru).toContain('#UPPGIFT 7012 20241231')
    })

    it('maps each ruta to the authoritative BAS field code', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      expect(blanketterSru).toContain('#UPPGIFT 7400 500000') // R1
      expect(blanketterSru).toContain('#UPPGIFT 7403 1200')   // R4
      expect(blanketterSru).toContain('#UPPGIFT 7500 120000') // R5
      expect(blanketterSru).toContain('#UPPGIFT 7501 80000')  // R6
      expect(blanketterSru).toContain('#UPPGIFT 7503 3000')   // R8
      expect(blanketterSru).toContain('#UPPGIFT 7505 20000')  // R10
      expect(blanketterSru).toContain('#UPPGIFT 7440 198200') // R11
    })

    it('does not use the old (wrong) 73xx field codes', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      // Match the full #UPPGIFT prefix, not a bare substring: the #SKAPAD
      // HHMMSS timestamp contains "7310"/"7350" when the clock reads
      // 07:31:0x / 07:35:0x, which made this assertion time-of-day flaky.
      expect(blanketterSru).not.toContain('#UPPGIFT 7310')
      expect(blanketterSru).not.toContain('#UPPGIFT 7350')
      expect(blanketterSru).not.toContain('#UPPGIFT 7000')
    })

    it('omits #UPPGIFT lines for zero-value rutor', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      // R2/R3/R7/R9 are 0 in the fixture
      expect(blanketterSru).not.toContain('#UPPGIFT 7401')
      expect(blanketterSru).not.toContain('#UPPGIFT 7402')
      expect(blanketterSru).not.toContain('#UPPGIFT 7502')
      expect(blanketterSru).not.toContain('#UPPGIFT 7504')
    })

    it('renders a negative result (loss) with a minus sign', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration({ rutor: { R11: -5000 } }))
      expect(blanketterSru).toContain('#UPPGIFT 7440 -5000')
    })
  })

  describe('identity normalization (enskild firma personnummer)', () => {
    it('passes a 12-digit personnummer through unchanged (no "16" prefix)', () => {
      const { infoSru } = generateNESRUSubmission(
        makeDeclaration({ companyInfo: { orgNumber: '19900101-9802' } })
      )
      expect(infoSru).toContain('#ORGNR 199001019802')
      expect(infoSru).not.toContain('#ORGNR 16')
    })

    it('expands a 10-digit personnummer to 12 digits with a birth century', () => {
      const { infoSru } = generateNESRUSubmission(
        makeDeclaration({ companyInfo: { orgNumber: '900101-9802' } })
      )
      expect(infoSru).toContain('#ORGNR 199001019802')
    })

    it('takes the most recent birth date not after today, the century moms and AGI file under', () => {
      // Born 2008-12-15 (fabricated samordningsnummer): under 18 in the income
      // year, and a century back would make the owner 117.
      const { infoSru } = generateNESRUSubmission(
        makeDeclaration({ companyInfo: { orgNumber: '0812759808' } })
      )
      expect(infoSru).toContain('#ORGNR 200812759808')
    })

    it('reads a plus as one century further back', () => {
      const { infoSru } = generateNESRUSubmission(
        makeDeclaration({ companyInfo: { orgNumber: '240161+9808' } })
      )
      expect(infoSru).toContain('#ORGNR 192401619808')
    })

    it('refuses a number that is no person, in place of a birth century on it', () => {
      expect(() =>
        generateNESRUSubmission(makeDeclaration({ companyInfo: { orgNumber: '5566778899' } }))
      ).toThrow(/personnummer/i)
    })
  })

  describe('identity validation (no silent placeholder file)', () => {
    it('throws when the personnummer is missing', () => {
      expect(() =>
        generateNESRUSubmission(makeDeclaration({ companyInfo: { orgNumber: null } }))
      ).toThrow(/personnummer/i)
    })

    it('throws when the identity has an unexpected length', () => {
      expect(() =>
        generateNESRUSubmission(makeDeclaration({ companyInfo: { orgNumber: '12345' } }))
      ).toThrow(/personnummer/i)
    })
  })

  describe('R11 check (no file that differs from the books)', () => {
    it('refuses the file when the declaration has a blocker, naming it', () => {
      const blocker = 'Konto 8470 Egen post (100,00 kr debet) hör inte till någon ruta i NE-bilagan.'
      const refuse = () =>
        generateNESRUSubmission(makeDeclaration({ extra: { sruBlockers: [blocker] } }))
      expect(refuse).toThrow(NESruBlockedError)
      expect(refuse).toThrow(blocker)
    })
  })

  describe('validateNeBlanketterSru', () => {
    it('passes on generated output', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      const result = validateNeBlanketterSru(blanketterSru)
      expect(result.isValid).toBe(true)
      expect(result.errors).toEqual([])
    })

    it('fails when #FIL_SLUT is missing', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      const result = validateNeBlanketterSru(blanketterSru.replace('#FIL_SLUT', ''))
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain('Missing #FIL_SLUT terminator')
    })

    it('fails when the mandatory fiscal-year date field (7011) is missing', () => {
      const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
      const result = validateNeBlanketterSru(blanketterSru.replace(/#UPPGIFT 7011 \d+\r?\n/, ''))
      expect(result.isValid).toBe(false)
      expect(result.errors.some((e) => e.includes('7011'))).toBe(true)
    })
  })

  describe('ISO 8859-1 encoding', () => {
    it('encodes å/ä/ö as Latin-1 bytes, not UTF-8 and not "?"', () => {
      const { infoSru } = generateNESRUSubmission(makeDeclaration())
      if (infoSru === null) throw new Error('the fixture has an address, so INFO.SRU is built')
      const bytes = encodeISO88591(infoSru)
      // Östgöta → Ö=0xD6, ä not here; check å(0xE5) ä(0xE4) ö(0xF6) present for "Östgöta"
      expect(Array.from(bytes)).toContain(0xd6) // Ö
      expect(Array.from(bytes)).toContain(0xf6) // ö
      // No replacement char and no UTF-8 lead byte 0xC3 for these chars
      expect(Array.from(bytes)).not.toContain(0x3f) // '?'
      expect(Array.from(bytes)).not.toContain(0xc3) // UTF-8 lead byte
    })
  })

  describe('getZipFilename', () => {
    it('produces NE_SRU_<id>_<year>.zip', () => {
      expect(getZipFilename(makeDeclaration())).toBe('NE_SRU_199001019802_2024.zip')
    })

    it('uses the income year (fiscal year end) for a broken fiscal year', () => {
      expect(
        getZipFilename(makeDeclaration({ fiscalYear: { start: '2024-05-01', end: '2025-04-30' } }))
      ).toBe('NE_SRU_199001019802_2025.zip')
    })
  })
})

describe('NE-bilaga SRU: balansräkning and R12', () => {
  const balans = {
    B1: 0, B2: 0, B3: 0, B4: 48_000, B5: 0, B6: 0, B7: 25_000, B8: 3_000, B9: 81_500,
    B10: -16_500, B11: 0, B12: 0, B13: 150_000, B14: 0, B15: 9_000, B16: 15_000,
  }

  it('files B1-B16 before the räkenskapsschema, zero rows left out, a negative B10 with its sign', () => {
    const { blanketterSru } = generateNESRUSubmission(makeDeclaration({ extra: { balans } }))
    const uppgifter = blanketterSru.split(/\r?\n/).filter((l) => l.startsWith('#UPPGIFT '))
    expect(uppgifter).toContain('#UPPGIFT 7212 48000')
    expect(uppgifter).toContain('#UPPGIFT 7250 25000')
    expect(uppgifter).toContain('#UPPGIFT 7280 81500')
    expect(uppgifter).toContain('#UPPGIFT 7300 -16500')
    expect(uppgifter).toContain('#UPPGIFT 7380 150000')
    expect(uppgifter).not.toContain('#UPPGIFT 7381 0')
    expect(blanketterSru).not.toMatch(/#UPPGIFT 7200 /)
    const index = (code: string) => uppgifter.findIndex((l) => l.startsWith(`#UPPGIFT ${code} `))
    expect(index('7383')).toBeLessThan(index('7400'))
    expect(validateNeBlanketterSru(blanketterSru).errors).toEqual([])
  })

  it('carries the booked result to sida 2 as R12, after R11', () => {
    const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
    expect(blanketterSru).toContain('#UPPGIFT 7440 198200')
    expect(blanketterSru).toContain('#UPPGIFT 7600 198200')
    expect(blanketterSru.indexOf('#UPPGIFT 7600')).toBeGreaterThan(blanketterSru.indexOf('#UPPGIFT 7440'))
  })

  it('files R13 and R14 after R12 as positive amounts, and leaves each out at zero', () => {
    const { blanketterSru } = generateNESRUSubmission(makeDeclaration({ sida2: { R13: 4_120, R14: 49 } }))
    expect(blanketterSru).toContain('#UPPGIFT 7601 4120')
    expect(blanketterSru).toContain('#UPPGIFT 7700 49')
    expect(blanketterSru.indexOf('#UPPGIFT 7601')).toBeGreaterThan(blanketterSru.indexOf('#UPPGIFT 7600'))
    expect(blanketterSru.indexOf('#UPPGIFT 7700')).toBeGreaterThan(blanketterSru.indexOf('#UPPGIFT 7601'))
    const none = generateNESRUSubmission(makeDeclaration()).blanketterSru
    expect(none).not.toContain('#UPPGIFT 7601')
    expect(none).not.toContain('#UPPGIFT 7700')
  })

  it('files a loss on R12 with its sign and leaves R12 out at zero', () => {
    expect(generateNESRUSubmission(makeDeclaration({ rutor: { R1: 0, R4: 0, R11: -5_000 } })).blanketterSru).toContain('#UPPGIFT 7600 -5000')
    expect(generateNESRUSubmission(makeDeclaration({ rutor: { R1: 0, R4: 0, R5: 0, R6: 0, R8: 0, R10: 0, R11: 0 } })).blanketterSru).not.toContain('#UPPGIFT 7600')
  })
})

describe('NE sida 2 after R29: only the figures the owner confirmed', () => {
  it('writes them after R14 in the form order, each with its fält code, and leaves 0 out', () => {
    const declaration: NEDeclaration = {
      ...makeDeclaration({ sida2: { R13: 500 } }),
      sida2Confirmed: [
        { ruta: 'R43', amount: 25_000 },
        { ruta: 'R34', amount: 20_000 },
        { ruta: 'R30', amount: 0 },
      ],
    }
    const { blanketterSru } = generateNESRUSubmission(declaration)
    const lines = blanketterSru.split(/\r?\n/)
    const r13At = lines.findIndex((line) => line.startsWith('#UPPGIFT 7601 '))
    expect(lines.slice(r13At + 1, r13At + 3)).toEqual(['#UPPGIFT 7709 20000', '#UPPGIFT 7714 25000'])
    expect(blanketterSru).not.toContain('#UPPGIFT 7708')
    expect(validateNeBlanketterSru(blanketterSru).isValid).toBe(true)
  })

  it('writes nothing after R14 without confirmations', () => {
    const { blanketterSru } = generateNESRUSubmission(makeDeclaration())
    for (const code of ['7708', '7607', '7608', '7709', '7710', '7609', '7711', '7712', '7610', '7713', '7714']) {
      expect(blanketterSru).not.toContain(`#UPPGIFT ${code} `)
    }
  })
})

describe('NE sida 1 uppgifter: only as the owner answered them', () => {
  it('writes verksamhetens art, passiv, vanligt årsbokslut and the uppdragstagare answer', () => {
    const declaration: NEDeclaration = {
      ...makeDeclaration(),
      sida1: { verksamhetensArt: 'Datakonsult', passiv: true, vanligtArsbokslut: true, uppdragstagare: true },
    }
    const { blanketterSru } = generateNESRUSubmission(declaration)
    expect(blanketterSru).toContain('#UPPGIFT 7020 Datakonsult')
    expect(blanketterSru).toContain('#UPPGIFT 7021 X')
    expect(blanketterSru).toContain('#UPPGIFT 7023 X')
    expect(blanketterSru).toContain('#UPPGIFT 8046 X')
    expect(blanketterSru).not.toContain('#UPPGIFT 8047')
    expect(validateNeBlanketterSru(blanketterSru).isValid).toBe(true)
  })

  it('writes nej for no uppdragstagare, nothing for förenklat, and nothing unanswered', () => {
    const answered = generateNESRUSubmission({ ...makeDeclaration(), sida1: { passiv: false, vanligtArsbokslut: false, uppdragstagare: false } })
    expect(answered.blanketterSru).toContain('#UPPGIFT 8047 X')
    expect(answered.blanketterSru).not.toMatch(/#UPPGIFT (7020|7021|7023|8046) /)
    const unanswered = generateNESRUSubmission({ ...makeDeclaration(), sida1: { passiv: false } })
    expect(unanswered.blanketterSru).not.toMatch(/#UPPGIFT (7020|7021|7023|8046|8047) /)
  })
})
