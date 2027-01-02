/**
 * Integration tests for generateINK2Declaration.
 *
 * These cover the state the engine is actually used in: a CLOSED fiscal year.
 * INK2 is filed after bokslut, so the resultatavslut has already zeroed every
 * P&L account against 2099. The engine previously summed journal entries raw,
 * which made the whole resultaträkning collapse to zero (and INK2S with it)
 * while the balance sheet still tied out, so nothing warned. The old test file
 * only exercised the mapping table, never a closed period.
 *
 * The trial balance is mocked so the fixture can plant deterministic balances:
 * the pre-closing view feeds the income statement, the closed view the balance
 * sheet.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', () => ({
  // INK2S 4.9 (lib/bokslut/assets/building-tax-service): no buildings here.
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
  // INK2S 4.17 and 4.18: no buildings or markanläggningar either.
  loadAccumulatedTaxDeductions: vi.fn(async () => ({
    buildings: { amount: 0, assets: [], withoutPlan: [] },
    landImprovements: { amount: 0, assets: [], withoutPlan: [] },
  })),
  loadTaxAdjustmentSnapshot: vi.fn(),
  MEMBERSHIP_FEE_ACCOUNT: '3901',
}))

// INK2S 4.7: the sales are read from journal lines, planted per test here.
vi.mock('../share-sales', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../share-sales')>()
  return {
    ...actual,
    loadBookedShareSales: vi.fn(async () => actual.NO_BOOKED_SHARE_SALES),
    loadShareLossBroughtForward: vi.fn(async () => 0),
  }
})

// Read for the moves between fond accounts only when another year's fond was credited.
vi.mock('@/lib/bookkeeping/entry-lines', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/entry-lines')>()
  return { ...actual, fetchEntryLines: vi.fn(async () => []) }
})
vi.mock('../prior-year-deficit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../prior-year-deficit')>()
  return { ...actual, priorYearDeficit: vi.fn(actual.priorYearDeficit) }
})

import { generateINK2Declaration } from '../ink2-engine'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { buildSIEAccountRows } from '@/lib/import/account-sync'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { priorYearDeficit } from '../prior-year-deficit'
import { loadBookedShareSales, loadShareLossBroughtForward, NO_BOOKED_SHARE_SALES, taxedSalesBasis } from '../share-sales'
import { generateSRUSubmission } from '../sru-generator'
import { validateInk2BlanketterSru } from '@/tests/sru-validators'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { loadAccumulatedTaxDeductions, loadBuildingTaxAdjustment, loadTaxAdjustmentSnapshot } from '@/lib/bokslut/tax-provision/tax-adjustment-service'
import type { TrialBalanceRow } from '@/types'
import type { INK2Declaration } from '../types'
import { Ink2SruBlockedError } from '../sru-generator'
import { verifikat } from '@/lib/reports/__tests__/closed-year-fixture'
import type { EquityVerifikat } from '@/lib/reports/result-in-equity'

const COMPANY_ID = 'company-1'
const PERIOD_ID = 'period-1'

/** The texts with ordinary spaces where an amount has no-break ones. */
const plain = (texts: string[]) => texts.map((text) => text.replace(/\u00a0/g, ' '))
const CLOSING_ENTRY_ID = 'closing-entry-1'

/** Build a trial balance row from a debit-positive balance. */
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

/**
 * Synthetic AB, first fiscal year, closed.
 *
 * Rörelseresultat      700 000 − 100 000        = 600 000
 * Finansiella poster     5 000 −   3 000        =   2 000
 * Efter finansiella                             = 602 000
 * Periodiseringsfond                  −100 000  = 502 000
 * Skatt                                −60 000  = 442 000
 *
 * 1630 carries a credit (skatteskuld presented as a negative fordran) and
 * 2641 a debit (momsfordran presented as a negative skuld): both must be
 * reclassified by sign.
 */
const PRE_CLOSING_ROWS: TrialBalanceRow[] = [
  row('1630', 'Avräkning skatter och avgifter', -20_000),
  row('1930', 'Företagskonto', 610_000),
  row('2081', 'Aktiekapital', -25_000),
  row('2099', 'Årets resultat', 0),
  row('2125', 'Periodiseringsfond', -100_000),
  row('2440', 'Leverantörsskulder', -15_000),
  row('2512', 'Beräknad inkomstskatt', -60_000),
  row('2518', 'Betald F-skatt', 50_000),
  row('2641', 'Debiterad ingående moms', 2_000),
  row('3001', 'Försäljning', -700_000),
  row('5010', 'Lokalhyra', 100_000),
  row('8311', 'Ränteintäkter', -5_000),
  row('8410', 'Räntekostnader', 3_000),
  row('8811', 'Avsättning till periodiseringsfond', 100_000),
  row('8910', 'Skatt på årets resultat', 60_000),
]

/** Same year after the resultatavslut: P&L zeroed, 2099 carries the result. */
const CLOSED_ROWS: TrialBalanceRow[] = PRE_CLOSING_ROWS.map((r) => {
  if (r.account_number === '2099') return row('2099', 'Årets resultat', -442_000)
  if (Number(r.account_number[0]) >= 3) return row(r.account_number, r.account_name, 0)
  return r
})

/** A verifikat from its balances, debit positive per account, on the last day of the year. */
type Verifikat = Record<string, number>
/** The same on another day. */
type DatedVerifikat = [Verifikat, { entry_date: string }]

/** What result_closing_entry_ids answers with: result accounts against 2099 alone, on the last day. */
function isResultTransfer({ entry_date, lines }: EquityVerifikat): boolean {
  const on2099 = lines.filter((line) => line.account_number === '2099').length
  const onResult = lines.filter((line) => /^[3-8]/.test(line.account_number)).length
  return entry_date === '2025-12-31' && on2099 > 0 && onResult > 0 && on2099 + onResult === lines.length
}

/** The resultatavslut between the two: every result account against 2099. */
const RESULTATAVSLUT: Verifikat = {
  ...Object.fromEntries(
    PRE_CLOSING_ROWS.filter((r) => r.account_number >= '3').map((r) => [r.account_number, r.closing_credit - r.closing_debit]),
  ),
  '2099': -442_000,
}

interface SupabaseStub {
  from: (table: string) => unknown
  rpc: (name: string, args: { p_accounts: string[] }) => Promise<unknown>
}

function makeSupabase(options?: {
  closingEntryId?: string | null
  closingEntryStatus?: string
  isClosed?: boolean
  periodStart?: string
  periodEnd?: string
  accountSruCodes?: Record<string, string | null>
  address?: { postal_code: string | null; city: string | null }
  /** INK2 inputs saved for the period; by default both upplysningar answered nej. */
  fieldValues?: Record<string, unknown> | null
  /** The basis a figure in fieldValues was confirmed for. */
  confirmedAgainst?: Record<string, string>
  /** Answers per share sale saved for the period (INK2S 4.7). */
  shareSales?: Record<string, string>
  entityType?: string
  /** The year's verifikat on eget kapital: what the resultatavslut moved where. Null in a database that cannot list them. */
  verifikat?: Array<Verifikat | DatedVerifikat> | null
  /** The register's form and the number its snapshot describes (companies.tic_snapshot). */
  registered?: { legalEntityType: string; orgNumber: string | null }
}): SupabaseStub {
  const closingEntryId =
    options?.closingEntryId === undefined ? CLOSING_ENTRY_ID : options.closingEntryId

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
                    name: 'Räkenskapsår 1',
                    period_start: options?.periodStart ?? '2025-01-01',
                    period_end: options?.periodEnd ?? '2025-12-31',
                    is_closed: options?.isClosed ?? true,
                    closing_entry_id: closingEntryId,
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
                  company_name: 'Testbolaget AB',
                  org_number: '5560000000',
                  entity_type: options?.entityType ?? 'aktiebolag',
                  address_line1: 'Testgatan 1',
                  postal_code: '11122',
                  city: 'Stockholm',
                  email: 'test@example.com',
                  ...options?.address,
                },
                error: null,
              }),
            }),
          }),
        }
      }
      if (table === 'companies') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  org_number: '5560000000',
                  legal_entity_type: options?.registered?.legalEntityType ?? null,
                  snapshot_org_number: options?.registered?.orgNumber ?? null,
                },
                error: null,
              }),
            }),
          }),
        }
      }
      if (table === 'chart_of_accounts') {
        const data = Object.entries(options?.accountSruCodes ?? {}).map(
          ([account_number, sru_code]) => ({ account_number, sru_code }),
        )
        return {
          select: () => ({
            eq: () => ({
              order: () => ({
                range: async () => ({ data, error: null }),
              }),
            }),
          }),
        }
      }
      if (table === 'ink2_declaration_inputs') {
        const data = options?.fieldValues === null
          ? null
          : {
              field_values: options?.fieldValues ?? { '8041': true, '8045': true },
              confirmed_against: options?.confirmedAgainst ?? {},
              share_sales: options?.shareSales ?? {},
            }
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data, error: null }),
              }),
            }),
          }),
        }
      }
      if (table === 'journal_entries') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: closingEntryId
                    ? { status: options?.closingEntryStatus ?? 'posted' }
                    : null,
                  error: null,
                }),
              }),
            }),
          }),
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
    rpc: async (name, { p_accounts }) => {
      const entries = (options?.verifikat ?? [RESULTATAVSLUT]).map((entry, i) => {
        const [balances, head] = Array.isArray(entry) ? entry : [entry]
        return verifikat(balances, { ...head, id: `entry-${i}` })
      })
      if (name === 'result_closing_entry_ids') return { data: entries.filter(isResultTransfer).map(({ id }) => id), error: null }
      if (name !== 'get_entries_with_account_lines') throw new Error(`unexpected rpc ${name}`)
      if (options?.verifikat === null) return { data: null, error: { code: 'PGRST202', message: `no ${name}` } }
      return { data: entries.filter(({ lines }) => lines.some((line) => p_accounts.includes(line.account_number))), error: null }
    },
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const anySupabase = (stub: Pick<SupabaseStub, 'from'>) => stub as any

/**
 * The SRU file of a declaration whose fields a test pins. The fixtures here
 * change one figure at a time without rebalancing the books, so the file's
 * gate (sruBlockers: an untied balance sheet, a result not on 2099) would
 * refuse most of them; the gate itself is pinned in its own describe below.
 */
function sruOf(declaration: INK2Declaration) {
  return generateSRUSubmission({ ...declaration, sruBlockers: [] })
}

