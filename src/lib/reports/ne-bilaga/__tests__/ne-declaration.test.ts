/**
 * Integration tests for generateNEDeclaration against a CLOSED fiscal year.
 *
 * R1-R11 are an income statement. The resultatavslut zeroes every P&L account
 * at year-end, and NE-bilaga is always filed after bokslut, so a raw journal
 * scan reported an empty näringsverksamhet. The old test file only exercised
 * the mapping table.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))

import { generateNEDeclaration } from '../ne-engine'
import { generateNESRUSubmission, NESruBlockedError } from '../sru-generator'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import type { TrialBalanceRow } from '@/types'
import { FilingIdentityError } from '@/lib/invariants/org-number'

const COMPANY_ID = 'company-1'
const PERIOD_ID = 'period-1'

function row(accountNumber: string, accountName: string, balance: number): TrialBalanceRow {
  const debit = balance > 0 ? balance : 0
  const credit = balance < 0 ? -balance : 0
  return {
    account_number: accountNumber,
    account_name: accountName,
    account_class: Number(accountNumber[0]),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: debit,
    period_credit: credit,
    closing_debit: debit,
    closing_credit: credit,
  }
}

/** Pre-closing books: revenue 400 000, costs 150 000, result 250 000. */
const PRE_CLOSING_ROWS: TrialBalanceRow[] = [
  row('1930', 'Företagskonto', 250_000),
  row('3001', 'Försäljning', -400_000),
  row('5010', 'Lokalhyra', 120_000),
  row('6110', 'Kontorsmateriel', 30_000),
]

function makeSupabase(address?: { postal_code?: string | null; city?: string | null; org_number?: string }) {
  return {
    from: (table: string) => {
      if (table === 'fiscal_periods') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: async () => ({
                  data: {
                    id: PERIOD_ID,
                    name: 'Räkenskapsår 2025',
                    period_start: '2025-01-01',
                    period_end: '2025-12-31',
                    is_closed: true,
                    closing_entry_id: 'closing-entry-1',
                  },
                  error: null,
                }),
              }),
            }),
          }),
        }
      }
      if (table === 'company_settings') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  company_name: 'Testfirman',
                  org_number: '199001010000',
                  entity_type: 'enskild_firma',
                  address_line1: 'Testgatan 1',
                  postal_code: '11122',
                  city: 'Stockholm',
                  email: 'test@example.com',
                  ...address,
                },
                error: null,
              }),
            }),
          }),
        }
      }
      if (table === 'companies') {
        // The register's form of the number (lib/company/registered-form.ts): none unless a test sets it.
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: registered
                  ? { org_number: null, legal_entity_type: registered.legalEntityType, snapshot_org_number: registered.orgNumber }
                  : null,
                error: null,
              }),
            }),
          }),
        }
      }
      if (table === 'chart_of_accounts') {
        // select().eq().eq().not().order().range(): the class 3 momskoder.
        const chain = {
          select: (columns: string) => { chartFilters.push(['select', columns]); return chain },
          eq: (column: string, value: unknown) => { chartFilters.push(['eq', column, value]); return chain },
          not: (column: string, op: string, value: unknown) => { chartFilters.push(['not', column, op, value]); return chain },
          order: () => chain,
          range: async () => chartReadError
            ? { data: null, error: chartReadError }
            : { data: chartTreatments, error: null },
        }
        return chain
      }
      if (table === 'fiscal_period_tax_adjustments') {
        return {
          select: () => ({
            eq: () => ({
              eq: async () => ({ data: savedAdjustments, error: null }),
            }),
          }),
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }
}

/** The year's saved tax-adjustment rows the stub answers; none unless a test sets them. */
let savedAdjustments: Array<Record<string, unknown>> = []
/** The kontoplan's class 3 momskoder the stub answers; none unless a test sets them. */
let chartTreatments: Array<{ account_number: string; default_vat_treatment: string }> = []
/** The filters the momskod read was called with, and an error it answers instead of rows. */
let chartFilters: unknown[][] = []
let chartReadError: { message: string; code: string } | null = null
/** The form and number of the company's register snapshot; none unless a test sets them. */
let registered: { legalEntityType: string; orgNumber: string | null } | null = null
beforeEach(() => {
  registered = null
  savedAdjustments = []
  chartTreatments = []
  chartFilters = []
  chartReadError = null
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(generateTrialBalance).mockResolvedValue({
    rows: PRE_CLOSING_ROWS,
    totalDebit: 0,
    totalCredit: 0,
    isBalanced: true,
  })
})