function stubTrialBalances(closed: TrialBalanceRow[], preClosing: TrialBalanceRow[]) {
  vi.mocked(generateTrialBalance).mockImplementation(
    async (_supabase, _companyId, _periodId, opts) => ({
      rows: opts.closingEntry === 'exclude-final' ? preClosing : closed,
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
    nonDeductibleExpenses: 4_000,
    nonTaxableIncome: 0,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any)
  stubTrialBalances(CLOSED_ROWS, PRE_CLOSING_ROWS)
})

describe('generateINK2Declaration: saved account SRU codes', () => {
  it('maps custom accounts 1398 and 1399 to their saved SRU 7235', async () => {
    const extraRows = [
      row('1398', 'Kapitalförsäkring 1', 250_000),
      row('1399', 'Kapitalförsäkring 2', 150_000),
      row('2899', 'Övriga skulder', -400_000),
    ]
    stubTrialBalances(
      [...CLOSED_ROWS, ...extraRows],
      [...PRE_CLOSING_ROWS, ...extraRows],
    )

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ accountSruCodes: { '1398': '7235', '1399': '7235' } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7235']).toBe(400_000)
    expect(result.breakdown['7235'].accounts).toEqual([
      { accountNumber: '1398', accountName: 'Kapitalförsäkring 1', amount: 250_000 },
      { accountNumber: '1399', accountName: 'Kapitalförsäkring 2', amount: 150_000 },
    ])
    expect(result.warnings.some((w) => w.includes('1398') || w.includes('1399'))).toBe(false)
    expect(result.totals.totalAssets).toBe(1_012_000)
    expect(result.totals.totalEquityLiabilities).toBe(1_012_000)
  })

  it('lists an account no field takes with the fields to choose between, and files it on the one saved', async () => {
    const extraRows = [row('1601', 'Fordran kortutgivare', 50_000), row('2899', 'Övriga skulder', -50_000)]
    stubTrialBalances([...CLOSED_ROWS, ...extraRows], [...PRE_CLOSING_ROWS, ...extraRows])

    const before = await generateINK2Declaration(anySupabase(makeSupabase({ accountSruCodes: { '1601': null } })), COMPANY_ID, PERIOD_ID)

    expect(before.unmappedAccounts).toEqual([
      { accountNumber: '1601', accountName: 'Fordran kortutgivare', balance: 50_000, inChart: true, choices: ['7252', '7261', '7262'], suggested: '7261' },
    ])
    expect(before.sruBlockers).toContainEqual(expect.stringContaining('Konto 1601 (Fordran kortutgivare) kunde inte kopplas'))

    const after = await generateINK2Declaration(anySupabase(makeSupabase({ accountSruCodes: { '1601': '7261' } })), COMPANY_ID, PERIOD_ID)

    expect(after.unmappedAccounts).toEqual([])
    expect(after.breakdown['7261'].accounts).toContainEqual({ accountNumber: '1601', accountName: 'Fordran kortutgivare', amount: 50_000 })
    expect(after.sruBlockers).toEqual([])
  })

  it('offers no field for an account the chart lacks, and says to rebook one only a BAS range can put on the form', async () => {
    const extraRows = [row('1601', 'Fordran', 1_000), row('2141', 'Periodiseringsfond 2021', -1_500), row('16011', 'Fordran del', 500)]
    stubTrialBalances([...CLOSED_ROWS, ...extraRows], [...PRE_CLOSING_ROWS, ...extraRows])

    const result = await generateINK2Declaration(anySupabase(makeSupabase({ accountSruCodes: { '2141': null } })), COMPANY_ID, PERIOD_ID)

    expect(result.unmappedAccounts).toEqual([
      { accountNumber: '1601', accountName: 'Fordran', balance: 1_000, inChart: false, choices: ['7252', '7261', '7262'], suggested: '7261' },
      { accountNumber: '2141', accountName: 'Periodiseringsfond 2021', balance: -1_500, inChart: true, choices: [], suggested: null },
      { accountNumber: '16011', accountName: 'Fordran del', balance: 500, inChart: false, choices: [], suggested: null },
    ])
    expect(result.sruBlockers).toEqual([
      'Konto 1601 (Fordran) kunde inte kopplas till ett SRU-fält. Ange kontots SRU-kod under Kontoplan, eller bokför om beloppet till ett BAS-konto med SRU-kod, så kommer beloppet med i deklarationen.',
      // A code typed for it would put a periodiseringsfond on 7321 that INK2S 4.6a never reads.
      'Konto 2141 (Periodiseringsfond 2021) kunde inte kopplas till ett SRU-fält. Bokför om beloppet till ett BAS-konto med SRU-kod, så kommer beloppet med i deklarationen.',
      // A sub-account the card cannot offer may still get its code in Kontoplan.
      'Konto 16011 (Fordran del) kunde inte kopplas till ett SRU-fält. Ange kontots SRU-kod under Kontoplan, eller bokför om beloppet till ett BAS-konto med SRU-kod, så kommer beloppet med i deklarationen.',
    ])
  })

  it('still warns when a custom account has an unknown SRU code', async () => {
    const extraRows = [row('1398', 'Kapitalförsäkring', 250_000)]
    stubTrialBalances(
      [...CLOSED_ROWS, ...extraRows],
      [...PRE_CLOSING_ROWS, ...extraRows],
    )

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ accountSruCodes: { '1398': '9999' } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7235']).toBe(0)
    expect(result.warnings.some((w) => w.includes('1398') && w.includes('kunde inte kopplas'))).toBe(true)
  })

  // A previous system's observation account, imported before class 9 went to 2999.
  const OBSERVATION = [row('9999', 'Observationskonto', 500), row('2890', 'Övriga kortfristiga skulder', -500)]

  it('names a class 9 account that holds what the balance sheet lacks, and stops the file on it', async () => {
    stubTrialBalances([...CLOSED_ROWS, ...OBSERVATION], [...PRE_CLOSING_ROWS, ...OBSERVATION])

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(plain(result.sruBlockers)).toContainEqual(
      'Konto 9999 Observationskonto (500,00 kr) i klass 9 kommer inte med i deklarationen, så den stämmer inte med bokföringen. Klass 9 är för intern redovisning: bokför om beloppet till det konto där det hör hemma.',
    )
  })

  it('names it also when the previous system closed it with the result, so the closed books hold nothing on it', async () => {
    const machineTime = [row('9010', 'Maskintid', 500)]
    stubTrialBalances([...CLOSED_ROWS, row('9010', 'Maskintid', 0)], [...PRE_CLOSING_ROWS, ...machineTime])

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(plain(result.sruBlockers)).toContainEqual(expect.stringMatching(/^Konto 9010 Maskintid \(500,00 kr\) i klass 9 kommer inte med i deklarationen/))
  })

  it.each<[string, TrialBalanceRow[], Record<string, string>]>([
    ['class 9 accounts that net to zero', [row('9010', 'Kalkylerade kostnader', 300), row('9090', 'Motkonto kalkyl', -300)], {}],
    ['a class 9 account the company gave an SRU code', OBSERVATION, { '9999': '7369' }],
  ])('names nothing for %s', async (_what, extraRows, accountSruCodes) => {
    stubTrialBalances([...CLOSED_ROWS, ...extraRows], [...PRE_CLOSING_ROWS, ...extraRows])

    const result = await generateINK2Declaration(anySupabase(makeSupabase({ accountSruCodes })), COMPANY_ID, PERIOD_ID)

    expect(result.warnings.some((w) => /klass 9|inte i balans/.test(w))).toBe(false)
    expect(result.sruBlockers).toEqual([])
  })

  it('files an account outside BAS that an SIE import created on the field the file named, and makes the file', async () => {
    const parsed = parseSIEFile(['#FLAGGA 0', '#SIETYP 4', '#RAR 0 20250101 20251231',
      '#KONTO 1400 "Lager"', '#SRU 1400 7241'].join('\n'))
    const [created] = buildSIEAccountRows(COMPANY_ID, 'user-1', [{ sourceAccount: '1400', sourceName: 'Lager',
      targetAccount: '1400', targetName: 'Lager', confidence: 1, matchType: 'exact', isOverride: false }],
    { accounts: parsed.accounts, entityType: 'aktiebolag' })
    const extraRows = [row('1400', 'Lager', 80_000), row('2899', 'Övriga skulder', -80_000)]
    stubTrialBalances([...CLOSED_ROWS, ...extraRows], [...PRE_CLOSING_ROWS, ...extraRows])

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ accountSruCodes: { '1400': created.sru_code } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7241']).toBe(80_000)
    expect(result.warnings.some((w) => w.includes('kunde inte kopplas'))).toBe(false)
    expect(result.sruBlockers).toEqual([])
  })
})

describe('generateINK2Declaration: the number it files under', () => {
  it('reads a number held only on the company row', async () => {
    const stub = makeSupabase()
    const companyRowOnly = {
      from: (table: string) => {
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({ data: { company_name: 'Testbolaget AB', org_number: null, entity_type: 'aktiebolag' }, error: null }),
              }),
            }),
          }
        }
        if (table === 'companies') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { org_number: '556677-8899', entity_type: 'aktiebolag' }, error: null }),
              }),
            }),
          }
        }
        return stub.from(table)
      },
    } as unknown as SupabaseStub
    const result = await generateINK2Declaration(anySupabase(companyRowOnly), COMPANY_ID, PERIOD_ID)
    expect(result.companyInfo.orgNumber).toBe('556677-8899')
  })
})

describe('generateINK2Declaration: the register names another legal form', () => {
  it('stops the file for an ideell förening set up as an aktiebolag, and says so first', async () => {
    stubTrialBalances(CLOSED_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ registered: { legalEntityType: 'Ideell förening', orgNumber: '556000-0000' } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    const text =
      'Registret anger företagsformen ideell förening för organisationsnumret, men företaget är upplagt som aktiebolag i Accounted. ' +
      'Deklarationen här följer reglerna för aktiebolag, inte för ideell förening, ' +
      'så SRU-filen skapas inte och deklarationen kan inte skickas till Skatteverket. ' +
      'Kontakta supporten om företagsformen behöver ändras.'
    expect(result.warnings[0]).toBe(text)
    expect(result.sruBlockers).toEqual([text])
  })

  it("stops the file on the onboarding's snapshot, which carries no number", async () => {
    stubTrialBalances(CLOSED_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ registered: { legalEntityType: 'Ideell förening', orgNumber: null } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.sruBlockers).toEqual([expect.stringContaining('Registret anger företagsformen ideell förening för organisationsnumret')])
    expect(result.warnings[0]).toBe(result.sruBlockers[0])
  })

  it('says first, without stopping the file, that a handelsbolag going on as an aktiebolag gets the aktiebolag INK2', async () => {
    stubTrialBalances(CLOSED_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ registered: { legalEntityType: 'Handelsbolag', orgNumber: null } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.warnings[0]).toBe(
      'Registret anger företagsformen handelsbolag för organisationsnumret, men företaget är upplagt som aktiebolag i Accounted. ' +
        'Accounted stöder inte handelsbolag ännu. Deklarationen här följer reglerna för aktiebolag, inte för handelsbolag.',
    )
    expect(result.sruBlockers).toEqual([])
  })

  it.each<[string, { legalEntityType: string; orgNumber: string | null } | undefined]>([
    ['an aktiebolag', { legalEntityType: 'Aktiebolag', orgNumber: '5560000000' }],
    ['an ekonomisk förening, which files INK2 too', { legalEntityType: 'Ekonomisk förening', orgNumber: '5560000000' }],
    ['an aktiebolag in a snapshot without a number', { legalEntityType: 'Aktiebolag', orgNumber: null }],
    ['an enskild firma, whose number is no organisationsnummer', { legalEntityType: 'Enskild näringsidkare', orgNumber: null }],
    ['an ideell förening in a snapshot of another number', { legalEntityType: 'Ideell förening', orgNumber: '9696000000' }],
    ['no snapshot', undefined],
  ])('names nothing when the register names %s', async (_what, registered) => {
    stubTrialBalances(CLOSED_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(anySupabase(makeSupabase({ registered })), COMPANY_ID, PERIOD_ID)

    expect(result.warnings.some((w) => w.startsWith('Registret anger'))).toBe(false)
    expect(result.sruBlockers).toEqual([])
  })
})

describe('generateINK2Declaration: closed fiscal year', () => {
  it('reads the income statement from the pre-closing books', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // The regression: every one of these was 0 when the resultatavslut was
    // summed into the P&L accounts.
    expect(result.ink2r['7410']).toBe(700_000)
    expect(result.ink2r['7513']).toBe(100_000)
    expect(result.ink2r['7417']).toBe(5_000)
    expect(result.ink2r['7522']).toBe(3_000)
    expect(result.ink2r['7525']).toBe(100_000)
    expect(result.ink2r['7528']).toBe(60_000)
    expect(result.ink2r['7450']).toBe(442_000)
    expect(result.ink2r['7550']).toBe(0)
  })

  it('files a negative net on a plus/minus row in the minus-box field (7510), never as a negative 7411', async () => {
    // Lager minskade med 50 000: a debit on 4990 is a cost. The official BAS
    // kopplingstabell puts the net on 7411 when positive and on 7510 when
    // negative; the form has a box for each.
    const closed = [...CLOSED_ROWS, row('4990', 'Förändring av lager', 50_000)]
    const preClosing = [...PRE_CLOSING_ROWS, row('4990', 'Förändring av lager', 50_000)]
    stubTrialBalances(closed, preClosing)
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7411']).toBe(0)
    expect(result.ink2r['7510']).toBe(50_000)
    expect(result.breakdown['7510'].accounts.map((a) => a.accountNumber)).toEqual(['4990'])
    expect(result.breakdown['7411'].accounts).toEqual([])
    expect(result.totals.operatingResult).toBe(550_000)
    expect(result.totals.aretsResultat).toBe(392_000)
  })

  it('computes the result subtotals', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.totals.operatingResult).toBe(600_000)
    expect(result.totals.aretsResultat).toBe(442_000)
  })

  it('reads the balance sheet from the closed books so 7302 carries the result', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7302']).toBe(442_000)
    expect(result.ink2r['7301']).toBe(25_000)
    expect(result.ink2r['7321']).toBe(100_000)
  })

  it('does not double-count årets resultat in equity', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // 2099 already holds 442 000. Adding resultAfterFinancial on top would
    // report 1 054 000 and raise a bogus imbalance warning.
    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(result.totals.totalAssets).toBe(612_000)
    expect(result.warnings.some((w) => w.includes('inte i balans'))).toBe(false)
  })

  it('derives INK2S from the restored result', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2s['7650']).toBe(442_000)
    expect(result.ink2s['7750']).toBe(0)
    expect(result.ink2s['7651']).toBe(60_000)
    expect(result.ink2s['7653']).toBe(4_000)
    // 442 000 + 60 000 + 4 000
    expect(result.ink2s['7670']).toBe(506_000)
    expect(result.ink2s['7770']).toBe(0)
    expect(result.ink2['7104']).toBe(506_000)
  })

  it('does not re-add the periodiseringsfond, which is already in the result', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // 7525 appears on INK2R as a bokslutsdisposition but must not inflate the
    // taxable result: it already reduced årets resultat.
    expect(result.ink2r['7525']).toBe(100_000)
    expect(result.ink2s['7670']).toBe(506_000)
  })
})

describe('generateINK2Declaration: schablonintäkt on periodiseringsfonder (INK2S 4.6a)', () => {
  /** The same year, with a fond of 200 000 already there when the year opened. */
  function withOpeningFond(rows: TrialBalanceRow[]): TrialBalanceRow[] {
    return [...rows, { ...row('2124', 'Periodiseringsfond 2024', -200_000), opening_credit: 200_000, period_credit: 0 }]
  }

  it('adds the schablonintäkt to the taxable result and files it on 7654', async () => {
    stubTrialBalances(withOpeningFond(CLOSED_ROWS), withOpeningFond(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // 200 000 x 1,96 % (statslåneräntan 30 nov 2024) = 3 920. 506 000 + 3 920.
    expect(result.ink2s['7654']).toBe(3_920)
    expect(result.ink2s['7670']).toBe(509_920)
    expect(result.ink2['7104']).toBe(509_920)
    const sru = sruOf(result).blanketterSru
    expect(sru).toContain('#UPPGIFT 7654 3920')
    expect(validateInk2BlanketterSru(sru).errors).toEqual([])
    expect(result.warnings.join(' ')).not.toMatch(/4\.6a/)
  })

  it('yields nothing for a fond avsatt in this year\'s bokslut', async () => {
    // The default fixture: 2125 has a closing balance but opened at 0.
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2s['7654']).toBe(0)
    expect(result.ink2s['7670']).toBe(506_000)
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 7654')
    expect(result.warnings.join(' ')).not.toMatch(/4\.6a/)
  })

  it('computes 4.6a for a brutet räkenskapsår with the rate of the year it ends in', async () => {
    stubTrialBalances(withOpeningFond(CLOSED_ROWS), withOpeningFond(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ periodStart: '2025-03-01', periodEnd: '2026-02-28' })),
      COMPANY_ID,
      PERIOD_ID,
    )

    // Ends 2026: 200 000 x 2,55 % (statslåneräntan 30 nov 2025) = 5 100.
    expect(result.ink2s['7654']).toBe(5_100)
    expect(result.ink2s['7670']).toBe(511_100)
    expect(sruOf(result).blanketterSru).toContain('#UPPGIFT 7654 5100')
    expect(result.warnings.join(' ')).not.toMatch(/4\.6a/)
  })

  it('leaves 4.6a to the user for a year that ends mid-month and says so', async () => {
    stubTrialBalances(withOpeningFond(CLOSED_ROWS), withOpeningFond(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ periodStart: '2025-01-01', periodEnd: '2025-10-15' })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2s['7654']).toBe(0)
    expect(result.ink2s['7670']).toBe(506_000)
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 7654')
    expect(result.warnings).toContainEqual(expect.stringMatching(/200000 kr vid beskattningsårets ingång.*punkt 4\.6a/))
  })
})

describe('generateINK2Declaration: prior-year deficit (INK2S 4.14 a)', () => {
  it('deducts the saved deficit from the taxable result and files it on 7763', async () => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      nonDeductibleExpenses: 4_000,
      nonTaxableIncome: 0,
      deficitCarryforward: 100_000.75,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // Whole kronor, ören dropped: 100 000. 506 000 - 100 000.
    expect(result.ink2s['7763']).toBe(100_000)
    expect(result.ink2s['7670']).toBe(406_000)
    expect(result.ink2s['7770']).toBe(0)
    expect(result.ink2['7104']).toBe(406_000)
    expect(result.ink2['7114']).toBe(0)
  })

  it('turns a deficit larger than the result into this year\'s underskott on 4.16', async () => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      nonDeductibleExpenses: 4_000,
      nonTaxableIncome: 0,
      deficitCarryforward: 600_000,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // 506 000 - 600 000 = -94 000: nothing on 4.15, the remainder rolls forward.
    expect(result.ink2s['7763']).toBe(600_000)
    expect(result.ink2s['7670']).toBe(0)
    expect(result.ink2s['7770']).toBe(94_000)
    expect(result.ink2['7104']).toBe(0)
    expect(result.ink2['7114']).toBe(94_000)
  })

  it('files 7763 in the INK2S block and leaves it out when there is no deficit', async () => {
    const withoutDeficit = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(withoutDeficit.ink2s['7763']).toBe(0)
    expect(generateSRUSubmission(withoutDeficit).blanketterSru).not.toContain('#UPPGIFT 7763')

    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      nonDeductibleExpenses: 4_000,
      nonTaxableIncome: 0,
      deficitCarryforward: 100_000,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const withDeficit = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    const sru = generateSRUSubmission(withDeficit).blanketterSru
    expect(sru).toContain('#UPPGIFT 7763 100000')
    expect(sru).toContain('#UPPGIFT 7670 406000')
    expect(validateInk2BlanketterSru(sru).isValid).toBe(true)
  })

  it('reminds of last year\'s underskott when 4.14 a is empty, also with the register on but no row for the year', async () => {
    const hint = { fiscalPeriodName: 'Räkenskapsår 2024', deficit: 84_000 }
    for (const lossRegister of [undefined, { row: null, overridden: false }]) {
      vi.mocked(priorYearDeficit).mockResolvedValueOnce(hint)
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
        nonDeductibleExpenses: 4_000,
        nonTaxableIncome: 0,
        deficitCarryforward: 0,
        ...(lossRegister ? { lossRegister } : {}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any)
      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
      expect(result.warnings.some((w) => w.includes('underskott på 84000 kr'))).toBe(true)
    }
  })

  it('files a company without register rows exactly as before (byte-identical SRU)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T10:00:00Z'))
    try {
      const files: string[] = []
      for (const deficitCarryforward of [0, 100_000.75, 600_000]) {
        for (const lossRegister of [undefined, { row: null, overridden: false }]) {
          vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
            nonDeductibleExpenses: 4_000,
            nonTaxableIncome: 0,
            deficitCarryforward,
            ...(lossRegister ? { lossRegister } : {}),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any)
          // No upplysningar answered: the file is the one from before they existed.
          const declaration = await generateINK2Declaration(anySupabase(makeSupabase({ fieldValues: null })), COMPANY_ID, PERIOD_ID, { priorYearCheck: false })
          files.push(sruOf(declaration).blanketterSru)
        }
      }
      // Switched on without a row reads exactly as switched off.
      expect(files[1]).toBe(files[0])
      expect(files[3]).toBe(files[2])
      expect(files[5]).toBe(files[4])
      expect(files.join('\n----\n')).toMatchInlineSnapshot(`
        "#BLANKETT INK2-2025P4
        #IDENTITET 165560000000 20261130 110000
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7104 506000
        #BLANKETTSLUT
        #BLANKETT INK2R-2025P4
        #IDENTITET 165560000000 20261130 110001
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7261 2000
        #UPPGIFT 7281 610000
        #UPPGIFT 7301 25000
        #UPPGIFT 7302 442000
        #UPPGIFT 7321 100000
        #UPPGIFT 7365 15000
        #UPPGIFT 7368 30000
        #UPPGIFT 7410 700000
        #UPPGIFT 7513 100000
        #UPPGIFT 7417 5000
        #UPPGIFT 7522 3000
        #UPPGIFT 7525 100000
        #UPPGIFT 7528 60000
        #UPPGIFT 7450 442000
        #BLANKETTSLUT
        #BLANKETT INK2S-2025P4
        #IDENTITET 165560000000 20261130 110002
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7650 442000
        #UPPGIFT 7651 60000
        #UPPGIFT 7653 4000
        #UPPGIFT 7670 506000
        #BLANKETTSLUT
        #FIL_SLUT

        ----
        #BLANKETT INK2-2025P4
        #IDENTITET 165560000000 20261130 110000
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7104 506000
        #BLANKETTSLUT
        #BLANKETT INK2R-2025P4
        #IDENTITET 165560000000 20261130 110001
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7261 2000
        #UPPGIFT 7281 610000
        #UPPGIFT 7301 25000
        #UPPGIFT 7302 442000
        #UPPGIFT 7321 100000
        #UPPGIFT 7365 15000
        #UPPGIFT 7368 30000
        #UPPGIFT 7410 700000
        #UPPGIFT 7513 100000
        #UPPGIFT 7417 5000
        #UPPGIFT 7522 3000
        #UPPGIFT 7525 100000
        #UPPGIFT 7528 60000
        #UPPGIFT 7450 442000
        #BLANKETTSLUT
        #BLANKETT INK2S-2025P4
        #IDENTITET 165560000000 20261130 110002
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7650 442000
        #UPPGIFT 7651 60000
        #UPPGIFT 7653 4000
        #UPPGIFT 7670 506000
        #BLANKETTSLUT
        #FIL_SLUT

        ----
        #BLANKETT INK2-2025P4
        #IDENTITET 165560000000 20261130 110000
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7104 406000
        #BLANKETTSLUT
        #BLANKETT INK2R-2025P4
        #IDENTITET 165560000000 20261130 110001
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7261 2000
        #UPPGIFT 7281 610000
        #UPPGIFT 7301 25000
        #UPPGIFT 7302 442000
        #UPPGIFT 7321 100000
        #UPPGIFT 7365 15000
        #UPPGIFT 7368 30000
        #UPPGIFT 7410 700000
        #UPPGIFT 7513 100000
        #UPPGIFT 7417 5000
        #UPPGIFT 7522 3000
        #UPPGIFT 7525 100000
        #UPPGIFT 7528 60000
        #UPPGIFT 7450 442000
        #BLANKETTSLUT
        #BLANKETT INK2S-2025P4
        #IDENTITET 165560000000 20261130 110002
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7650 442000
        #UPPGIFT 7651 60000
        #UPPGIFT 7653 4000
        #UPPGIFT 7763 100000
        #UPPGIFT 7670 406000
        #BLANKETTSLUT
        #FIL_SLUT

        ----
        #BLANKETT INK2-2025P4
        #IDENTITET 165560000000 20261130 110000
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7104 406000
        #BLANKETTSLUT
        #BLANKETT INK2R-2025P4
        #IDENTITET 165560000000 20261130 110001
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7261 2000
        #UPPGIFT 7281 610000
        #UPPGIFT 7301 25000
        #UPPGIFT 7302 442000
        #UPPGIFT 7321 100000
        #UPPGIFT 7365 15000
        #UPPGIFT 7368 30000
        #UPPGIFT 7410 700000
        #UPPGIFT 7513 100000
        #UPPGIFT 7417 5000
        #UPPGIFT 7522 3000
        #UPPGIFT 7525 100000
        #UPPGIFT 7528 60000
        #UPPGIFT 7450 442000
        #BLANKETTSLUT
        #BLANKETT INK2S-2025P4
        #IDENTITET 165560000000 20261130 110002
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7650 442000
        #UPPGIFT 7651 60000
        #UPPGIFT 7653 4000
        #UPPGIFT 7763 100000
        #UPPGIFT 7670 406000
        #BLANKETTSLUT
        #FIL_SLUT

        ----
        #BLANKETT INK2-2025P4
        #IDENTITET 165560000000 20261130 110000
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7114 94000
        #BLANKETTSLUT
        #BLANKETT INK2R-2025P4
        #IDENTITET 165560000000 20261130 110001
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7261 2000
        #UPPGIFT 7281 610000
        #UPPGIFT 7301 25000
        #UPPGIFT 7302 442000
        #UPPGIFT 7321 100000
        #UPPGIFT 7365 15000
        #UPPGIFT 7368 30000
        #UPPGIFT 7410 700000
        #UPPGIFT 7513 100000
        #UPPGIFT 7417 5000
        #UPPGIFT 7522 3000
        #UPPGIFT 7525 100000
        #UPPGIFT 7528 60000
        #UPPGIFT 7450 442000
        #BLANKETTSLUT
        #BLANKETT INK2S-2025P4
        #IDENTITET 165560000000 20261130 110002
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7650 442000
        #UPPGIFT 7651 60000
        #UPPGIFT 7653 4000
        #UPPGIFT 7763 600000
        #UPPGIFT 7770 94000
        #BLANKETTSLUT
        #FIL_SLUT

        ----
        #BLANKETT INK2-2025P4
        #IDENTITET 165560000000 20261130 110000
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7114 94000
        #BLANKETTSLUT
        #BLANKETT INK2R-2025P4
        #IDENTITET 165560000000 20261130 110001
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7261 2000
        #UPPGIFT 7281 610000
        #UPPGIFT 7301 25000
        #UPPGIFT 7302 442000
        #UPPGIFT 7321 100000
        #UPPGIFT 7365 15000
        #UPPGIFT 7368 30000
        #UPPGIFT 7410 700000
        #UPPGIFT 7513 100000
        #UPPGIFT 7417 5000
        #UPPGIFT 7522 3000
        #UPPGIFT 7525 100000
        #UPPGIFT 7528 60000
        #UPPGIFT 7450 442000
        #BLANKETTSLUT
        #BLANKETT INK2S-2025P4
        #IDENTITET 165560000000 20261130 110002
        #NAMN Testbolaget AB
        #UPPGIFT 7011 20250101
        #UPPGIFT 7012 20251231
        #UPPGIFT 7650 442000
        #UPPGIFT 7651 60000
        #UPPGIFT 7653 4000
        #UPPGIFT 7763 600000
        #UPPGIFT 7770 94000
        #BLANKETTSLUT
        #FIL_SLUT
        "
      `)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('with an underskottsregister row (IL 40 kap.)', () => {
    const register = (row: { broughtForward: number; amountBlockReduction: number; groupBlockReduction: number }, result?: { nonTaxableIncome?: number; overridden?: boolean }) => ({
      nonDeductibleExpenses: 4_000,
      nonTaxableIncome: result?.nonTaxableIncome ?? 0,
      deficitCarryforward: row.broughtForward - row.amountBlockReduction - row.groupBlockReduction,
      lossRegister: {
        row: {
          taxLossCarryforwardId: 'tlc-1',
          ...row,
          deductible: row.broughtForward - row.amountBlockReduction - row.groupBlockReduction,
          source: 'tax_assessment',
        },
        overridden: result?.overridden ?? false,
      },
    })

    it('files the whole deficit on 4.14 a and the beloppsspärr on 4.14 b', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(register({ broughtForward: 100_000, amountBlockReduction: 20_000, groupBlockReduction: 0 }) as any)
      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
      // 506 000 - 100 000 + 20 000.
      expect([result.ink2s['7763'], result.ink2s['7671'], result.ink2s['7672'], result.ink2s['7670']]).toEqual([100_000, 20_000, 0, 426_000])
      expect([result.ink2['7104'], result.ink2['7114']]).toEqual([426_000, 0])
      const sru = sruOf(result).blanketterSru
      expect(sru).toContain('#UPPGIFT 7763 100000')
      expect(sru).toContain('#UPPGIFT 7671 20000')
      expect(sru).not.toContain('#UPPGIFT 7672')
      expect(validateInk2BlanketterSru(sru).isValid).toBe(true)
      expect(result.warnings.filter((w) => w.startsWith('Underskottsregistret'))).toEqual([])
    })

    it('audit case C: a koncernbidragsspärr keeps 950 000 on 4.14 c and on 1.2 while 4.15 is 150 000', async () => {
      // The register computed the case (lib/bokslut/loss-carryforward,
      // calculator.test.ts): brought forward 1 000 000, a result of 200 000
      // with 150 000 of it received koncernbidrag. The fixture's result
      // before 4.14 is 506 000; 306 000 of non-taxable income brings it to
      // the case's 200 000.
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        register({ broughtForward: 1_000_000, amountBlockReduction: 0, groupBlockReduction: 950_000 }, { nonTaxableIncome: 306_000 }) as any,
      )
      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
      // 506 000 - 306 000 = 200 000 before 4.14; 200 000 - 1 000 000 + 950 000 = 150 000.
      expect([result.ink2s['7763'], result.ink2s['7671'], result.ink2s['7672']]).toEqual([1_000_000, 0, 950_000])
      expect([result.ink2s['7670'], result.ink2s['7770']]).toEqual([150_000, 0])
      expect([result.ink2['7104'], result.ink2['7114']]).toEqual([150_000, 950_000])
      const sru = sruOf(result).blanketterSru
      expect(sru).toContain('#UPPGIFT 7672 950000')
      expect(sru).toContain('#UPPGIFT 7104 150000')
      expect(sru).toContain('#UPPGIFT 7114 950000')
    })

    it('audit case E: a year in deficit with 300 000 spärrat carries 350 000 on 1.2', async () => {
      // 506 000 - 556 000 = -50 000 before 4.14.
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        register({ broughtForward: 300_000, amountBlockReduction: 0, groupBlockReduction: 300_000 }, { nonTaxableIncome: 556_000 }) as any,
      )
      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
      expect([result.ink2s['7763'], result.ink2s['7672'], result.ink2s['7770']]).toEqual([300_000, 300_000, 50_000])
      expect([result.ink2['7104'], result.ink2['7114']]).toEqual([0, 350_000])
    })

    it('a manual 4.14 a that overrides the register is filed as typed, with no 4.14 b or c', async () => {
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { ...register({ broughtForward: 100_000, amountBlockReduction: 20_000, groupBlockReduction: 0 }, { overridden: true }), deficitCarryforward: 50_000 } as any,
      )
      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
      expect([result.ink2s['7763'], result.ink2s['7671'], result.ink2s['7672'], result.ink2s['7670']]).toEqual([50_000, 0, 0, 456_000])
    })
  })
})

describe('generateINK2Declaration: buildings on their tax plan (INK2S 4.9)', () => {
  it('adds a book depreciation above the tax plan back on 7666 and a deduction below it on 7765', async () => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      nonDeductibleExpenses: 4_000,
      nonTaxableIncome: 0,
      deficitCarryforward: 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    vi.mocked(loadBuildingTaxAdjustment).mockResolvedValueOnce({ net: 10_000.6, lines: [], warnings: ['Lager: ange skattemässig avskrivning'] })
    const plus = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    // Whole kronor: 506 000 + 10 000.
    expect(plus.ink2s['7666']).toBe(10_000)
    expect(plus.ink2s['7765']).toBe(0)
    expect(plus.ink2s['7670']).toBe(516_000)
    expect(plus.warnings).toContain('Lager: ange skattemässig avskrivning')
    const sru = generateSRUSubmission(plus).blanketterSru
    expect(sru).toContain('#UPPGIFT 7666 10000')
    expect(validateInk2BlanketterSru(sru).isValid).toBe(true)

    vi.mocked(loadBuildingTaxAdjustment).mockResolvedValueOnce({ net: -6_000, lines: [], warnings: [] })
    const minus = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(minus.ink2s['7765']).toBe(6_000)
    expect(minus.ink2s['7670']).toBe(500_000)
  })
})