describe('generateNEDeclaration: sida 2 R12-R14 from the tax adjustments', () => {
  // Skatteverket, "Skattemässiga justeringar" (NE-bilagan): R13 takes back
  // representation, föreningsavgifter, böter and the skattekonto's
  // kostnadsränta; R14 takes out its inkomstränta.
  const ADJUSTED_ROWS: TrialBalanceRow[] = [
    ...PRE_CLOSING_ROWS,
    row('6072', 'Representation, ej avdragsgill', 4_000.6),
    row('8423', 'Räntekostnader för skatter och avgifter', 120),
    row('8314', 'Skattefria ränteintäkter', -49),
  ]

  it('adds back representation and kostnadsränta on R13, takes out the inkomstränta on R14, and files both', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: ADJUSTED_ROWS, totalDebit: 0, totalCredit: 0, isBalanced: true })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    // 4 000,60 + 120 kr, öre truncated (hela kronor on the NE-bilaga).
    expect(result.sida2).toEqual({ R12: result.rutor.R11, R13: 4_120, R14: 49 })
    expect(result.sida2Breakdown.R13.items.map((item) => item.accountNumber)).toEqual(['6072', '8423'])
    expect(result.sida2Breakdown.R14.items.map((item) => item.accountNumber)).toEqual(['8314'])
    // The books are read once: the adjustments use R1-R11's own trial balance.
    expect(vi.mocked(generateTrialBalance)).toHaveBeenCalledTimes(1)

    const { blanketterSru } = generateNESRUSubmission(result)
    expect(blanketterSru).toContain('#UPPGIFT 7601 4120')
    expect(blanketterSru).toContain('#UPPGIFT 7700 49')
  })

  it('leaves out an adjustment the owner unticked for the year', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: ADJUSTED_ROWS, totalDebit: 0, totalCredit: 0, isBalanced: true })
    savedAdjustments = [
      { source_key: 'account:6072', adjustment_type: 'non_deductible_expense', source: 'detected', description: '', account_number: '6072', amount: 4_000.6, included: false },
    ]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)
    expect(result.sida2.R13).toBe(120)
  })

  it('has nothing on R13 or R14 for books without such accounts', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)
    expect(result.sida2).toEqual({ R12: result.rutor.R11, R13: 0, R14: 0 })
    const { blanketterSru } = generateNESRUSubmission(result)
    expect(blanketterSru).not.toContain('#UPPGIFT 7601')
    expect(blanketterSru).not.toContain('#UPPGIFT 7700')
  })
})

describe('generateNEDeclaration: R1 and R2 follow the account\'s momskod', () => {
  // An imported chart books momsfri sales on its own 3054, which BAS's number
  // table sends to R1. Its momskod says momsfri, as the momsdeklaration reads it.
  const MIXED_ROWS: TrialBalanceRow[] = [
    row('1930', 'Företagskonto', 67_462.75),
    row('3001', 'Försäljning inom Sverige, 25 % moms', -22_151.39),
    row('3054', 'Försäljning varor, momsfri', -44_106.8),
    row('3520', 'Fakturerade frakter', -1_204.4),
    row('3740', 'Öres- och kronutjämning', -0.16),
  ]

  it('files the momsfri account on R2 and the rest on R1', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: MIXED_ROWS, totalDebit: 0, totalCredit: 0, isBalanced: true })
    chartTreatments = [
      { account_number: '3001', default_vat_treatment: 'standard_25' },
      { account_number: '3054', default_vat_treatment: 'exempt' },
      { account_number: '3520', default_vat_treatment: 'standard_25' },
    ]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    // 22 151,39 + 1 204,40 + 0,16 and 44 106,80, öre truncated.
    expect(result.rutor.R1).toBe(23_355)
    expect(result.rutor.R2).toBe(44_106)
    expect(result.breakdown.R2.accounts.map((a) => a.accountNumber)).toEqual(['3054'])
    expect(result.rutor.R11).toBe(67_461)

    const { blanketterSru } = generateNESRUSubmission(result)
    expect(blanketterSru).toContain('#UPPGIFT 7400 23355')
    expect(blanketterSru).toContain('#UPPGIFT 7401 44106')
  })

  it('reads only this company\'s class 3 accounts that have a momskod', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: MIXED_ROWS, totalDebit: 0, totalCredit: 0, isBalanced: true })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)
    // The map is keyed by account number alone: another company's or another
    // class's momskod on the same number must never reach it.
    expect(chartFilters).toEqual(expect.arrayContaining([
      ['eq', 'company_id', COMPANY_ID],
      ['eq', 'account_class', 3],
      ['not', 'default_vat_treatment', 'is', null],
    ]))
  })

  it('fails instead of reading the momskoder as none when the read fails', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: MIXED_ROWS, totalDebit: 0, totalCredit: 0, isBalanced: true })
    chartReadError = { message: 'connection reset', code: '08006' }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)).rejects.toThrow()
  })

  it('keeps the number\'s ruta for an account without a momskod', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: MIXED_ROWS, totalDebit: 0, totalCredit: 0, isBalanced: true })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)
    expect(result.rutor.R1).toBe(67_462)
    expect(result.rutor.R2).toBe(0)
  })
})