describe('generateINK2Declaration: sign-based reclassification', () => {
  it('presents a skattekonto credit as a skatteskuld even with a non-default saved SRU code', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ accountSruCodes: { '1630': '7369', '2641': '7270' } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    // 2512 − 2518 = 10 000, plus the reclassified 1630 credit of 20 000.
    expect(result.ink2r['7368']).toBe(30_000)
    expect(result.ink2r['7261']).toBeGreaterThanOrEqual(0)
  })

  it('presents an input-VAT debit as a fordran even with a non-default saved SRU code', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ accountSruCodes: { '1630': '7369', '2641': '7270' } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7261']).toBe(2_000)
    expect(result.ink2r['7369']).toBe(0)
  })

  it('moves the account rows so the breakdown matches the post totals', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    const codes = ['7261', '7368', '7369'] as const
    for (const code of codes) {
      const sum = result.breakdown[code].accounts.reduce((s, a) => s + a.amount, 0)
      expect(sum).toBe(result.ink2r[code])
    }
    expect(result.breakdown['7368'].accounts.map((a) => a.accountNumber)).toContain('1630')
    expect(result.breakdown['7261'].accounts.map((a) => a.accountNumber)).toContain('2641')
    expect(result.breakdown['7261'].accounts.map((a) => a.accountNumber)).not.toContain('1630')
  })

  it('warns about each reclassification it performed', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.warnings.some((w) => w.includes('1630-1659'))).toBe(true)
    expect(result.warnings.some((w) => w.includes('2610-2659'))).toBe(true)
  })

  it('leaves normally-signed accounts alone and stays silent', async () => {
    const normal = PRE_CLOSING_ROWS.map((r) => {
      if (r.account_number === '1630') return row('1630', 'Skattekonto', 20_000)
      if (r.account_number === '2641') return row('2641', 'Ingående moms', -2_000)
      return r
    })
    stubTrialBalances(normal, normal)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7261']).toBe(20_000)
    expect(result.ink2r['7369']).toBe(2_000)
    expect(result.warnings.some((w) => w.includes('1630-1659'))).toBe(false)
    expect(result.warnings.some((w) => w.includes('2610-2659'))).toBe(false)
  })
})

describe('generateINK2Declaration: open fiscal year', () => {
  beforeEach(() => {
    // No resultatavslut yet: both views are identical and 2099 is empty.
    stubTrialBalances(PRE_CLOSING_ROWS, PRE_CLOSING_ROWS)
  })

  it('still adds the computed result to equity so the balance sheet ties out', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7302']).toBe(0)
    expect(result.totals.totalAssets).toBe(612_000)
    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(result.warnings.some((w) => w.includes('inte i balans'))).toBe(false)
  })

  it('warns that the year is not closed', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.warnings.some((w) => w.includes('inte stängt'))).toBe(true)
  })

  it('treats a reversed closing entry as not closed into equity', async () => {
    // Undo year-end stornoes the closing entry: it nets to zero against its
    // storno, so the result is back in the P&L accounts.
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryStatus: 'reversed', isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(result.warnings.some((w) => w.includes('inte i balans'))).toBe(false)
  })
})

describe('generateINK2Declaration: result moved into equity outside our year-end run', () => {
  it('reads a year closed by an imported resultatavslut without counting the result twice', async () => {
    // No closing_entry_id: the resultatavslut came from the previous system.
    // The two views still differ by exactly that transfer.
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: true })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7410']).toBe(700_000)
    expect(result.ink2r['7450']).toBe(442_000)
    expect(result.ink2r['7302']).toBe(442_000)
    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(result.totals.totalAssets).toBe(612_000)
    expect(result.warnings.some((w) => w.includes('inte i balans'))).toBe(false)
    expect(result.warnings.some((w) => w.includes('konto 2099'))).toBe(false)
  })

  it('adds back only the remainder after a partial transfer against 2099 in an open year', async () => {
    // A member books 1 000 of revenue straight into 2099 on bokslutsdagen and
    // nothing else is closed. The pre-closing view leaves the voucher out;
    // equity must carry the 1 000 on 2099 plus the 441 000 still on the
    // result accounts, not drop the whole add-back.
    const closed = PRE_CLOSING_ROWS.map((r) => {
      if (r.account_number === '3001') return row('3001', 'Försäljning', -699_000)
      if (r.account_number === '2099') return row('2099', 'Årets resultat', -1_000)
      return r
    })
    stubTrialBalances(closed, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2r['7410']).toBe(700_000)
    expect(result.ink2r['7450']).toBe(442_000)
    expect(result.ink2r['7302']).toBe(1_000)
    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(result.totals.totalAssets).toBe(612_000)
    expect(result.warnings.some((w) => w.includes('inte i balans'))).toBe(false)
    // Not fully closed, so the declared-versus-2099 check does not apply.
    expect(result.warnings.some((w) => w.includes('konto 2099'))).toBe(false)
    expect(result.resultNotInEquity).toBe(441_000)
  })

  it('warns when a closed year still has part of the result on the result accounts', async () => {
    // The same partial transfer, but the year is closed (klarmarkerad after
    // an import whose resultatavslut moved only part of the result).
    const closed = PRE_CLOSING_ROWS.map((r) => {
      if (r.account_number === '3001') return row('3001', 'Försäljning', -699_000)
      if (r.account_number === '2099') return row('2099', 'Årets resultat', -1_000)
      return r
    })
    stubTrialBalances(closed, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: true })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(plain(result.warnings)).toContainEqual(expect.stringContaining('441 000,00 kr finns kvar på resultatkontona'))
  })

  it('warns when a closed year has the whole result left there, as one closed in a previous system can', async () => {
    stubTrialBalances(PRE_CLOSING_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: true })),
      COMPANY_ID,
      PERIOD_ID,
    )

    // 7302 as filed lacks the result; the page's total has it added.
    expect(result.ink2r['7302']).toBe(0)
    expect(result.totals.totalEquityLiabilities).toBe(612_000)
    expect(plain(result.warnings)).toContainEqual(expect.stringContaining('442 000,00 kr finns kvar på resultatkontona'))
  })

  // One verifikat on the last day books the tax and moves the result:
  // 8910 206 and 8999 794 against 2510 206 and 2099 794. The 2510 line makes it
  // no result transfer by shape, so both views hold the whole voucher.
  describe('the tax and the result transfer in one verifikat', () => {
    const VOUCHER: Verifikat = { '8910': 206, '8999': 794, '2510': -206, '2099': -794 }
    const inOneVoucher = (changes: Record<string, number> = {}) =>
      Object.entries({ '1930': 2_000, '2081': -1_000, '3010': -1_000, ...VOUCHER, ...changes })
        .map(([account, balance]) => row(account, `Konto ${account}`, balance))
    const declare = (isClosed: boolean, verifikat: Array<Verifikat | DatedVerifikat> | null = [VOUCHER]) =>
      generateINK2Declaration(anySupabase(makeSupabase({ closingEntryId: null, isClosed, verifikat })), COMPANY_ID, PERIOD_ID)

    beforeEach(() => {
      vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
        nonDeductibleExpenses: 0,
        nonTaxableIncome: 0,
      } as Awaited<ReturnType<typeof loadTaxAdjustmentSnapshot>>)
    })

    it.each([
      ['open or locked', false],
      ['closed in the previous system', true],
    ])('counts the result once in a year that is %s, and the file is not refused', async (_state, isClosed) => {
      const rows = inOneVoucher()
      stubTrialBalances(rows, rows)

      const result = await declare(isClosed)

      expect(result.ink2r).toMatchObject({ '7301': 1_000, '7302': 794, '7368': 206, '7410': 1_000, '7450': 794, '7528': 206 })
      expect(result.ink2s).toMatchObject({ '7650': 794, '7651': 206, '7670': 1_000 })
      // The balance sheet report reads the same closed books.
      expect(result.totals).toMatchObject({ totalAssets: 2_000, totalEquityLiabilities: 2_000 })
      expect(result.sruBlockers).toEqual([])
      expect(result.warnings.some((w) => w.includes('inte i balans'))).toBe(false)
    })

    it('reads the same form as the tax and the transfer in two verifikat', async () => {
      const rows = inOneVoucher()
      stubTrialBalances(rows, rows)
      const combined = await declare(true)
      // Split, the transfer is found by shape and left out of the pre-closing view.
      stubTrialBalances(rows, inOneVoucher({ '2099': 0, '8999': 0 }))
      const split = await declare(true)

      expect(combined.ink2r).toEqual(split.ink2r)
      expect(combined.ink2s).toEqual(split.ink2s)
      expect(combined.totals).toEqual(split.totals)
      expect(combined.warnings).toEqual(split.warnings)
    })

    it('counts a loss once', async () => {
      // Costs 1 500 against 1 000 of revenue: the loss of 500 goes 2099 / 8999.
      const rows = inOneVoucher({ '1930': 500, '2099': 500, '2510': 0, '5010': 1_500, '8910': 0, '8999': -500 })
      stubTrialBalances(rows, rows)

      const result = await declare(true)

      expect(result.ink2r['7550']).toBe(500)
      expect(result.totals).toMatchObject({ totalAssets: 500, totalEquityLiabilities: 500 })
      expect(result.sruBlockers).toEqual([])
    })

    it('counts the result once for an ekonomisk förening', async () => {
      const rows = inOneVoucher({ '2081': 0, '2083': -1_000 })
      stubTrialBalances(rows, rows)

      const result = await generateINK2Declaration(
        anySupabase(makeSupabase({ closingEntryId: null, entityType: 'ekonomisk_forening' })),
        COMPANY_ID,
        PERIOD_ID,
      )

      expect(result.totals).toMatchObject({ totalAssets: 2_000, totalEquityLiabilities: 2_000 })
      expect(result.sruBlockers).toEqual([])
    })

    // A previous system that moves whole kronor, or leaves a few öre of last
    // year's result on 2099, has still moved the result.
    it.each<[string, Record<string, number>]>([
      ['whole kronor, with 28 öre left on the result accounts', { '1930': 2_000.28, '3010': -1_000.28 }],
      ['the result beside 8 öre of last year still on 2099', { '1930': 2_000.08, '2099': -794.08 }],
    ])('counts the result once, open or closed, when the verifikat moved %s', async (_moved, changes) => {
      const rows = inOneVoucher(changes)
      for (const isClosed of [false, true]) {
        stubTrialBalances(rows, rows)
        const result = await declare(isClosed)
        expect(result.ink2r['7450']).toBe(794)
        expect(result.sruBlockers).toEqual([])
        expect(result.totals).toMatchObject({ totalAssets: 2_000, totalEquityLiabilities: 2_000 })
        expect(result.warnings.some((w) => /inte i balans|stämmer inte|Konto 2099/.test(w))).toBe(false)
      }
    })

    // What is left on the result accounts is missing from the balance sheet,
    // and the stop names it, not what the transfer moved.
    it.each<[string, Record<string, number>, string, number]>([
      ['part of the result', { '2099': -700, '8999': 700 }, 'Årets resultat är 794,00 kr, men 700,00 kr har förts till eget kapital genom konto 8990-8999, så 94,00 kr finns kvar', 94],
      ['the result before tax', { '2099': -1_000, '8999': 1_000 }, 'Årets resultat är 794,00 kr, men 1 000,00 kr har förts till eget kapital genom konto 8990-8999, så −206,00 kr finns kvar', -206],
      ['the result on the wrong side', { '2099': 794, '8999': -794 }, 'Årets resultat är 794,00 kr, men −794,00 kr har förts till eget kapital genom konto 8990-8999, så 1 588,00 kr finns kvar', 1_588],
      ['the result before a later cost of 500', { '1930': 1_500, '5010': 500 }, 'Årets resultat är 294,00 kr, men 794,00 kr har förts till eget kapital genom konto 8990-8999, så −500,00 kr finns kvar', -500],
    ])('refuses the file, open or closed, when the verifikat moved %s, and says what it left', async (_moved, changes, says, left) => {
      const rows = inOneVoucher(changes)
      expect(rows.reduce((sum, r) => sum + r.closing_debit - r.closing_credit, 0)).toBe(0)
      const transfer = { ...VOUCHER, '8999': changes['8999'] ?? VOUCHER['8999'], '2099': changes['2099'] ?? VOUCHER['2099'] }
      for (const isClosed of [false, true]) {
        stubTrialBalances(rows, rows)
        const result = await declare(isClosed, [transfer])
        expect(plain(result.sruBlockers)).toEqual([expect.stringContaining(says)])
        expect(result.resultNotInEquity).toBe(left)
        expect(result.totals.totalEquityLiabilities).toBe(result.totals.totalAssets)
        expect(plain(result.warnings).filter((w) => /finns kvar på resultatkontona|inte i balans/.test(w))).toHaveLength(1)
      }
    })

    // 899x booked against anything but eget kapital moved no result: the
    // balance sheet is off by what it holds, and says so.
    it.each<[string, Record<string, number>, Verifikat, string]>([
      ['the tax', { '8910': 0, '8999': 206, '2099': 0 }, { '8999': 206, '2510': -206 }, '206,00 kr'],
      ['an öresutjämning', { '3740': -3, '8999': 3, '8910': 0, '2510': 0, '2099': 0, '1930': 2_000 }, { '8999': 3, '3740': -3 }, '3,00 kr'],
    ])('keeps the balance stop when 8999 holds %s and no transfer', async (_what, changes, booked, difference) => {
      const rows = inOneVoucher(changes)
      expect(rows.reduce((sum, r) => sum + r.closing_debit - r.closing_credit, 0)).toBe(0)
      stubTrialBalances(rows, rows)
      const result = await declare(false, [booked])
      expect(plain(result.sruBlockers)).toEqual([expect.stringContaining(`inte i balans`)])
      expect(plain(result.sruBlockers)[0]).toContain(`Differensen är ${difference}`)
    })

    // With nothing left on them the balance sheet ties, whatever the transfer
    // was booked against: fritt eget kapital did not get the result the form reports.
    const NOT_ON_2099 = 'stämmer inte med det bokförda resultatet på konto 2099'
    const IN_JUNE = { entry_date: '2025-06-30' }
    it.each<[string, Record<string, number>, Array<Verifikat | DatedVerifikat>, string]>([
      ['a cost was booked against 8999 by hand', { '5010': 100, '8999': 694 }, [VOUCHER, { '5010': 100, '8999': -100 }], '(694,00 kr)'],
      ['the tax was booked on 8999, not on 8910', { '8910': 0, '8999': 1_000 }, [{ '8999': 206, '2510': -206 }, { '8999': 794, '2099': -794 }], '(1 000,00 kr)'],
      ['the result went to the bank', { '1930': 1_206, '2099': 0 }, [{ ...VOUCHER, '2099': 0, '1930': -794 }], '(794,00 kr)'],
      ['the result went to 2019, which INK2R has under bundet eget kapital', { '2019': -794, '2099': 0 }, [{ '8910': 206, '8999': 794, '2510': -206, '2019': -794 }], '(794,00 kr)'],
      ['the tax was booked straight on 2099, not on 8910', { '8910': 0, '8999': 1_000 }, [{ '8999': 1_000, '2099': -1_000 }, { '2099': 206, '2510': -206 }], '(1 000,00 kr)'],
      ["the same, beside last year's result", { '1930': 2_300, '2099': -1_094, '8910': 0, '8999': 1_000 }, [{ '8999': 1_000, '2099': -1_000 }, { '2099': 206, '2510': -206 }], '(1 000,00 kr)'],
      ['a late cost was booked straight on 2099', { '2099': -644, '2990': -150 }, [VOUCHER, { '2099': 150, '2990': -150 }], '(794,00 kr)'],
      ['a sale was booked straight on 2099', { '1930': 2_500, '2099': -1_294 }, [VOUCHER, { '1930': 500, '2099': -500 }], '(794,00 kr)'],
      ['the result went on from 2099 to a debt', { '2099': 0, '2893': -794 }, [VOUCHER, { '2099': 794, '2893': -794 }], '(794,00 kr)'],
      // Straight from the result accounts before the last day: the income statement lacks it, whatever 8999 then moved.
      ["a half-year's sales went straight to 2099", { '1930': 2_500, '2099': -1_294 }, [[{ '3010': 500, '2099': -500 }, IN_JUNE], VOUCHER], '(794,00 kr)'],
      ["they went to 2091, beside last year's result on 2099", { '1930': 2_800, '2091': -500, '2099': -1_094 }, [[{ '3010': 500, '2091': -500 }, IN_JUNE], VOUCHER], '(794,00 kr)'],
      [
        "a half-year's result went to 2091 with the tax on it, beside last year's result on 2099",
        { '1930': 2_500, '2091': -159, '2512': -41, '2099': -1_094 },
        [[{ '3010': 500, '5010': -300, '2512': -41, '2091': -159 }, IN_JUNE], VOUCHER],
        '(794,00 kr)',
      ],
      ['a cost was moved to 2099', { '1930': 1_842, '2099': -636 }, [[{ '5010': -158, '2099': 158 }, IN_JUNE], VOUCHER], '(794,00 kr)'],
      ['the tax was closed to 2099 the day before', { '8910': 0, '8999': 1_000 }, [[{ '8910': -206, '2099': 206 }, { entry_date: '2025-12-30' }], { '8999': 1_000, '2099': -1_000 }], '(1 000,00 kr)'],
    ])('refuses the file, open or closed, when %s', async (_why, changes, verifikat, declared) => {
      const rows = inOneVoucher(changes)
      expect(rows.reduce((sum, r) => sum + r.closing_debit - r.closing_credit, 0)).toBe(0)
      for (const isClosed of [false, true]) {
        stubTrialBalances(rows, rows)
        const result = await declare(isClosed, verifikat)
        expect(plain(result.sruBlockers)).toEqual([expect.stringContaining(`${declared} ${NOT_ON_2099}`)])
        expect(result.sruBlockers[0]).toContain('Årets resultat ska stå på konto 2099')
      }
    })

    it.each<[string, Record<string, number>, Verifikat[], number, string]>([
      [
        "still holds last year's result",
        { '1930': 2_300, '2099': -1_094 },
        [VOUCHER],
        1_094,
        'Konto 2099 står på 1 094,00 kr, men årets resultat är 794,00 kr. Bokslutet har fört hela resultatet till eget kapital, så det hindrar inte deklarationen. Skillnaden kan vara förra årets resultat som står kvar på kontot, eller en omföring inom eget kapital.',
      ],
      [
        "still holds a part of last year's result, the rest a decided dividend",
        { '1930': 2_300, '2099': -894, '2898': -200 },
        [VOUCHER, { '2099': 200, '2898': -200 }],
        894,
        'Konto 2099 står på 894,00 kr, men årets resultat är 794,00 kr. Bokslutet har fört hela resultatet till eget kapital, så det hindrar inte deklarationen. Skillnaden kan vara förra årets resultat som står kvar på kontot, eller en omföring inom eget kapital.',
      ],
      [
        'holds nothing, since the result went to 2091',
        { '2091': -794, '2099': 0 },
        [{ '8910': 206, '8999': 794, '2510': -206, '2091': -794 }],
        794,
        'Konto 2099 står på 0,00 kr, men årets resultat är 794,00 kr. Bokslutet har fört hela resultatet till ett annat konto för eget kapital, så det hindrar inte deklarationen.',
      ],
    ])('files a year whose 2099 %s, and says so', async (_what, changes, verifikat, freeEquity, text) => {
      const rows = inOneVoucher(changes)
      for (const isClosed of [false, true]) {
        stubTrialBalances(rows, rows)
        const result = await declare(isClosed, verifikat)
        expect(result.ink2r).toMatchObject({ '7302': freeEquity, '7450': 794 })
        expect(result.sruBlockers).toEqual([])
        expect(plain(result.warnings)).toContain(text)
      }
    })

    it('refuses a 2099 that does not hold the result when the database cannot say what was moved', async () => {
      const rows = inOneVoucher({ '1930': 2_300, '2099': -1_094 })
      stubTrialBalances(rows, rows)
      expect((await declare(true, null)).sruBlockers).toEqual([expect.stringContaining(NOT_ON_2099)])
    })

    it('refuses a year whose pre-closing view leaves out a cost corrected against 2099', async () => {
      // 8460 108 against 2099 alone has the shape of a result transfer, so the
      // income statement lacks the cost. 8999 moved 686, and 2099 passed the 108 on.
      const closed = inOneVoucher({ '2091': -108, '2099': -686, '8460': 108, '8999': 686 })
      stubTrialBalances(closed, inOneVoucher({ '2091': -108, '2099': 108, '8999': 0 }))

      const result = await declare(true, [{ '8460': 108, '2099': -108 }, { '8999': 686, '2099': -686 }, { '2099': 108, '2091': -108 }])

      expect(result.ink2r['7450']).toBe(794)
      expect(plain(result.sruBlockers)).toEqual([expect.stringContaining(`(794,00 kr) ${NOT_ON_2099} (686,00 kr)`)])
    })

    const emptiedWarning = (warnings: string[]) => plain(warnings).filter((w) => w.includes('står på noll'))
    const emptied = (balance: number) => ({ period_debit: balance, period_credit: balance, closing_debit: 0, closing_credit: 0 })
    it('warns when it took every income and cost to zero, so that the income statement is empty', async () => {
      // 3010 against 2099 and 2510, the tax booked on 8910 and off it: the 2510 line keeps it in both views.
      const rows = inOneVoucher({ '8999': 0 }).map((r) =>
        ['3010', '8910'].includes(r.account_number) ? { ...r, ...emptied(r.closing_debit + r.closing_credit) } : r,
      )
      stubTrialBalances(rows, rows)

      const result = await declare(true, [{ '3010': 1_000, '8910': 0, '2510': -206, '2099': -794 }])

      expect(result.ink2r).toMatchObject({ '7410': 0, '7450': 0 })
      expect(result.sruBlockers).toEqual([])
      expect(emptiedWarning(result.warnings)).toEqual([
        expect.stringMatching(/^Resultatkonton med 1 206,00 kr bokfört under året står på noll, och de övriga har 0,00 kr kvar\. .*bara konto 2099\./),
      ])
    })

    it('warns when a late cost was booked after it, which our own year-end run then closed', async () => {
      // 3010 and 5010 emptied against 2098 and 2512, then a bank fee of 45.
      const preClosing = [
        { ...row('3010', 'Försäljning', 0), ...emptied(700_000) },
        { ...row('5010', 'Lokalhyra', 0), ...emptied(200_000) },
        row('6570', 'Bankkostnader', 45),
        row('1930', 'Bank', 499_955),
        row('2098', 'Vinst från föregående år', -397_000),
        row('2512', 'Beräknad inkomstskatt', -103_000),
      ]
      const closed = [...preClosing, row('8999', 'Årets resultat', -45), row('2099', 'Årets resultat', 45)]
      stubTrialBalances(closed, preClosing)

      const result = await declare(true, [
        { '3010': 700_000, '5010': -200_000, '2512': -103_000, '2098': -397_000 },
        { '8999': -45, '2099': 45 },
      ])

      expect(result.ink2r).toMatchObject({ '7410': 0, '7550': 45 })
      expect(result.sruBlockers).toEqual([])
      expect(emptiedWarning(result.warnings)).toEqual([expect.stringMatching(/^Resultatkonton med 900 000,00 kr .* har 45,00 kr kvar\./)])
    })

    it("refuses it when 2099 also holds last year's result, though 8999 moved what is left of the income statement", async () => {
      // 3010 emptied against 2091 and the tax debt, then a bank fee of 45 closed through 8999.
      const preClosing = [
        { ...row('3010', 'Försäljning', 0), ...emptied(1_000) },
        row('6570', 'Bankkostnader', 45),
        row('1930', 'Bank', 1_255),
        row('2091', 'Balanserat resultat', -794),
        row('2512', 'Beräknad inkomstskatt', -206),
        row('2099', 'Årets resultat', -300),
      ]
      const closed = [...preClosing.slice(0, 5), row('2099', 'Årets resultat', -255), row('8999', 'Årets resultat', -45)]
      stubTrialBalances(closed, preClosing)

      const result = await declare(true, [{ '3010': 1_000, '2091': -794, '2512': -206 }, { '8999': -45, '2099': 45 }])

      expect(emptiedWarning(result.warnings)).toHaveLength(1)
      expect(result.sruBlockers).toEqual([expect.stringContaining(NOT_ON_2099)])
    })

    it('does not warn about a credited invoice, however large: nothing of it went to eget kapital', async () => {
      const rows = [...inOneVoucher(), { ...row('3001', 'Försäljning', 0), ...emptied(10_000) }]
      stubTrialBalances(rows, rows)

      const result = await declare(true)

      expect(emptiedWarning(result.warnings)).toEqual([])
      expect(result.sruBlockers).toEqual([])
    })

    it('does not warn about an account that was booked and taken back, beside larger ones', async () => {
      const rows = [...inOneVoucher(), { ...row('3001', 'Försäljning', 0), ...emptied(900) }]
      stubTrialBalances(rows, rows)

      expect(emptiedWarning((await declare(true)).warnings)).toEqual([])
    })

    it('warns also when it took them to 8999, and a second one took 8999 to 2099', async () => {
      const closed = [
        { ...row('3010', 'Försäljning', 0), ...emptied(1_000) },
        { ...row('8910', 'Skatt', 0), ...emptied(206) },
        row('1930', 'Bank', 1_000),
        row('2510', 'Skatteskuld', -206),
        row('2099', 'Årets resultat', -794),
        row('8999', 'Årets resultat', 0),
      ]
      // The second one is a result transfer, so this view leaves it out.
      const preClosing = [...closed.slice(0, 4), row('8999', 'Årets resultat', -794)]
      stubTrialBalances(closed, preClosing)

      const result = await declare(true, [{ '3010': 1_000, '8910': -206, '8999': -794 }, { '8999': 794, '2099': -794 }])

      expect(emptiedWarning(result.warnings)).toHaveLength(1)
      expect(result.sruBlockers).toEqual([expect.stringContaining(NOT_ON_2099)])
    })
  })

  it('does not warn about a remainder, or an empty income statement, once the result is fully in equity', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.warnings.some((w) => /finns kvar på resultatkontona|står på noll/.test(w))).toBe(false)
  })
})

describe('generateINK2Declaration: guards', () => {
  it('rejects a non-aktiebolag', async () => {
    const supabase = {
      from: (table: string) => {
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: { entity_type: 'enskild_firma', org_number: '5566778899' },
                  error: null,
                }),
              }),
            }),
          }
        }
        return makeSupabase().from(table)
      },
    }

    await expect(
      generateINK2Declaration(anySupabase(supabase), COMPANY_ID, PERIOD_ID),
    ).rejects.toThrow(/aktiebolag/i)
  })

  it('accepts an ekonomisk förening: the same INK2 return as an aktiebolag', async () => {
    const supabase = {
      from: (table: string) => {
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: {
                    company_name: 'Testkooperativet ek. för.',
                    org_number: '7696001234',
                    entity_type: 'ekonomisk_forening',
                    address_line1: 'Testgatan 1',
                    postal_code: '11122',
                    city: 'Stockholm',
                    email: 'test@example.com',
                  },
                  error: null,
                }),
              }),
            }),
          }
        }
        return makeSupabase().from(table)
      },
    }

    const result = await generateINK2Declaration(anySupabase(supabase), COMPANY_ID, PERIOD_ID)
    expect(result.fiscalYear.id).toBe(PERIOD_ID)
    expect(result.ink2r).toBeDefined()
    expect(result.ink2s).toBeDefined()
  })

  it('warns an ekonomisk förening about the 4.3c add-back until it is entered', async () => {
    const forening = () => ({
      from: (table: string) => {
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: { entity_type: 'ekonomisk_forening', company_name: 'Kooperativet', org_number: '7696001234' },
                  error: null,
                }),
              }),
            }),
          }
        }
        return makeSupabase().from(table)
      },
    })
    const membershipItem = {
      sourceKey: 'account:3901',
      source: 'detected' as const,
      adjustmentType: 'non_taxable_income' as const,
      description: 'Medlemsavgifter',
      accountNumber: '3901',
      amount: 12_000,
      included: true,
    }
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [membershipItem],
      nonDeductibleExpenses: 0,
      nonTaxableIncome: 12_000,
      deficitCarryforward: 0,
    })
    const withoutAddBack = await generateINK2Declaration(anySupabase(forening()), COMPANY_ID, PERIOD_ID)
    expect(withoutAddBack.warnings.some((w) => w.includes('4.3c'))).toBe(true)
    expect(withoutAddBack.ink2s['7754']).toBe(12_000)

    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [
        membershipItem,
        {
          sourceKey: 'manual:non_deductible_expenses',
          source: 'manual',
          adjustmentType: 'non_deductible_expense',
          description: 'Ytterligare ej avdragsgilla kostnader',
          accountNumber: null,
          amount: 4_000,
          included: true,
        },
      ],
      nonDeductibleExpenses: 4_000,
      nonTaxableIncome: 12_000,
      deficitCarryforward: 0,
    })
    const withAddBack = await generateINK2Declaration(anySupabase(forening()), COMPANY_ID, PERIOD_ID)
    expect(withAddBack.warnings.some((w) => w.includes('4.3c'))).toBe(false)
    expect(withAddBack.ink2s['7653']).toBe(4_000)
  })

  it.each([
    ['a closed year', true, 'rätta då det inskrivna beloppet i bokslutet (Dispositioner) om räkenskapsåret kan öppnas igen (Inställningar > Bokföring och skatt > Räkenskapsår), eller dra av den från punkt 4.3c i deklarationen. Vid filöverföring', 'med det lägre beloppet. Annars stämmer det, och inget behöver ändras.'],
    ['an open year', false, 'dra då av den från det inskrivna beloppet under Skattemässiga justeringar i bokslutets steg Dispositioner. Annars', 'och frågan försvinner när justeringarna sparas igen.'],
  ])('asks in %s whether a cost booked on 6072 after the save is the one typed by hand, which 4.3 c counts beside it', async (_year, isClosed, wayOut, otherwise) => {
    const cost = {
      sourceKey: 'account:6072',
      source: 'detected' as const,
      adjustmentType: 'non_deductible_expense' as const,
      description: 'Representation, ej avdragsgill',
      accountNumber: '6072',
      amount: 5_000,
      included: true,
      sinceSaved: 5_000,
    }
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [
        cost,
        { ...cost, sourceKey: 'manual:non_deductible_expenses', source: 'manual', accountNumber: null, sinceSaved: undefined },
      ],
      nonDeductibleExpenses: 10_000,
      nonTaxableIncome: 0,
      deficitCarryforward: 0,
    })
    const declaration = await generateINK2Declaration(anySupabase(makeSupabase({ isClosed })), COMPANY_ID, PERIOD_ID)
    expect(declaration.ink2s['7653']).toBe(10_000)
    const [question, ...more] = plain(declaration.warnings).filter((w) => w.includes('på konto 6072 var inte med när'))
    expect(more).toEqual([])
    expect(question).toContain('5 000 kr på konto 6072 var inte med när 5 000 kr sparades under Ytterligare ej avdragsgilla kostnader')
    expect(question).toContain(`Är det samma kostnad räknas den dubbelt: ${wayOut}`)
    expect(question.endsWith(otherwise)).toBe(true)
  })

  it('rejects an ideell förening (INK3, not modelled)', async () => {
    const supabase = {
      from: (table: string) => {
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: { entity_type: 'ideell_forening', org_number: '5566778899' },
                  error: null,
                }),
              }),
            }),
          }
        }
        return makeSupabase().from(table)
      },
    }

    await expect(
      generateINK2Declaration(anySupabase(supabase), COMPANY_ID, PERIOD_ID),
    ).rejects.toThrow(/aktiebolag and ekonomisk förening/i)
  })

  it('warns about a BAS account with no SRU mapping', async () => {
    const withUnmapped = [
      ...PRE_CLOSING_ROWS,
      row('1305', 'Okänt konto', 1_000),
    ]
    stubTrialBalances(withUnmapped, withUnmapped)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.warnings.some((w) => w.includes('1305'))).toBe(true)
  })

  it('does not warn about an unmapped account with no balance', async () => {
    const withUnmapped = [...PRE_CLOSING_ROWS, row('1305', 'Okänt konto', 0)]
    stubTrialBalances(withUnmapped, withUnmapped)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.warnings.some((w) => w.includes('1305'))).toBe(false)
  })
})