describe('generateNEDeclaration: the number it files under', () => {
  it('reads a number held only on the company row', async () => {
    const stub = makeSupabase()
    const companyRowOnly = {
      from: (table: string) => {
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({ data: { company_name: 'Testfirman', org_number: null, entity_type: 'enskild_firma' }, error: null }),
              }),
            }),
          }
        }
        if (table === 'companies') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { org_number: '800374-0118', entity_type: 'enskild_firma' }, error: null }),
              }),
            }),
          }
        }
        return stub.from(table)
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(companyRowOnly as any, COMPANY_ID, PERIOD_ID)
    expect(result.companyInfo.orgNumber).toBe('800374-0118')
  })
})

describe('generateNEDeclaration: the register names another legal form', () => {
  it('refuses the SRU file of an aktiebolag set up as an enskild firma: it files INK2, not an NE', async () => {
    registered = { legalEntityType: 'Aktiebolag', orgNumber: '5560000000' }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase({ org_number: '556000-0000' }) as any, COMPANY_ID, PERIOD_ID)

    const text =
      'Registret anger företagsformen aktiebolag för organisationsnumret, men företaget är upplagt som enskild firma i Accounted. ' +
      'NE-bilagan här följer reglerna för enskild firma, inte för aktiebolag, så SRU-filen kan inte laddas ner. ' +
      'Kontakta supporten om företagsformen behöver ändras.'
    expect(result.sruBlockers).toEqual([text])
    expect(result.warnings[0]).toBe(text)
    expect(result.registeredForm).toEqual({ text, stops: true })
    expect(() => generateNESRUSubmission(result)).toThrow(NESruBlockedError)
  })

  it("refuses it on the onboarding's snapshot, which carries no number, for an ideell förening's organisationsnummer", async () => {
    registered = { legalEntityType: 'Ideell förening', orgNumber: null }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase({ org_number: '802400-0000' }) as any, COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toEqual([expect.stringContaining('Registret anger företagsformen ideell förening för organisationsnumret')])
  })

  it('says first, without an sruBlocker of its own, that a handelsbolag set up as an enskild firma gets the NE', async () => {
    registered = { legalEntityType: 'Handelsbolag', orgNumber: null }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase({ org_number: '969600-0000' }) as any, COMPANY_ID, PERIOD_ID)

    const text =
      'Registret anger företagsformen handelsbolag för organisationsnumret, men företaget är upplagt som enskild firma i Accounted. ' +
      'Accounted stöder inte handelsbolag ännu. NE-bilagan här följer reglerna för enskild firma, inte för handelsbolag.'
    expect(result.sruBlockers).toEqual([])
    expect(result.warnings[0]).toBe(text)
    expect(result.registeredForm).toEqual({ text, stops: false })
    // The file is refused anyway: an NE is filed on the owner's personnummer.
    expect(() => generateNESRUSubmission(result)).toThrow(FilingIdentityError)
  })

  it.each<[string, { legalEntityType: string; orgNumber: string | null } | null, string | undefined]>([
    // The register writes an enskild firma's number as its 16-digit registration.
    ['an enskild näringsidkare', { legalEntityType: 'Enskild näringsidkare', orgNumber: '199001012385' + '0001' }, '19900101-2385'],
    ['an aktiebolag under another organisationsnummer', { legalEntityType: 'Aktiebolag', orgNumber: '5560000001' }, '556000-0000'],
    ['an ideell förening under another organisationsnummer, in a snapshot that names it', { legalEntityType: 'Ideell förening', orgNumber: '8024000001' }, '802400-0000'],
    ['nothing', null, undefined],
  ])('names nothing when the register names %s', async (_what, snapshot, orgNumber) => {
    registered = snapshot
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase(orgNumber ? { org_number: orgNumber } : undefined) as any, COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toEqual([])
    expect(result.warnings.some((w) => w.startsWith('Registret anger'))).toBe(false)
    expect(result.registeredForm).toBeNull()
  })
})

describe('generateNEDeclaration: closed fiscal year', () => {
  it('requests the pre-closing trial balance', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(vi.mocked(generateTrialBalance)).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      PERIOD_ID,
      { closingEntry: 'exclude-final' },
    )
  })

  it('reports the year the resultatavslut would have zeroed', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R1).toBe(400_000)
    expect(result.rutor.R6).toBe(150_000)
    expect(result.rutor.R11).toBe(250_000)
    expect(result.warnings.some((w) => w.includes('Inga bokförda intäkter'))).toBe(false)
  })
})

describe('generateNEDeclaration: R11 equals the booked result', () => {
  it('maps 6991, 7960 and 8210 so R11 equals the booked result', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('1930', 'Företagskonto', 300_000),
        row('3001', 'Försäljning', -400_000),
        row('6991', 'Övriga externa kostnader, avdragsgilla', 50_000),
        row('7960', 'Valutakursförluster', 2_000),
        row('8210', 'Utdelningar på andelar i andra företag', -1_500),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R6).toBe(50_000)
    expect(result.rutor.R8).toBe(2_000)
    expect(result.rutor.R4).toBe(1_500)
    expect(result.rutor.R11).toBe(349_500)
    expect(result.bookedResult).toBe(349_500)
    expect(result.sruBlockers).toEqual([])
    expect(() => generateNESRUSubmission(result)).not.toThrow()
  })

  it('names an account without a ruta and refuses the SRU file', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('5010', 'Lokalhyra', 100_000),
        row('8470', 'Egen räntepost', 2_500),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R11).toBe(300_000)
    expect(result.bookedResult).toBe(297_500)
    expect(result.sruBlockers).toHaveLength(1)
    expect(result.sruBlockers[0]).toContain('8470 Egen räntepost')
    expect(result.sruBlockers[0]).toContain('SRU-filen kan inte laddas ner')
    expect(result.warnings).toContain(result.sruBlockers[0])
    expect(() => generateNESRUSubmission(result)).toThrow(/8470/)
  })

  it('leaves INFO.SRU out for a firm without postort instead of writing a placeholder, and still gives the file', async () => {
    // The NE is imported in the e-tjänst Inkomstdeklaration 1 from
    // BLANKETTER.SRU alone (#4774), so the address does not refuse it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase({ postal_code: '11122', city: null }) as any, COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toEqual([])
    expect(result.warnings).toContainEqual(expect.stringContaining('Företagsuppgifterna saknar postort. INFO.SRU lämnas därför utanför ZIP-filen.'))
    const submission = generateNESRUSubmission(result)
    expect(submission.infoSru).toBeNull()
    expect(submission.blanketterSru).toContain('#BLANKETT NE-')
  })

  it('refuses even when unmapped accounts cancel out, since the rutor still miss them', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('7750', 'Egen kostnad', 1_000),
        row('8470', 'Egen intäkt', -1_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R11).toBe(result.bookedResult)
    expect(result.sruBlockers[0]).toMatch(/^Kontona 7750 Egen kostnad .*8470 Egen intäkt/)
    expect(result.sruBlockers[0]).not.toContain('R11 blir')
  })

  it('truncates öre toward zero in every ruta (the NE-bilaga takes hela kronor), not to the nearest krona', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -100_000.75),
        row('5010', 'Lokalhyra', 20_000.5),
        // Återföring av nedskrivning: a credit on a cost ruta makes R9 negative.
        row('7770', 'Återföring av nedskrivningar av byggnader', -1_000.6),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    // Rounded, these would be 100 001, 20 001 and -1 001.
    expect(result.rutor.R1).toBe(100_000)
    expect(result.rutor.R6).toBe(20_000)
    expect(result.rutor.R9).toBe(-1_000)
    expect(result.breakdown.R1.accounts[0].amount).toBe(100_000)
    expect(result.rutor.R11).toBe(81_000)
    expect(result.bookedResult).toBe(81_000.85)
    expect(result.sruBlockers).toEqual([])
    expect(generateNESRUSubmission(result).blanketterSru).toContain('#UPPGIFT 7400 100000\r\n')
  })

  it('does not block on the öre truncation of the rutor', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -100_000.4),
        row('3004', 'Momsfri försäljning', -10_000.4),
        row('5010', 'Lokalhyra', 20_000.6),
        row('6110', 'Kontorsmateriel', 1_000.6),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    // R1 100 000 + R2 10 000 - R6 21 001 (21 001,20) = 88 999; booked 88 999,60.
    expect(result.rutor.R11).toBe(88_999)
    expect(result.bookedResult).toBe(88_999.6)
    expect(result.resultWithOre).toBe(88_999.6)
    expect(result.sruBlockers).toEqual([])
  })

  it('warns by name about 88xx bokslutsdispositioner but keeps them in their ruta', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('8853', 'Förändring av överavskrivningar, maskiner respektive inventarier', 5_000),
        row('8860', 'Förändring av ersättningsfond', 10_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R8).toBe(10_000)
    expect(result.rutor.R10).toBe(5_000)
    expect(result.rutor.R11).toBe(385_000)
    expect(result.sruBlockers).toEqual([])
    expect(result.warnings.filter((w) => w.includes('bokslutsdispositioner som en enskild firma'))).toHaveLength(2)
    expect(result.warnings.some((w) => w.startsWith('Konto 8860 Förändring av ersättningsfond'))).toBe(true)
  })

  it('refuses the SRU file for a booked skatt (89xx), which is the owner\'s private tax', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('8910', 'Skatt som belastar årets resultat', 5_000),
        row('8980', 'Övriga skatter', 1_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    // Still in R8, so R11 is the booked result: only the file is refused.
    expect(result.rutor.R8).toBe(6_000)
    expect(result.rutor.R11).toBe(394_000)
    expect(result.bookedResult).toBe(394_000)
    expect(result.sruBlockers).toHaveLength(1)
    expect(result.sruBlockers[0]).toMatch(/^Kontona 8910 Skatt som belastar årets resultat .*8980 Övriga skatter .*bokför skatt som en kostnad/)
    expect(result.sruBlockers[0]).toContain('eget uttag (2013)')
    expect(result.warnings[0]).toBe(result.sruBlockers[0])
    expect(result.warnings.filter((w) => w.includes('8910'))).toHaveLength(1)
    expect(() => generateNESRUSubmission(result)).toThrow(NESruBlockedError)
  })

  it('refuses the SRU file for koncernbidrag (882x-884x), which NE_EJ_K1 gives no ruta', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('8820', 'Mottagna koncernbidrag', -50_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R4).toBe(0)
    expect(result.rutor.R11).toBe(400_000)
    expect(result.bookedResult).toBe(450_000)
    expect(result.sruBlockers).toHaveLength(1)
    expect(result.sruBlockers[0]).toMatch(/^Konto 8820 Mottagna koncernbidrag .*hör inte till någon ruta/)
    expect(() => generateNESRUSubmission(result)).toThrow(/8820/)
  })

  it('refuses the SRU file for a booked periodiseringsfond, which an enskild firma claims only on the NE', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('8811', 'Avsättning till periodiseringsfond', 100_000),
        row('8860', 'Förändring av ersättningsfond', 10_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    // Still in its BAS ruta, so R11 is the booked result: only the file is refused.
    expect(result.rutor.R8).toBe(110_000)
    expect(result.rutor.R11).toBe(290_000)
    expect(result.bookedResult).toBe(290_000)
    expect(result.sruBlockers).toHaveLength(1)
    expect(result.sruBlockers[0]).toMatch(/^Konto 8811 Avsättning till periodiseringsfond .*bokför en periodiseringsfond/)
    expect(result.warnings[0]).toBe(result.sruBlockers[0])
    // Ersättningsfond is booked by an enskild firma too: a warning, never a blocker.
    expect(result.warnings.some((w) => w.startsWith('Konto 8860'))).toBe(true)
    expect(result.warnings.filter((w) => w.startsWith('Konto 8811'))).toHaveLength(1)
    expect(() => generateNESRUSubmission(result)).toThrow(NESruBlockedError)
  })

  it('refuses the SRU file for class 9 off zero, which no ruta takes, and not at zero', async () => {
    const declaration = async (motkonto: number) => {
      vi.mocked(generateTrialBalance).mockResolvedValue({
        rows: [
          row('3001', 'Försäljning', -400_000),
          row('5010', 'Lokalhyra', 100_000),
          row('9010', 'Maskintid', 700),
          row('9091', 'Motkonto maskintid', motkonto),
        ],
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)
    }

    const offZero = await declaration(-450)
    // R11 and the booked result agree without it, so nothing else says it.
    expect(offZero.rutor.R11).toBe(offZero.bookedResult)
    expect(offZero.sruBlockers).toHaveLength(1)
    expect(offZero.sruBlockers[0]).toMatch(/^Kontona 9010 Maskintid \(700,00\skr\), 9091 Motkonto maskintid \(\u2212450,00\skr\) i klass 9 kommer inte med/)
    expect(offZero.warnings[0]).toBe(offZero.sruBlockers[0])
    expect(() => generateNESRUSubmission(offZero)).toThrow(NESruBlockedError)

    expect((await declaration(-700)).sruBlockers).toEqual([])
    // Whole kronor: the 2 kr the books may be apart in the INK2 and the INK3 too.
    expect((await declaration(-698)).sruBlockers).toEqual([])
    expect((await declaration(-697.99)).sruBlockers).toHaveLength(1)
  })

  it('leaves 899x out of both R11 and the booked result', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('3001', 'Försäljning', -400_000),
        row('8999', 'Årets resultat', 400_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await generateNEDeclaration(makeSupabase() as any, COMPANY_ID, PERIOD_ID)

    expect(result.rutor.R11).toBe(400_000)
    expect(result.bookedResult).toBe(400_000)
    expect(result.sruBlockers).toEqual([])
  })
})