describe('generateINK2Declaration: cross-surface self-check', () => {
  it('warns when the declared result disagrees with the booked 2099', async () => {
    // Exactly the shape a customer reported on 2026-07-29: the form said
    // 0 kr while the books carried 442 000 kr on 2099. Nothing warned then,
    // because the balance sheet still tied out on its own.
    const zeroedIncome = CLOSED_ROWS
    stubTrialBalances(CLOSED_ROWS, zeroedIncome)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7450']).toBe(0)
    expect(result.warnings.some((w) => w.includes('stämmer inte med det bokförda resultatet'))).toBe(true)
  })

  it('stays silent when the declaration agrees with the books', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7450']).toBe(442_000)
    expect(result.warnings.some((w) => w.includes('stämmer inte med det bokförda resultatet'))).toBe(false)
  })

  it('does not fire on an open year, where 2099 is legitimately empty', async () => {
    stubTrialBalances(PRE_CLOSING_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.warnings.some((w) => w.includes('stämmer inte med det bokförda resultatet'))).toBe(false)
  })
})

describe('generateINK2Declaration: whole-krona drift (#2597)', () => {
  // All three repro sums from #2597, their negative counterparts, and clean
  // controls. Check the exported field as well as the calculation result.
  it.each([
    { balances: [1033.54, 1203.03, 259.43], expected: 2496 },
    { balances: [1668.37, 210.04, 132.59], expected: 2011 },
    { balances: [1686, 1275.82, 688.18], expected: 3650 },
    { balances: [-1033.54, -1203.03, -259.43], expected: -2496 },
    { balances: [-1668.37, -210.04, -132.59], expected: -2011 },
    { balances: [-1686, -1275.82, -688.18], expected: -3650 },
    { balances: [1000, 1200, 296], expected: 2496 },
    { balances: [1000, 1200, 295.99], expected: 2495 },
    { balances: [-1000, -1200, -295.99], expected: -2495 },
    { balances: [0, 0, 0], expected: 0 },
  ])('files revenue $balances as $expected kronor', async ({ balances, expected }) => {
    const revenue = [
      ...PRE_CLOSING_ROWS.filter((r) => r.account_number !== '3001'),
      row('3001', 'Försäljning varor', -balances[0]),
      row('3002', 'Försäljning tjänster', -balances[1]),
      row('3003', 'Försäljning övrigt', -balances[2]),
    ]
    stubTrialBalances(CLOSED_ROWS, revenue)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(result.ink2r['7410']).toBe(expected)
    expect(result.breakdown['7410'].total).toBe(expected)

    const { blanketterSru } = sruOf(result)
    expect(validateInk2BlanketterSru(blanketterSru)).toEqual({ isValid: true, errors: [] })
    const revenueFields = blanketterSru.split('\r\n').filter((line) => line.startsWith('#UPPGIFT 7410 '))
    expect(revenueFields).toEqual(expected === 0 ? [] : [`#UPPGIFT 7410 ${expected}`])
  })
})

describe('generateINK2Declaration: rows filed beside 4.3c and 4.5c (4.3b, 4.5b)', () => {
  it('files write-downs of financial assets on 4.3b and dividends on 4.5b, the totals unchanged', async () => {
    vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue({
      items: [],
      nonDeductibleExpenses: 34_000,
      nonTaxableIncome: 12_000,
      deficitCarryforward: 0,
      financialWriteDowns: 30_000,
      dividends: 10_000,
    })

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2s['7652']).toBe(30_000)
    expect(result.ink2s['7653']).toBe(4_000)
    expect(result.ink2s['7753']).toBe(10_000)
    expect(result.ink2s['7754']).toBe(2_000)
    // 442 000 + 60 000 tax + 34 000 - 12 000.
    expect(result.ink2s['7670']).toBe(524_000)
    const sru = sruOf(result).blanketterSru
    expect(sru).toContain('#UPPGIFT 7652 30000')
    expect(sru).toContain('#UPPGIFT 7653 4000')
    expect(sru).toContain('#UPPGIFT 7753 10000')
    expect(sru).toContain('#UPPGIFT 7754 2000')
    expect(validateInk2BlanketterSru(sru).errors).toEqual([])
  })
})

describe('generateINK2Declaration: uppräkning on återförda periodiseringsfonder (INK2S 4.6d)', () => {
  /** A 2019 fond of 60 000 held at the year's start and återförd in this bokslut (8819). */
  function withReturnedFond(rows: TrialBalanceRow[], preClosing: boolean): TrialBalanceRow[] {
    return [
      ...rows,
      { ...row('2129', 'Periodiseringsfond 2019', 0), opening_credit: 60_000, period_debit: 60_000 },
      row('8819', 'Återföring från periodiseringsfonder', preClosing ? -60_000 : 0),
      // The återföring sits in the result, so the closed books carry it on 2099.
    ].map((r) => (!preClosing && r.account_number === '2099' ? row('2099', 'Årets resultat', -502_000) : r))
  }

  it('adds 4 % of a fond set aside for 2019 to the taxable result and files it on 7673', async () => {
    stubTrialBalances(withReturnedFond(CLOSED_ROWS, false), withReturnedFond(PRE_CLOSING_ROWS, true))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    // The återföring is in the result (7420); 4.6d adds only the 4 %: 2 400.
    expect(result.ink2r['7420']).toBe(60_000)
    expect(result.ink2s['7673']).toBe(2_400)
    // 502 000 + 60 000 tax + 4 000 non-deductible + 60 000 x 1,96 % schablonintäkt (1 176) + 2 400.
    expect(result.ink2s['7654']).toBe(1_176)
    expect(result.ink2s['7670']).toBe(569_576)
    const sru = sruOf(result).blanketterSru
    expect(sru).toContain('#UPPGIFT 7673 2400')
    expect(result.warnings.join(' ')).not.toMatch(/4\.6d/)
  })

  it('files nothing on 7673 for a fond moved to another fond account', async () => {
    // Booked on 2020 by mistake, moved to 2021 this year: nothing on 8819.
    const moved = [
      { ...row('2120', 'Periodiseringsfond 2020', 0), opening_credit: 60_000, period_debit: 60_000 },
      row('2121', 'Periodiseringsfond 2021', -60_000),
    ]
    stubTrialBalances([...CLOSED_ROWS, ...moved], [...PRE_CLOSING_ROWS, ...moved])

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7420']).toBe(0)
    expect(result.ink2s['7673']).toBe(0)
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 7673')
    expect(plain(result.warnings)).toContainEqual(expect.stringContaining('har minskat med 60000 kr'))
  })

  it('says that a fond moved this year and återförd from its new account can have another uppräkning', async () => {
    // Set aside for 2020 but booked on 2121: moved to 2120, then återförd over 8819.
    const returned = [
      { ...row('2121', 'Periodiseringsfond 2021', 0), opening_credit: 60_000, period_debit: 60_000 },
      { ...row('2120', 'Periodiseringsfond 2020', 0), period_debit: 60_000, period_credit: 60_000 },
    ]
    stubTrialBalances(
      [...CLOSED_ROWS, ...returned],
      [...PRE_CLOSING_ROWS, ...returned, row('8819', 'Återföring från periodiseringsfond', -60_000)],
    )
    const head = { id: 'move', entry_date: '2025-06-30', voucher_series: 'A', voucher_number: 7, reverses_id: null }
    vi.mocked(fetchEntryLines).mockResolvedValueOnce([
      { account_number: '2121', debit_amount: 60_000, credit_amount: 0, journal_entries: head },
      { account_number: '2120', debit_amount: 0, credit_amount: 60_000, journal_entries: head },
    ] as never)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2s['7673']).toBe(0)
    expect(plain(result.warnings)).toContainEqual(
      expect.stringMatching(/60000 kr från konto 2121 till konto 2120.*det gamla kontot: 0 kr\. Det nya kontot ger ett annat belopp, 2400 kr\./),
    )
  })

  it.each([
    [30_000, 1_200, /60000 kr.*bara minskat med 30000 kr.*på minskningen: 1200 kr.*ska den vara 2400 kr/],
    // As much as was återfört, or more: no fond falls, and nothing else says that one was återförd.
    [80_000, 0, /60000 kr.*inte minskat.*på minskningen: 0 kr.*ska den vara 2400 kr/],
  ])('says that 4.6d can be too low when %d kr is set aside on the account of a fond that is återförd', async (setAside, filed, warning) => {
    // Set aside for 2020 and återförd in full over 8819, with this year's avsättning on 2120 too.
    const fond = {
      ...row('2120', 'Periodiseringsfond 2020', -setAside),
      opening_credit: 60_000,
      period_debit: 60_000,
    }
    stubTrialBalances(
      [...CLOSED_ROWS, fond],
      [
        ...PRE_CLOSING_ROWS.map((r) => (r.account_number === '8811' ? row('8811', r.account_name, 100_000 + setAside) : r)),
        fond,
        row('8819', 'Återföring från periodiseringsfonder', -60_000),
      ],
    )

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7420']).toBe(60_000)
    expect(result.ink2s['7673']).toBe(filed)
    expect(plain(result.warnings)).toContainEqual(expect.stringMatching(warning))
  })

  it('leaves 4.6d to the user when the fond year cannot be told, and says so', async () => {
    stubTrialBalances(withReturnedFond(CLOSED_ROWS, false), withReturnedFond(PRE_CLOSING_ROWS, true))

    // A brutet år with no 2018/19 year in the books: 2129 may be a 2018/19
    // fond (106 %) or a calendar 2019 one (104 %).
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ periodStart: '2024-07-01', periodEnd: '2025-06-30' })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.ink2s['7673']).toBe(0)
    expect(result.warnings).toContainEqual(expect.stringMatching(/2018-07-01 eller 2019-01-01.*punkt 4\.6d/))
  })
})

describe('generateINK2Declaration: särskild löneskatt (INK2 1.4)', () => {
  it('files the pension premiums as the underlag on page 1', async () => {
    const pension = [row('7411', 'Premier för kollektiva pensionsförsäkringar', 50_000), row('7533', 'Särskild löneskatt för pensionskostnader', 12_130)]
    stubTrialBalances([...CLOSED_ROWS, ...pension.map((r) => row(r.account_number, r.account_name, 0))], [...PRE_CLOSING_ROWS, ...pension])

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2['7132']).toBe(50_000)
    expect(result.ink2['7133']).toBe(0)
    const sru = sruOf(result).blanketterSru
    const page1 = sru.split('#BLANKETT INK2R-')[0]
    expect(page1).toContain('#UPPGIFT 7132 50000')
    expect(result.warnings.join(' ')).not.toMatch(/punkt 1\.4/)
  })

  it('files no underlag without pension costs', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(result.ink2['7132']).toBe(0)
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 7132')
  })
})