describe('generateNEDeclaration: balansräkning (B1-B16)', () => {
  it('reads B1-B16 off the same books, B10 as tillgångar - skulder', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        row('1220', 'Inventarier', 30_000),
        row('1930', 'Företagskonto', 120_000),
        row('2010', 'Eget kapital', -90_000),
        row('2440', 'Leverantörsskulder', -10_000),
        row('2611', 'Utgående moms', -20_000),
        row('3001', 'Försäljning', -200_000),
        row('5010', 'Lokalhyra', 170_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })

    const result = await generateNEDeclaration(makeSupabase() as never, COMPANY_ID, PERIOD_ID)

    // The file declares a förenklat årsbokslut, so the momsskuld is B14 (SKV 282).
    expect(result.balans).toMatchObject({ B4: 30_000, B9: 120_000, B14: 20_000, B15: 10_000, B16: 0, B10: 120_000 })
    expect(result.rutor.R11).toBe(30_000)
    expect(result.warnings.join(' ')).not.toMatch(/balansräkning/)
    const sru = generateNESRUSubmission(result).blanketterSru
    expect(sru).toContain('#UPPGIFT 7300 120000')
    expect(sru).toContain('#UPPGIFT 7600 30000')
    expect(sru).toContain('#UPPGIFT 7381 20000')
  })

  it('warns by name about a balance account the table leaves out', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [row('1930', 'Företagskonto', 10_000), row('2510', 'Skatteskulder', -2_000), row('2010', 'Eget kapital', -8_000)],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })

    const result = await generateNEDeclaration(makeSupabase() as never, COMPANY_ID, PERIOD_ID)

    const warning = result.warnings.find((w) => w.includes('Konto 2510 Skatteskulder'))
    expect(warning).toBeDefined()
    expect(warning).not.toMatch(/ska vara tom/)
    expect(warning).toContain('B14 Skatteskulder tar skulder för moms, punktskatt, arbetsgivaravgifter och personalskatt')
    expect(result.sruBlockers).toEqual([])
  })
})