describe('generateINK2Declaration: the booked tax against the declared överskott', () => {
  const TAX_WARNING = 'Skatten är bokförd på ett annat underlag än deklarationen'

  it('warns when 8910 is not 20,6 % of the declared överskott', async () => {
    // The fixture books 60 000 kr on an överskott of 506 000 kr (tax 104 236 kr).
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(result.warnings).toContainEqual(expect.stringContaining(TAX_WARNING))
    expect(result.warnings).toContainEqual(expect.stringContaining('(konto 8900 och 8910-8919) är 60000 kr'))
    expect(result.warnings).toContainEqual(expect.stringContaining('är 104236 kr'))
  })

  it('stays silent when the booked tax is the tax on the declared överskott', async () => {
    // Tax T on a result R before tax of 502 000 + 4 000 non-deductible:
    // T = 20,6 % of 506 000 = 104 236, so the result after tax is 401 764.
    const consistent = (rows: TrialBalanceRow[]) =>
      rows.map((r) => {
        if (r.account_number === '8910' && r.closing_debit > 0) return row('8910', r.account_name, 104_236)
        if (r.account_number === '2512') return row('2512', r.account_name, -104_236)
        if (r.account_number === '2099' && r.closing_credit > 0) return row('2099', r.account_name, -397_764)
        if (r.account_number === '1930') return row('1930', r.account_name, 610_000 + 44_236 - 44_236)
        return r
      })
    stubTrialBalances(consistent(CLOSED_ROWS), consistent(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7528']).toBe(104_236)
    expect(result.warnings.some((w) => w.includes(TAX_WARNING))).toBe(false)
  })

  describe('with an underlag for skattereduktion för gåva in 1.16', () => {
    // 104 236 kr less 2 060 kr (20,6 % of 10 000 kr) is 102 176 kr.
    const booking = (tax: number) => (rows: TrialBalanceRow[]) =>
      rows.map((r) => {
        if (r.account_number === '8910' && r.closing_debit > 0) return row('8910', r.account_name, tax)
        if (r.account_number === '2512') return row('2512', r.account_name, -tax)
        return r
      })
    const declare = (tax: number, year: { isClosed?: boolean; periodStart?: string; periodEnd?: string } = {}) => {
      stubTrialBalances(booking(tax)(CLOSED_ROWS), booking(tax)(PRE_CLOSING_ROWS))
      return generateINK2Declaration(
        anySupabase(makeSupabase({ periodStart: '2026-01-01', periodEnd: '2026-12-31', ...year, fieldValues: { '8041': true, '8045': true, '1581': 10_000 } })),
        COMPANY_ID,
        PERIOD_ID,
      )
    }

    it('stays silent on the tax after the reduction, and on the tax a year closed before 1.16 was filled in carries', async () => {
      for (const tax of [102_176, 104_236]) {
        const result = await declare(tax)
        expect(result.ink2['7104']).toBe(506_000)
        expect(result.warnings.some((w) => w.includes(TAX_WARNING))).toBe(false)
      }
    })

    it('warns about the tax before the reduction while the year is open, as the bokslut does', async () => {
      const warned = async (tax: number, year: Parameters<typeof declare>[1]) =>
        (await declare(tax, year)).warnings.some((w) => w.includes(TAX_WARNING))
      expect(await warned(104_236, { isClosed: false })).toBe(true)
      expect(await warned(102_176, { isClosed: false })).toBe(false)
      // A gåva can have been paid after 31 October: any part of the reduction can be the year's.
      const october = { isClosed: false, periodStart: '2025-11-01', periodEnd: '2026-10-31' }
      expect(await warned(104_236, october)).toBe(false)
      expect(await warned(103_200, october)).toBe(false)
      expect(await warned(101_000, october)).toBe(true)
    })

    it('warns about any other tax, with both figures', async () => {
      const result = await declare(95_000)
      expect(result.warnings).toContainEqual(
        expect.stringContaining('är 104236 kr, och 102176 kr efter skattereduktionen för gåva i punkt 1.16. Skatten är bokförd'),
      )
    })
  })

  it('reads the tax booked on an underkonto of 8910 as the year\'s tax', async () => {
    const onUnderkonto = (rows: TrialBalanceRow[]) =>
      rows.map((r) => {
        if (r.account_number === '8910' && r.closing_debit > 0) return row('8911', r.account_name, 104_236)
        if (r.account_number === '2512') return row('2512', r.account_name, -104_236)
        if (r.account_number === '2099' && r.closing_credit > 0) return row('2099', r.account_name, -397_764)
        return r
      })
    stubTrialBalances(onUnderkonto(CLOSED_ROWS), onUnderkonto(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7528']).toBe(104_236)
    expect(result.warnings.some((w) => w.includes(TAX_WARNING))).toBe(false)
  })

  it('does not read an earlier year\'s tax on 8920 as the year\'s tax', async () => {
    const consistent = (rows: TrialBalanceRow[]) =>
      rows.map((r) => {
        if (r.account_number === '8910' && r.closing_debit > 0) return row('8910', r.account_name, 104_236)
        if (r.account_number === '2512') return row('2512', r.account_name, -104_236)
        return r
      })
    const earlierYearTax = [row('8920', 'Skatt på grund av ändrad beskattning', 5_000), row('2510', 'Skatteskulder', -5_000)]
    stubTrialBalances(consistent(CLOSED_ROWS), [...consistent(PRE_CLOSING_ROWS), ...earlierYearTax])

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7528']).toBe(109_236)
    expect(result.warnings.some((w) => w.includes(TAX_WARNING))).toBe(false)
  })

  it('stays silent in an open year whose tax is not booked yet', async () => {
    const untaxed = (rows: TrialBalanceRow[]) => rows.filter((r) => r.account_number !== '8910' && r.account_number !== '2512')
    stubTrialBalances(untaxed(PRE_CLOSING_ROWS), untaxed(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.warnings.some((w) => w.includes(TAX_WARNING))).toBe(false)
  })
})

describe('generateINK2Declaration: the SRU file is refused when the form does not tie', () => {
  it('refuses a closed year whose income statement is the closed one, 0 kr beside the booked result', async () => {
    stubTrialBalances(CLOSED_ROWS, CLOSED_ROWS)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toEqual([expect.stringContaining('stämmer inte med det bokförda resultatet på konto 2099')])
    expect(() => generateSRUSubmission(result)).toThrow(Ink2SruBlockedError)
  })

  it('refuses an account no SRU field takes', async () => {
    // 1 000 kr moved from the bank to 1395, which no INK2R field takes.
    const withUnmapped = (rows: TrialBalanceRow[]) => [
      ...rows.map((r) => (r.account_number === '1930' ? row('1930', r.account_name, 609_000) : r)),
      row('1395', 'Övriga långfristiga fordringar', 1_000),
    ]
    stubTrialBalances(withUnmapped(CLOSED_ROWS), withUnmapped(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toContainEqual(expect.stringContaining('Konto 1395'))
    expect(() => generateSRUSubmission(result)).toThrow(Ink2SruBlockedError)
  })

  it('refuses a company without postnummer and postort instead of writing placeholders in INFO.SRU', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ address: { postal_code: null, city: null } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.sruBlockers).toEqual([expect.stringContaining('Företagsuppgifterna saknar postnummer och postort.')])
    expect(result.warnings[0]).toBe(result.sruBlockers[0])
    expect(() => generateSRUSubmission(result)).toThrow(Ink2SruBlockedError)
  })

  it('refuses a net credit on 8811 instead of filing a negative 3.22 (7525, Numeriskt_B)', async () => {
    // An återföring booked on 8811 (avsättning) instead of 8819: 8811 nets
    // to a 40 000 credit. The books still tie; only the field cannot be filed.
    // The 140 000 swing lands on the bank and, once closed, on 2099.
    const reversedOn8811 = (rows: TrialBalanceRow[], preClosing: boolean) =>
      rows.map((r) => {
        if (r.account_number === '8811') return row('8811', r.account_name, preClosing ? -40_000 : 0)
        if (r.account_number === '1930') return row('1930', r.account_name, 750_000)
        if (r.account_number === '2099') return row('2099', r.account_name, preClosing ? 0 : -582_000)
        return r
      })
    stubTrialBalances(reversedOn8811(CLOSED_ROWS, false), reversedOn8811(PRE_CLOSING_ROWS, true))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.ink2r['7525']).toBe(-40_000)
    expect(result.ink2r['7420']).toBe(0)
    expect(result.totals.aretsResultat).toBe(582_000)
    expect(result.sruBlockers).toEqual([
      expect.stringContaining('Punkt 3.22 Avsättning till periodiseringsfond blir -40000 kr: konto 8811 har ett kreditsaldo netto'),
    ])
    expect(result.sruBlockers[0]).toContain('konto 8819')
    expect(result.warnings[0]).toBe(result.sruBlockers[0])
    expect(() => generateSRUSubmission(result)).toThrow(Ink2SruBlockedError)
  })

  it('refuses a postnummer that is not five digits', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ address: { postal_code: '1112', city: 'Stockholm' } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.sruBlockers).toEqual([expect.stringContaining('Postnumret 1112 i företagsuppgifterna är inte fem siffror.')])
  })

  it('files the books that tie', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toEqual([])
    expect(generateSRUSubmission(result).blanketterSru).toContain('#UPPGIFT 7104')
  })

  // Every row of the form drops its own öre. These books tie to the öre, but
  // the rows add up to a result 5 kr and a balance sheet 4 kr from them.
  describe('books with öre in many rows', () => {
    const RESULT = 316_995.5
    const PRE_CLOSING_ORE: Record<string, number> = {
      '1220': 40_000.9, '1460': 10_000.9, '1510': 60_000.9, '1790': 5_000.9, '1930': 301_991.9,
      '2081': -25_000, '2440': -15_000, '2512': -60_000,
      '3001': -700_000, '4010': 100_000.9, '5010': 100_000.9, '7010': 100_000.9, '7832': 20_000.9, '8410': 3_000.9, '8910': 60_000,
    }
    const rowsOf = (balances: Record<string, number>) =>
      Object.entries(balances).map(([account, balance]) => row(account, `Konto ${account}`, balance))
    const closedBooks = (changes: Record<string, number> = {}) =>
      rowsOf({
        ...Object.fromEntries(Object.entries(PRE_CLOSING_ORE).map(([account, balance]) => [account, account < '3' ? balance : 0])),
        '2099': -RESULT,
        ...changes,
      })

    it('files a closed year, its rows and sums as before', async () => {
      stubTrialBalances(closedBooks(), rowsOf(PRE_CLOSING_ORE))

      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

      expect(result.sruBlockers).toEqual([])
      expect(result.warnings.filter((w) => /inte i balans|stämmer inte med det bokförda resultatet/.test(w))).toEqual([])
      expect(result.ink2r['7450']).toBe(317_000)
      expect(result.totals).toMatchObject({ totalAssets: 416_991, totalEquityLiabilities: 416_995, aretsResultat: 317_000 })
      expect(result.resultWithOre).toBe(RESULT)
      expect(result.resultNotInEquity).toBe(0)
    })

    it('files a year whose tax and result transfer are one verifikat, which both views hold', async () => {
      const oneVoucher = rowsOf({ ...PRE_CLOSING_ORE, '2099': -RESULT, '8999': RESULT })
      stubTrialBalances(oneVoucher, oneVoucher)

      const result = await generateINK2Declaration(anySupabase(makeSupabase({ closingEntryId: null })), COMPANY_ID, PERIOD_ID)

      expect(result.sruBlockers).toEqual([])
      expect(result.totals).toMatchObject({ totalAssets: 416_991, totalEquityLiabilities: 416_995, aretsResultat: 317_000 })
    })

    it('files an open year, whose result is still on the result accounts', async () => {
      stubTrialBalances(rowsOf(PRE_CLOSING_ORE), rowsOf(PRE_CLOSING_ORE))

      const result = await generateINK2Declaration(
        anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })),
        COMPANY_ID,
        PERIOD_ID,
      )

      expect(result.sruBlockers).toEqual([])
      expect(result.totals).toMatchObject({ totalAssets: 416_991, totalEquityLiabilities: 417_000 })
      expect(result.resultNotInEquity).toBe(RESULT)
    })

    it('has nothing left to move when a koncernbidrag takes the whole result, though the rows add up to 5 kr', async () => {
      // 8830 takes the profit, owed to the parent on 2860: no result, so no resultatavslut to find either.
      const bidrag = { '2860': -RESULT, '8830': RESULT }
      stubTrialBalances(closedBooks({ '2099': 0, '2860': -RESULT }), rowsOf({ ...PRE_CLOSING_ORE, ...bidrag }))

      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

      expect(result.ink2r['7450']).toBe(5)
      expect(result.sruBlockers).toEqual([])
      expect(result.resultNotInEquity).toBe(0)
    })

    it.each([
      ['3 kr less', -3, '316 992,50 kr). Differensen är 3,00 kr'],
      // What the form says in whole kronor: the dropped öre hid this one.
      ['4,50 kr more', 4.5, '317 000,00 kr). Differensen är 4,50 kr'],
    ])('refuses a 2099 that holds %s than the result, and says by how much', async (_difference, difference, booked) => {
      // The bank takes the difference, so the balance sheet ties and only the result does not.
      const bank = PRE_CLOSING_ORE['1930'] + difference
      stubTrialBalances(closedBooks({ '2099': -(RESULT + difference), '1930': bank }), rowsOf(PRE_CLOSING_ORE))
      const verifikat = [{ '8999': RESULT, '2099': -(RESULT + difference), '1930': difference }]

      const result = await generateINK2Declaration(anySupabase(makeSupabase({ verifikat })), COMPANY_ID, PERIOD_ID)

      expect(result.ink2r['7450']).toBe(317_000)
      expect(plain(result.sruBlockers)).toEqual([
        expect.stringContaining(`(316 995,50 kr) stämmer inte med det bokförda resultatet på konto 2099 (${booked}`),
      ])
    })

    it('refuses a balance sheet that is 3 kr apart, and names the difference in the books', async () => {
      stubTrialBalances(closedBooks({ '1930': 301_994.9 }), rowsOf({ ...PRE_CLOSING_ORE, '1930': 301_994.9 }))

      const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

      expect(plain(result.sruBlockers)).toEqual([
        'Balansräkningen är inte i balans. Tillgångar: 416 998,50 kr, eget kapital och skulder: 416 995,50 kr. Differensen är 3,00 kr, före avrundning till hela kronor.',
      ])
    })
  })
})

describe('generateINK2Declaration: upplysningar om årsredovisningen (INK2S 8040/8041, 8044/8045)', () => {
  // SFL 31 kap. 9 §; SKV 294, "Upplysning om årsredovisning". Both are the
  // company's answers: the file carries one box of each answered pair and
  // nothing for an unanswered one.
  it('files the answered boxes, one of each pair', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ fieldValues: { '8040': true, '8044': true } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.arsredovisningUpplysningar).toEqual({ uppdragstagare: true, revision: true })
    const blanketter = generateSRUSubmission(result).blanketterSru
    expect(blanketter).toContain('#UPPGIFT 8040 X')
    expect(blanketter).toContain('#UPPGIFT 8044 X')
    expect(blanketter).not.toMatch(/#UPPGIFT 804[15] /)
  })

  it('files neither box of an unanswered pair and says so, without refusing the file', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase({ fieldValues: null })), COMPANY_ID, PERIOD_ID)

    expect(result.arsredovisningUpplysningar).toEqual({ uppdragstagare: null, revision: null })
    expect(result.warnings).toContainEqual(expect.stringContaining('Upplysningarna om årsredovisningen är inte besvarade'))
    // The year-end step opens only while the year can be closed: the warning names the page that always asks.
    expect(result.warnings).toContainEqual(expect.stringContaining('Svara under Kontrollera på sidan Inkomstdeklaration'))
    expect(result.sruBlockers).toEqual([])
    expect(generateSRUSubmission(result).blanketterSru).not.toMatch(/#UPPGIFT 804[0145] /)
  })

  it('files no revision box for an ekonomisk förening that has not answered: the product decides no default', async () => {
    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ entityType: 'ekonomisk_forening', fieldValues: { '8041': true } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.arsredovisningUpplysningar.revision).toBeNull()
    expect(generateSRUSubmission(result).blanketterSru).not.toMatch(/#UPPGIFT 804[45] /)
  })
})

describe('generateINK2Declaration: 4.21 Pensionskostnader (8022), confirmed by the user', () => {
  // SKV 294: "Vid punkt 4.21 ska du ange företagets samtliga pensionskostnader.
  // Du ska dock inte ta med den särskilda löneskatten."
  const withPension = [
    ...PRE_CLOSING_ROWS,
    row('7411', 'Premier för kollektiva pensionsförsäkringar', 12_000),
    row('7533', 'Särskild löneskatt för pensionskostnader', 2_911),
  ]

  it('proposes the pension costs without the särskild löneskatt and files nothing until they are confirmed', async () => {
    stubTrialBalances(CLOSED_ROWS, withPension)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.confirmedFigures).toContainEqual(
      expect.objectContaining({ code: '8022', proposal: 12_000, accounts: ['7411'], confirmed: null }),
    )
    expect(result.warnings).toContainEqual(
      expect.stringContaining('Punkt 4.21 Pensionskostnader (som ingår i p. 3.8) är inte bekräftad. Bokföringen ger 12000 kr'),
    )
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 8022 ')
  })

  it('files the amount the user confirmed or changed', async () => {
    stubTrialBalances(CLOSED_ROWS, withPension)

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ fieldValues: { '8041': true, '8045': true, '8022': 10_000 } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.warnings.join(' ')).not.toContain('Punkt 4.21')
    expect(sruOf(result).blanketterSru).toContain('#UPPGIFT 8022 10000')
  })

  it('asks nothing for a year without pension costs', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.confirmedFigures.find((figure) => figure.code === '8022')).toMatchObject({ proposal: 0, confirmed: null })
    expect(result.warnings.join(' ')).not.toContain('Punkt 4.21')
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 8022 ')
  })
})

describe('generateINK2Declaration: what the books show the declaration needs outside the file', () => {
  it('warns a company with a building about the pre-filled property underlag, without refusing the file', async () => {
    // 100 000 kr of the bank moved to 1110 Byggnader.
    const withBuilding = (rows: TrialBalanceRow[]) => [
      ...rows.map((r) => (r.account_number === '1930' ? row('1930', r.account_name, 510_000) : r)),
      row('1110', 'Byggnader', 100_000),
    ]
    stubTrialBalances(withBuilding(CLOSED_ROWS), withBuilding(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.warnings).toContainEqual(expect.stringContaining('Konto 1110 visar byggnader eller mark.'))
    expect(result.sruBlockers).toEqual([])
  })
})

describe('generateINK2Declaration: 4.20 Lån från aktieägare (8026), confirmed by the user', () => {
  // SKV 294: "De belopp som ska anges är i princip de som enligt
  // BAS-kontoplanen bokförs på kontona 2393 ... och 2893 ...".
  const withOwnerLoan = (rows: TrialBalanceRow[]) => [
    ...rows.map((r) => (r.account_number === '1930' ? row('1930', r.account_name, 650_000) : r)),
    row('2893', 'Skulder till närstående personer, kortfristig del', -40_000),
  ]

  it('proposes the year-end debt on 2393 and 2893 and files nothing until it is confirmed', async () => {
    stubTrialBalances(withOwnerLoan(CLOSED_ROWS), withOwnerLoan(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.confirmedFigures[0]).toMatchObject({ code: '8026', ruta: '4.20', proposal: 40_000, accounts: ['2893'], confirmed: null })
    expect(result.warnings).toContainEqual(expect.stringContaining('Punkt 4.20 Lån från aktieägare (fysisk person) vid räkenskapsårets utgång är inte bekräftad.'))
    expect(sruOf(result).blanketterSru).not.toContain('#UPPGIFT 8026 ')
  })

  it('files the amount the user confirmed or changed', async () => {
    stubTrialBalances(withOwnerLoan(CLOSED_ROWS), withOwnerLoan(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ fieldValues: { '8041': true, '8045': true, '8026': 25_000 } })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.warnings.join(' ')).not.toContain('Punkt 4.20')
    expect(sruOf(result).blanketterSru).toContain('#UPPGIFT 8026 25000')
  })

  it('does not ask an ekonomisk förening, which has no aktieägare', async () => {
    stubTrialBalances(withOwnerLoan(CLOSED_ROWS), withOwnerLoan(PRE_CLOSING_ROWS))

    const result = await generateINK2Declaration(
      anySupabase(makeSupabase({ entityType: 'ekonomisk_forening' })),
      COMPANY_ID,
      PERIOD_ID,
    )

    expect(result.confirmedFigures.map((figure) => figure.code)).toEqual(['8022'])
    expect(result.warnings.join(' ')).not.toContain('Punkt 4.20')
  })
})

describe('generateINK2Declaration: 4.17 värdeminskningsavdrag på byggnader (8020), confirmed by the user', () => {
  it('proposes the deductions on the tax plans and files the amount the user confirmed', async () => {
    vi.mocked(loadAccumulatedTaxDeductions).mockResolvedValueOnce({
      buildings: { amount: 140_000, assets: ['Kontorshus'], withoutPlan: [] },
      landImprovements: { amount: 0, assets: [], withoutPlan: [] },
    })
    const unconfirmed = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(unconfirmed.confirmedFigures[0]).toMatchObject({ code: '8020', proposal: 140_000, confirmed: null })
    expect(sruOf(unconfirmed).blanketterSru).not.toContain('#UPPGIFT 8020 ')

    vi.mocked(loadAccumulatedTaxDeductions).mockResolvedValueOnce({
      buildings: { amount: 140_000, assets: ['Kontorshus'], withoutPlan: [] },
      landImprovements: { amount: 0, assets: [], withoutPlan: [] },
    })
    const confirmed = await generateINK2Declaration(
      anySupabase(makeSupabase({ fieldValues: { '8041': true, '8045': true, '8020': 138_000 } })),
      COMPANY_ID,
      PERIOD_ID,
    )
    expect(confirmed.warnings.join(' ')).not.toContain('Punkt 4.17')
    expect(sruOf(confirmed).blanketterSru).toContain('#UPPGIFT 8020 138000')
  })
})

describe('generateINK2Declaration: sales of shares (INK2S 4.7)', () => {
  // A vinst of 50 000 kr on 8221 Resultat vid försäljning av andelar i andra företag.
  const SALE_ROWS = [row('8221', 'Resultat vid försäljning av andelar i andra företag', -50_000)]
  const SALE = {
    entryId: 'aa000000-0000-4000-8000-000000000001',
    voucher: 'A7',
    date: '2025-06-10',
    description: 'Försäljning av aktier i Dotter AB',
    accounts: ['8221'],
    result: 50_000,
  }

  beforeEach(() => {
    stubTrialBalances(CLOSED_ROWS, [...PRE_CLOSING_ROWS, ...SALE_ROWS])
    vi.mocked(loadBookedShareSales).mockResolvedValue({ sales: [SALE], accounts: ['8221'], unexplained: 0 })
  })

  it('reads the sales from the pre-closing books of the period', async () => {
    await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(loadBookedShareSales).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      expect.objectContaining({ id: PERIOD_ID }),
      [...PRE_CLOSING_ROWS, ...SALE_ROWS],
    )
  })

  it('keeps the file back while the sale is unanswered and adjusts nothing for it', async () => {
    const declaration = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)
    expect(declaration.ink2s['7755']).toBe(0)
    // 442 000 + 50 000 årets resultat, 60 000 skatt and 4 000 ej avdragsgilla kostnader.
    expect(declaration.ink2s['7670']).toBe(556_000)
    expect(declaration.shareSales.sales).toEqual([{ ...SALE, answer: null }])
    expect(declaration.sruBlockers.some((b) => b.includes('Punkt 4.7 Avyttring av delägarrätter') && b.includes('A7'))).toBe(true)
    expect(() => generateSRUSubmission(declaration)).toThrow(Ink2SruBlockedError)
  })

  it('takes the vinst on näringsbetingade aktier out of the taxable result at 4.7 a and files it', async () => {
    const declaration = await generateINK2Declaration(
      anySupabase(makeSupabase({ shareSales: { [SALE.entryId]: 'naringsbetingad' } })),
      COMPANY_ID,
      PERIOD_ID,
    )
    expect(declaration.ink2s).toMatchObject({ '7650': 492_000, '7755': 50_000, '7658': 0, '7670': 506_000 })
    expect(declaration.ink2['7104']).toBe(506_000)
    expect(declaration.sruBlockers.some((b) => b.includes('4.7'))).toBe(false)
    const sru = sruOf(declaration).blanketterSru
    const ink2s = sru.slice(sru.indexOf('#BLANKETT INK2S-'))
    expect(ink2s).toContain('#UPPGIFT 7755 50000')
    expect(ink2s.indexOf('#UPPGIFT 7755')).toBeLessThan(ink2s.indexOf('#UPPGIFT 7670'))
  })

  it('files the confirmed taxable vinst on kapitalplaceringsaktier at 4.7 e', async () => {
    const basis = taxedSalesBasis([SALE], 0)
    const declaration = await generateINK2Declaration(
      anySupabase(
        makeSupabase({
          shareSales: { [SALE.entryId]: 'kapitalplacering' },
          fieldValues: { '8041': true, '8045': true, '7658': 45_000, '7757': 0 },
          confirmedAgainst: { '7658': basis, '7757': basis },
        }),
      ),
      COMPANY_ID,
      PERIOD_ID,
    )
    // 492 000 + 60 000 + 4 000, less the booked vinst (4.7 a), plus the taxable vinst (4.7 e).
    expect(declaration.ink2s).toMatchObject({ '7755': 50_000, '7658': 45_000, '7757': 0, '7670': 551_000 })
    expect(declaration.shareSales.figures.map((f) => [f.code, f.proposal, f.confirmed])).toEqual([
      ['7658', 50_000, 45_000],
      ['7757', 0, 0],
    ])
    expect(sruOf(declaration).blanketterSru).toContain('#UPPGIFT 7658 45000')
  })

  it('keeps the file back when 4.7 e and f were confirmed for another vinst', async () => {
    const basis = taxedSalesBasis([{ ...SALE, result: 30_000 }], 0)
    const declaration = await generateINK2Declaration(
      anySupabase(
        makeSupabase({
          shareSales: { [SALE.entryId]: 'kapitalplacering' },
          // Confirmed when the sale was booked at 30 000.
          fieldValues: { '8041': true, '8045': true, '7658': 30_000, '7757': 0 },
          confirmedAgainst: { '7658': basis, '7757': basis },
        }),
      ),
      COMPANY_ID,
      PERIOD_ID,
    )
    expect(declaration.ink2s).toMatchObject({ '7755': 50_000, '7658': 50_000, '7670': 556_000 })
    expect(declaration.sruBlockers.some((b) => b.includes('4.7 e') && b.includes('är inte bekräftade'))).toBe(true)
    expect(() => generateSRUSubmission(declaration)).toThrow(Ink2SruBlockedError)
  })

  it('adds the förlust earlier years did not deduct to the 4.7 f proposal of a taxed sale (IL 48 kap. 26 §)', async () => {
    vi.mocked(loadShareLossBroughtForward).mockResolvedValueOnce(20_000)
    const declaration = await generateINK2Declaration(
      anySupabase(makeSupabase({ shareSales: { [SALE.entryId]: 'kapitalplacering' } })),
      COMPANY_ID,
      PERIOD_ID,
    )
    expect(loadShareLossBroughtForward).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY_ID,
      expect.objectContaining({ id: PERIOD_ID, period_start: '2025-01-01' }),
    )
    expect(declaration.shareSales.figures.map((f) => [f.code, f.proposal])).toEqual([
      ['7658', 50_000],
      ['7757', 20_000],
    ])
  })

  it('counts a 4.7 f above 4.7 e as 4.7 e in the överskott, and keeps the file back', async () => {
    vi.mocked(loadShareLossBroughtForward).mockResolvedValueOnce(80_000)
    const basis = taxedSalesBasis([SALE], 80_000)
    const declaration = await generateINK2Declaration(
      anySupabase(
        makeSupabase({
          shareSales: { [SALE.entryId]: 'kapitalplacering' },
          fieldValues: { '8041': true, '8045': true, '7658': 50_000, '7757': 80_000 },
          confirmedAgainst: { '7658': basis, '7757': basis },
        }),
      ),
      COMPANY_ID,
      PERIOD_ID,
    )
    // 492 000 + 60 000 + 4 000, less the booked vinst (4.7 a); 4.7 e and f take each other out.
    expect(declaration.ink2s).toMatchObject({ '7755': 50_000, '7658': 50_000, '7757': 50_000, '7670': 506_000 })
    expect(declaration.ink2['7104']).toBe(506_000)
    expect(declaration.sruBlockers.some((b) => b.includes('Punkt 4.7 f (80000 kr) är större än punkt 4.7 e (50000 kr)'))).toBe(true)
    expect(() => generateSRUSubmission(declaration)).toThrow(Ink2SruBlockedError)
  })

  it('reads no earlier years for a sale that is not taxed', async () => {
    await generateINK2Declaration(
      anySupabase(makeSupabase({ shareSales: { [SALE.entryId]: 'naringsbetingad' } })),
      COMPANY_ID,
      PERIOD_ID,
    )
    expect(loadShareLossBroughtForward).not.toHaveBeenCalled()
  })
})


// The INK2 page's Kontrollera step lists these as passed: each only where
// the engine checked it and found nothing, never in a year it could not check.
describe('generateINK2Declaration: the checks that passed', () => {
  // A describe above plants a share sale; these books have none.
  beforeEach(() => {
    vi.mocked(loadBookedShareSales).mockResolvedValue(NO_BOOKED_SHARE_SALES)
    vi.mocked(loadShareLossBroughtForward).mockResolvedValue(0)
  })

  it('says all three passed for a closed year that ties and maps', async () => {
    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.sruBlockers).toEqual([])
    expect(result.passedChecks).toEqual(['balance', 'result', 'accounts'])
  })

  it('claims neither the balance sheet nor the result of a year not closed, whose result is not yet in equity', async () => {
    stubTrialBalances(PRE_CLOSING_ROWS, PRE_CLOSING_ROWS)

    const result = await generateINK2Declaration(anySupabase(makeSupabase({ closingEntryId: null, isClosed: false })), COMPANY_ID, PERIOD_ID)

    expect(result.passedChecks).toEqual(['accounts'])
  })

  it('does not say every account has a field while one has none', async () => {
    const extraRows = [row('1601', 'Fordran kortutgivare', 50_000), row('2899', 'Övriga skulder', -50_000)]
    stubTrialBalances([...CLOSED_ROWS, ...extraRows], [...PRE_CLOSING_ROWS, ...extraRows])

    const result = await generateINK2Declaration(anySupabase(makeSupabase({ accountSruCodes: { '1601': null } })), COMPANY_ID, PERIOD_ID)

    expect(result.passedChecks).not.toContain('accounts')
  })

  it('says neither ties nor maps while a class 9 account holds what the balance sheet lacks', async () => {
    const observation = [row('9999', 'Observationskonto', 500), row('2890', 'Övriga kortfristiga skulder', -500)]
    stubTrialBalances([...CLOSED_ROWS, ...observation], [...PRE_CLOSING_ROWS, ...observation])

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.passedChecks).toEqual(['result'])
  })

  it('does not say the balance sheet ties when both sides are at or under zero and still differ', async () => {
    // The balance warning keeps quiet when neither side is above zero; the passed check compares the totals itself.
    const rows = [row('2890', 'Övriga kortfristiga skulder', 500), row('9999', 'Observationskonto', -500)]
    stubTrialBalances(rows, rows)

    const result = await generateINK2Declaration(anySupabase(makeSupabase()), COMPANY_ID, PERIOD_ID)

    expect(result.totals.totalAssets).toBe(0)
    expect(result.totals.totalEquityLiabilities).toBe(-500)
    expect(result.passedChecks).not.toContain('balance')
  })
})
