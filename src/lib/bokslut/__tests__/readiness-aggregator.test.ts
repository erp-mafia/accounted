import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { YearEndValidation } from '@/types'

// Mock both sources the aggregator composes from. Tests focus on composition
// (reminders by entity, reconciliation surfacing, error tolerance): the
// underlying validateYearEndReadiness already has its own coverage.
vi.mock('@/lib/core/bookkeeping/year-end-service', () => ({
  validateYearEndReadiness: vi.fn(),
}))

vi.mock('@/lib/reconciliation/bank-reconciliation', () => ({
  getReconciliationStatus: vi.fn(),
}))

vi.mock('@/lib/reports/ar-reconciliation', () => ({
  generateARReconciliation: vi.fn(),
}))

const listAccountsMock = vi.fn()
vi.mock('@/lib/reconciliation/service', () => ({
  listReconciliationAccounts: (...args: unknown[]) => listAccountsMock(...args),
}))
vi.mock('@/lib/reports/supplier-reconciliation', () => ({
  generateReconciliation: vi.fn(),
}))
// The asset register tie-out reads the register and a trial balance of its
// own (covered in assets/__tests__/register-ledger-tie-out.test.ts); here it
// answers "no difference" unless a test says otherwise.
const assetDifferencesMock = vi.fn(async (): Promise<unknown[]> => [])
vi.mock('@/lib/bokslut/assets/register-ledger-tie-out', () => ({
  assetRegisterDifferences: (...args: unknown[]) => assetDifferencesMock(...(args as [])),
}))
// The bank rows booked twice are read in the database (covered in
// tests/pg/bank-rows-booked-twice.pg.test.ts and
// __tests__/bank-rows-booked-twice.test.ts); here it answers "none" unless a
// test says otherwise.
const bookedTwiceMock = vi.fn(async (): Promise<unknown[]> => [])
vi.mock('@/lib/bokslut/bank-rows-booked-twice', () => ({
  bankRowsBookedTwice: (...args: unknown[]) => bookedTwiceMock(...(args as [])),
}))
// The EF declaration preview refuses every form but the NE filer itself; the
// aggregator must only call it for that form, with the form it resolved.
vi.mock('@/lib/bokslut/enskild-firma/ef-declaration-preview', () => ({
  computeEfDeclarationPreview: vi.fn(),
}))
// The year's framework and the first-K3-year decision are read in the
// database (covered in k3-first-year.test.ts); here every year is K2 unless a
// test says otherwise.
const frameworkMock = vi.fn()
vi.mock('@/lib/bokslut/framework-for-year', () => ({
  frameworkForYear: (...args: unknown[]) => frameworkMock(...args),
}))
const k3FirstYearMock = vi.fn()
vi.mock('@/lib/bokslut/arsredovisning/k3-first-year', () => ({
  loadK3FirstYearTransition: (...args: unknown[]) => k3FirstYearMock(...args),
}))
// What the K3 årsredovisning would refuse in the year's deferred tax, read
// in the database (covered in k3-first-year-deferred-tax.test.ts).
const k3DeferredTaxMock = vi.fn()
vi.mock('@/lib/bokslut/arsredovisning/k3-deferred-tax', () => ({
  loadK3DeferredTaxRefusals: (...args: unknown[]) => k3DeferredTaxMock(...args),
}))

// The first year's start against the register (covered in
// lib/company/__tests__/first-year-start.test.ts); none unless a test says so.
const firstYearStartMock = vi.fn(async (): Promise<string[]> => [])
vi.mock('@/lib/company/first-year-start', () => ({
  firstYearStartWarnings: (...args: unknown[]) => firstYearStartMock(...(args as [])),
}))

import { buildBokslutReadinessReport } from '../readiness-aggregator'
import { computeEfDeclarationPreview } from '@/lib/bokslut/enskild-firma/ef-declaration-preview'
import { validateYearEndReadiness } from '@/lib/core/bookkeeping/year-end-service'
import { getReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'
import { generateARReconciliation } from '@/lib/reports/ar-reconciliation'
import { generateReconciliation as generateAPReconciliation } from '@/lib/reports/supplier-reconciliation'
import { k3DeferredTaxIssues, k3TransitionIssue } from '@/lib/bokslut/arsredovisning/eligibility'
import type { K3DeferredTaxState } from '@/lib/bokslut/arsredovisning/k3-deferred-tax'
import type { K3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'

const CASH_ACCOUNT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

interface MockBuilder {
  select: ReturnType<typeof vi.fn>
  eq: ReturnType<typeof vi.fn>
  not: ReturnType<typeof vi.fn>
  or: ReturnType<typeof vi.fn>
  limit: ReturnType<typeof vi.fn>
  single: ReturnType<typeof vi.fn>
  maybeSingle: ReturnType<typeof vi.fn>
}

const NO_ROWS = { data: [], error: null }

function makeSupabase(handlers: {
  period: { data: unknown; error: unknown }
  settings: { data: unknown; error: unknown }
  cashAccount?: { data: unknown; error: unknown }
  /** The previous system's imported verifikat in the period (imported_entries, id-only, limit 1). */
  importedEntries?: { data: unknown; error: unknown }
  /** Completed sie_imports for the period (id-only, limit 1). */
  sieImports?: { data: unknown; error: unknown }
}) {
  function makeBuilder(table: string): MockBuilder {
    const b: MockBuilder = {
      select: vi.fn(),
      eq: vi.fn(),
      not: vi.fn(),
      or: vi.fn(),
      limit: vi.fn(),
      single: vi.fn(),
      maybeSingle: vi.fn(),
    }
    b.select.mockReturnValue(b)
    b.eq.mockReturnValue(b)
    b.not.mockReturnValue(b)
    b.or.mockReturnValue(b)
    if (table === 'imported_entries') {
      b.limit.mockResolvedValue(handlers.importedEntries ?? NO_ROWS)
    } else if (table === 'sie_imports') {
      b.limit.mockResolvedValue(handlers.sieImports ?? NO_ROWS)
    } else if (table === 'fiscal_periods') {
      b.single.mockResolvedValue(handlers.period)
    } else if (table === 'company_settings') {
      b.maybeSingle.mockResolvedValue(handlers.settings)
    } else if (table === 'companies') {
      // Canonical NOT NULL fallback read by resolveCompanyEntityType when the
      // settings row is missing; never a guessed default.
      b.maybeSingle.mockResolvedValue({ data: { entity_type: 'aktiebolag' }, error: null })
    } else if (table === 'cash_accounts') {
      // The aggregator resolves 1930 to its cash_accounts row so the bank total
      // is scoped to that account (#1290).
      b.maybeSingle.mockResolvedValue(
        handlers.cashAccount ?? {
          data: {
            id: CASH_ACCOUNT_ID,
            currency: 'SEK',
            is_primary: true,
            ledger_account: '1930',
          },
          error: null,
        },
      )
    }
    return b
  }
  return {
    from: vi.fn((table: string) => makeBuilder(table)),
  } as unknown as Parameters<typeof buildBokslutReadinessReport>[0]
}

function baseValidation(overrides: Partial<YearEndValidation> = {}): YearEndValidation {
  return {
    ready: true,
    blockers: [],
    errors: [],
    warnings: [],
    draftCount: 0,
    voucherGaps: [],
    unexplainedGaps: [],
    sequenceMismatches: [],
    trialBalanceBalanced: true,
    ...overrides,
  }
}

const PERIOD = {
  id: 'fp-1',
  name: '2025',
  period_start: '2025-01-01',
  period_end: '2025-12-31',
  is_closed: false,
  locked_at: null,
  closing_entry_id: null,
}

const RECON_CLEAN = {
  bank_transaction_total: 100,
  gl_1930_balance: 100,
  gl_1930_period_movement: 100,
  gl_1930_opening_balance: 0,
  difference: 0,
  is_reconciled: true,
  matched_count: 5,
  unmatched_transaction_count: 0,
  unmatched_gl_line_count: 0,
}

const AR_CLEAN = {
  ar_ledger_total: 0,
  as_of_date: null,
  account_1510_balance: 0,
  difference: 0,
  is_reconciled: true,
  unconverted_fx_count: 0,
}

const AP_CLEAN = {
  supplier_ledger_total: 0,
  as_of_date: null,
  account_2440_balance: 0,
  difference: 0,
  is_reconciled: true,
  unconverted_fx_count: 0,
}

beforeEach(() => {
  vi.clearAllMocks()
  // Default: clean tie-outs. Individual tests override to simulate mismatches.
  vi.mocked(generateARReconciliation).mockResolvedValue(AR_CLEAN)
  vi.mocked(generateAPReconciliation).mockResolvedValue(AP_CLEAN)
  frameworkMock.mockResolvedValue('k2')
  k3FirstYearMock.mockResolvedValue({ firstYear: 'not_first', transition: null, issue: null })
  k3DeferredTaxMock.mockResolvedValue([])
  listAccountsMock.mockResolvedValue([])
})

describe('buildBokslutReadinessReport', () => {
  it('returns a ready report without static reminders for AB', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN)
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
    expect(report.blockerItems).toEqual([])
    expect(report.entityType).toBe('aktiebolag')
    // Reminders are this year's findings only: the static accruals guidance
    // lives behind the Periodiseringar step's "?", and depreciation,
    // bolagsskatt and p-fond have their own calculators. A clean year has none.
    expect(report.reminders).toEqual([])
    expect(report.reminders.map((r) => r.code)).not.toContain('accruals_manual')
    expect(report.reminders.map((r) => r.code)).not.toContain('depreciation_manual')
    expect(report.reminders.map((r) => r.code)).not.toContain('bolagsskatt_manual')
    expect(report.reminders.map((r) => r.code)).not.toContain('periodiseringsfond_manual')
    expect(report.reminders.find((r) => r.code === 'ef_skatt_via_ne')).toBeUndefined()
    expect(report.reconciliation?.is_reconciled).toBe(true)
    // Scoped to the resolved 1930 cash account: a 4-arg call left cashAccountId
    // undefined, so the bank side pooled every SEK account while the GL side
    // stayed on 1930 and the wizard showed a differens with nothing to match
    // (#1290).
    expect(vi.mocked(getReconciliationStatus)).toHaveBeenCalledWith(
      supabase,
      'co-1',
      '2025-01-01',
      '2025-12-31',
      '1930',
      'SEK',
      CASH_ACCOUNT_ID,
      true,
    )
  })

  it('warns of a first year that starts on another day than Bolagsverket has it, without blocking', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation({ warnings: ['en annan varning'] }))
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    firstYearStartMock.mockResolvedValueOnce(['fel startdatum'])
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(firstYearStartMock).toHaveBeenCalledWith(supabase, 'co-1', 'fp-1')
    expect(report.warnings).toEqual(['en annan varning', 'fel startdatum'])
    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it('drops the reconciliation snapshot when the cash-account lookup fails', async () => {
    // resolveCashAccountScope fails CLOSED. The aggregator's catch must turn
    // that into "no snapshot" rather than into an unscoped 4-arg call, which is
    // the pooling path that produced #1290's phantom differens.
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    // getReconciliationStatus is deliberately left un-stubbed: it must never be
    // reached, and an unstubbed mock resolving to undefined would break the
    // report if it were.
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag' }, error: null },
      cashAccount: { data: null, error: { code: '57014', message: 'canceling statement' } },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.reconciliation).toBeNull()
    expect(vi.mocked(getReconciliationStatus)).not.toHaveBeenCalled()
  })

  it('returns the kapitalunderlag reminder but no static NE reminder for enskild firma', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN)
    vi.mocked(computeEfDeclarationPreview).mockResolvedValue({
      fiscalPeriod: PERIOD,
      bookedSurplus: 80_000,
      items: [],
      pfondFonder: [],
      rutor: {
        R12: 80_000,
        R13: 0,
        R14: 0,
        R29: 80_000,
        R30: 0,
        R31: 0,
        R32: 0,
        R33: 80_000,
        R34: 0,
        R35: 80_000,
        R36: 0,
        R37: 0,
        R38: 0,
        R39: 0,
        R40: 0,
        R41: 0,
        R42: 80_000,
        R43: 20_000,
        R47: 60_000,
        R48: 0,
      },
      ovrigaUppgifter: [],
      warnings: [],
      egenavgiftCategory: { category: 'full', source: 'birth_year', birthYear: 1980 },
      ink1: [],
      registeredForm: null,
      sruBlockers: [],
    })
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'enskild_firma' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.entityType).toBe('enskild_firma')
    // The "beräknas i NE-bilagan, inte bokförs" text is static guidance: it
    // lives behind the Dispositioner step's "?", not in every report.
    expect(report.reminders.find((r) => r.code === 'ef_skatt_via_ne')).toBeUndefined()
    // The preview runs for the NE filer with the form the aggregator resolved.
    expect(computeEfDeclarationPreview).toHaveBeenCalledWith(supabase, 'co-1', 'fp-1', {
      entityType: 'enskild_firma',
    })
    expect(report.reminders.find((r) => r.code === 'ef_kapitalunderlag_missing')).toBeDefined()
  })

  it.each(['aktiebolag', 'ideell_forening'])(
    'never computes the EF declaration preview for %s',
    async (entityType) => {
      vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
      // Cast: RECON_CLEAN predates two ReconciliationStatus fields; the
      // suite's older cases carry that as a baselined type error and this
      // case must not add another instance.
      vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
      const supabase = makeSupabase({
        period: { data: PERIOD, error: null },
        settings: { data: { entity_type: entityType }, error: null },
      })

      const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

      expect(report.entityType).toBe(entityType)
      expect(computeEfDeclarationPreview).not.toHaveBeenCalled()
      expect(report.reminders.find((r) => r.code === 'ef_skatt_via_ne')).toBeUndefined()
    },
  )

  it('surfaces blockers from the underlying validation and stays not-ready', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(
      baseValidation({
        ready: false,
        blockers: [
          { code: 'DRAFT_ENTRIES', message: '3 utkast måste bokföras eller raderas innan bokslut' },
        ],
        errors: ['3 utkast måste bokföras eller raderas innan bokslut'],
        draftCount: 3,
      }),
    )
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN)
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.ready).toBe(false)
    expect(report.blockers).toHaveLength(1)
    // The code+message pairs pass through untouched so the wizard can match
    // remediation links on the stable code.
    expect(report.blockerItems).toEqual([
      { code: 'DRAFT_ENTRIES', message: '3 utkast måste bokföras eller raderas innan bokslut' },
    ])
    expect(report.draftCount).toBe(3)
  })

  it('adds a reconciliation reminder when bank is unreconciled', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue({
      ...RECON_CLEAN,
      is_reconciled: false,
      unmatched_transaction_count: 7,
      difference: 1234.56,
    })
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    const reconReminder = report.reminders.find((r) => r.code === 'bank_reconciliation_incomplete')
    expect(reconReminder).toBeDefined()
    expect(reconReminder?.severity).toBe('warning')
    expect(reconReminder?.message).toContain('7')
    // Reconciliation reminder is not a legal blocker: ready should still mirror validation
    expect(report.ready).toBe(true)
  })

  it('does not break when reconciliation lookup throws', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockRejectedValue(new Error('boom'))
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.reconciliation).toBeNull()
    expect(report.reminders.find((r) => r.code === 'bank_reconciliation_incomplete')).toBeUndefined()
    expect(report.ready).toBe(true)
  })

  it.each([
    ['no row for this company', { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }],
    ['an id that is no uuid', { code: '22P02', message: 'invalid input syntax for type uuid: "undefined"' }],
  ])('refuses with PERIOD_NOT_FOUND when the fiscal period is missing: %s', async (_name, error) => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN)
    const supabase = makeSupabase({
      period: { data: null, error },
      settings: { data: null, error: null },
    })

    await expect(
      buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-missing'),
    ).rejects.toMatchObject({ code: 'PERIOD_NOT_FOUND', message: 'Fiscal period not found' })
  })

  it('a period read that failed is a failure, not a missing period', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    const supabase = makeSupabase({
      period: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
      settings: { data: null, error: null },
    })

    const failure = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1').catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/read failed.*statement timeout/)
    // The database's own code, so every door reads a timeout as something to retry.
    expect((failure as { code?: string }).code).toBe('57014')
  })

  it('falls back to companies.entity_type when company_settings is missing', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN)
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: null, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.entityType).toBe('aktiebolag')
    expect(report.reminders.find((r) => r.code === 'ef_skatt_via_ne')).toBeUndefined()
  })

  it('surfaces AR and AP tie-out mismatches as warning reminders for accrual companies', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    vi.mocked(generateARReconciliation).mockResolvedValue({
      ...AR_CLEAN,
      ar_ledger_total: 25000,
      account_1510_balance: 20000,
      difference: 5000,
      is_reconciled: false,
    })
    vi.mocked(generateAPReconciliation).mockResolvedValue({
      ...AP_CLEAN,
      is_reconciled: false,
      unconverted_fx_count: 2,
    })
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag', accounting_method: 'accrual' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    const ar = report.reminders.find((r) => r.code === 'ar_reconciliation_mismatch')
    expect(ar?.severity).toBe('warning')
    expect(ar?.message).toContain('5000.00 kr')
    expect(ar?.href).toBe('/reports/kundreskontra')
    const ap = report.reminders.find((r) => r.code === 'ap_reconciliation_mismatch')
    expect(ap?.severity).toBe('warning')
    // Unconvertible FX rows make the difference figure unreliable: the message
    // must say the tie-out could not run, not report a phantom difference.
    expect(ap?.message).toContain('saknar valutakurs')
    expect(ap?.href).toBe('/reports/supplier-ledger')
    // Warnings never flip readiness.
    expect(report.ready).toBe(true)
    expect(vi.mocked(generateARReconciliation)).toHaveBeenCalledWith(supabase, 'co-1', 'fp-1')
  })

  it('skips the AR/AP tie-outs entirely for kontantmetoden companies', async () => {
    // Under the cash method open invoices are deliberately not on 1510/2440,
    // so the tie-out is permanently unreconciled by construction and would
    // only mislead.
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'enskild_firma', accounting_method: 'cash' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(vi.mocked(generateARReconciliation)).not.toHaveBeenCalled()
    expect(vi.mocked(generateAPReconciliation)).not.toHaveBeenCalled()
    expect(report.reminders.find((r) => r.code === 'ar_reconciliation_mismatch')).toBeUndefined()
    expect(report.reminders.find((r) => r.code === 'ap_reconciliation_mismatch')).toBeUndefined()
  })

  it('degrades gracefully when a tie-out query fails', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    vi.mocked(generateARReconciliation).mockRejectedValue(new Error('boom'))
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag', accounting_method: 'accrual' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.ready).toBe(true)
    expect(report.reminders.find((r) => r.code === 'ar_reconciliation_mismatch')).toBeUndefined()
    // The AP side still ran and reported clean independently of the AR failure.
    expect(vi.mocked(generateAPReconciliation)).toHaveBeenCalled()
  })
  it('passes through the legal kontantmetoden cut-off blocker from core readiness', async () => {
    const message =
      '2 obetalda fakturor var utestående vid periodens slut. Förhandsgranska och bokför kontantmetodens bokslutsavgränsning.'
    vi.mocked(validateYearEndReadiness).mockResolvedValue({
      ...baseValidation(),
      ready: false,
      blockers: [{ code: 'KONTANTMETOD_CUTOFF_REQUIRED', message }],
      errors: [message],
    })
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'enskild_firma', accounting_method: 'cash' }, error: null },
    })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.ready).toBe(false)
    expect(report.blockerItems).toContainEqual({
      code: 'KONTANTMETOD_CUTOFF_REQUIRED', message,
    })
  })

  it('keeps faktureringsmetoden reconciliation behavior unchanged', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    vi.mocked(generateARReconciliation).mockResolvedValue({ is_reconciled: true, difference: 0, unconverted_fx_count: 0 } as never)
    vi.mocked(generateAPReconciliation).mockResolvedValue({ is_reconciled: true, difference: 0, unconverted_fx_count: 0 } as never)
    const supabase = makeSupabase({
      period: { data: PERIOD, error: null },
      settings: { data: { entity_type: 'aktiebolag', accounting_method: 'accrual' }, error: null },
    })

    await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')
    expect(vi.mocked(generateARReconciliation)).toHaveBeenCalled()
    expect(vi.mocked(generateAPReconciliation)).toHaveBeenCalled()
  })
})

describe('bokslutsbilagor reminder', () => {
  beforeEach(() => {
    listAccountsMock.mockReset()
  })

  it('counts balance accounts not signed off per balansdagen and links to the pärm', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    listAccountsMock.mockResolvedValue([
      { account_key: 'bank:1', kind: 'bank', superseded_by: null, signed_off_through: '2025-12-31' },
      { account_key: 'bank:2', kind: 'bank', superseded_by: 'bank:1', signed_off_through: null },
      { account_key: 'manual:1510', kind: 'manual', superseded_by: null, signed_off_through: '2025-11-30' },
      { account_key: 'manual:2350', kind: 'manual', superseded_by: null, signed_off_through: null },
    ])
    const report = await buildBokslutReadinessReport(
      makeSupabase({ period: { data: PERIOD, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } }),
      'company-1',
      'user-1',
      'fp-1',
    )
    const reminder = report.reminders.find((r) => r.code === 'bilagor_unsigned')
    expect(reminder).toMatchObject({ severity: 'warning', href: '/reports/bokslutsbilagor' })
    expect(reminder?.message).toMatch(/2 av 3 balanskonton/)
    expect(listAccountsMock).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ withStatus: false, windowTo: PERIOD.period_end }))
  })

  it('says so when every account is signed, and leaves the reminder out when the read fails', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    listAccountsMock.mockResolvedValue([{ account_key: 'bank:1', kind: 'bank', superseded_by: null, signed_off_through: '2025-12-31' }])
    const done = await buildBokslutReadinessReport(
      makeSupabase({ period: { data: PERIOD, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } }),
      'company-1',
      'user-1',
      'fp-1',
    )
    expect(done.reminders.find((r) => r.code === 'bilagor_unsigned')).toMatchObject({ severity: 'info' })

    listAccountsMock.mockRejectedValue(new Error('down'))
    const failed = await buildBokslutReadinessReport(
      makeSupabase({ period: { data: PERIOD, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } }),
      'company-1',
      'user-1',
      'fp-1',
    )
    expect(failed.reminders.find((r) => r.code === 'bilagor_unsigned')).toBeUndefined()
  })
})

describe('imported history (klarmarkera prompt)', () => {
  const ab = { data: { entity_type: 'aktiebolag' }, error: null }

  beforeEach(() => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
  })

  it('is false for a year with no imported verifikat and no SIE import', async () => {
    const supabase = makeSupabase({ period: { data: PERIOD, error: null }, settings: ab })

    const report = await buildBokslutReadinessReport(supabase, 'co-1', 'user-1', 'fp-1')

    expect(report.holdsImportedHistory).toBe(false)
    // Both reads are scoped to this company and this period.
    const from = vi.mocked(supabase.from)
    const entriesBuilder = from.mock.results[from.mock.calls.findIndex(([t]) => t === 'imported_entries')]
      .value as MockBuilder
    expect(entriesBuilder.eq).toHaveBeenCalledWith('company_id', 'co-1')
    expect(entriesBuilder.eq).toHaveBeenCalledWith('fiscal_period_id', 'fp-1')
    // A mailed SIE file's verifikat are the books kept here: no year closed elsewhere.
    expect(entriesBuilder.not).toHaveBeenCalledWith('mailed_file', 'is', true)
    expect(entriesBuilder.limit).toHaveBeenCalledWith(1)
    const importsBuilder = from.mock.results[from.mock.calls.findIndex(([t]) => t === 'sie_imports')]
      .value as MockBuilder
    expect(importsBuilder.eq).toHaveBeenCalledWith('company_id', 'co-1')
    expect(importsBuilder.eq).toHaveBeenCalledWith('fiscal_period_id', 'fp-1')
    expect(importsBuilder.eq).toHaveBeenCalledWith('status', 'completed')
    expect(importsBuilder.or).toHaveBeenCalledWith('job_state.is.null,and(job_state.eq.completed,job_kind.eq.import)')
    expect(importsBuilder.eq).toHaveBeenCalledWith('mailed_file', false)
  })

  it('is true when the period holds an imported verifikat', async () => {
    const report = await buildBokslutReadinessReport(
      makeSupabase({
        period: { data: PERIOD, error: null },
        settings: ab,
        importedEntries: { data: [{ id: 'je-1' }], error: null },
      }),
      'co-1',
      'user-1',
      'fp-1',
    )

    expect(report.holdsImportedHistory).toBe(true)
  })

  it('is true for a balances-only SIE import with no verifikat', async () => {
    const report = await buildBokslutReadinessReport(
      makeSupabase({
        period: { data: PERIOD, error: null },
        settings: ab,
        sieImports: { data: [{ id: 'imp-1' }], error: null },
      }),
      'co-1',
      'user-1',
      'fp-1',
    )

    expect(report.holdsImportedHistory).toBe(true)
  })

  it('degrades to false without failing the report when the reads fail', async () => {
    const report = await buildBokslutReadinessReport(
      makeSupabase({
        period: { data: PERIOD, error: null },
        settings: ab,
        importedEntries: { data: null, error: { message: 'timeout' } },
        sieImports: { data: null, error: { message: 'timeout' } },
      }),
      'co-1',
      'user-1',
      'fp-1',
    )

    expect(report.holdsImportedHistory).toBe(false)
    expect(report.ready).toBe(true)
  })
})

describe('buildBokslutReadinessReport: asset register reminder', () => {
  const supabase = () =>
    makeSupabase({ period: { data: PERIOD, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } })

  it('names the asset accounts where the register and the books differ', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    listAccountsMock.mockResolvedValue([])
    assetDifferencesMock.mockResolvedValueOnce([
      { account_number: '1220', register_cost: 120000, ledger_balance: 80000, difference: 40000 },
    ])

    const report = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')

    const reminder = report.reminders.find((r) => r.code === 'asset_register_mismatch')
    expect(reminder).toMatchObject({ severity: 'warning', href: '/assets' })
    expect(reminder?.message).toMatch(/konto 1220/)
    expect(assetDifferencesMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ period_end: PERIOD.period_end }),
    )
  })

  it('stays silent when they agree, and when the read fails', async () => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    listAccountsMock.mockResolvedValue([])

    const agree = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')
    expect(agree.reminders.find((r) => r.code === 'asset_register_mismatch')).toBeUndefined()

    assetDifferencesMock.mockRejectedValueOnce(new Error('down'))
    const failed = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')
    expect(failed.reminders.find((r) => r.code === 'asset_register_mismatch')).toBeUndefined()
    expect(failed.ready).toBe(agree.ready)
  })
})

describe('buildBokslutReadinessReport: bank rows booked twice', () => {
  const supabase = () =>
    makeSupabase({ period: { data: PERIOD, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } })
  const voucher = (n: number, series = 'A') => ({ journal_entry_id: `je-${series}${n}`, voucher_series: series, voucher_number: n })
  const bookedTwice = (row: string, kept: number, extras: ReturnType<typeof voucher>[]) => ({
    transaction_id: row,
    kept: voucher(kept),
    extras,
  })

  beforeEach(() => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    listAccountsMock.mockResolvedValue([])
  })

  it('counts the bank rows, names the first three extra copies by voucher and links to the first', async () => {
    bookedTwiceMock.mockResolvedValueOnce([
      bookedTwice('tx-1', 40, [voucher(41), voucher(44)]),
      bookedTwice('tx-2', 12, [voucher(13)]),
      bookedTwice('tx-3', 2, [voucher(7, 'B')]),
    ])

    const report = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')

    const reminder = report.reminders.find((r) => r.code === 'bank_row_booked_twice')
    expect(reminder).toMatchObject({ severity: 'warning', href: '/bookkeeping/je-A13' })
    expect(reminder?.message).toBe(
      '3 banktransaktioner är bokförda mer än en gång med samma rader: verifikat A13, A41, A44 (och 1 till) är extra kopior. Återför varje extra kopia med en storno, så att bankkontot stämmer med banken.',
    )
    expect(bookedTwiceMock).toHaveBeenCalledWith(expect.anything(), 'company-1', 'fp-1')
    // A reminder, never a blocker.
    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it('says it of one bank row and one extra copy', async () => {
    bookedTwiceMock.mockResolvedValueOnce([bookedTwice('tx-1', 11, [voucher(12)])])

    const report = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')

    expect(report.reminders.find((r) => r.code === 'bank_row_booked_twice')?.message).toBe(
      '1 banktransaktion är bokförd mer än en gång med samma rader: verifikat A12 är en extra kopia. Återför den med en storno, så att bankkontot stämmer med banken.',
    )
  })

  it('stays silent when no row is booked twice, and when the read fails', async () => {
    const none = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')
    expect(none.reminders.find((r) => r.code === 'bank_row_booked_twice')).toBeUndefined()

    bookedTwiceMock.mockRejectedValueOnce(new Error('down'))
    const failed = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')
    expect(failed.reminders.find((r) => r.code === 'bank_row_booked_twice')).toBeUndefined()
    expect(failed.ready).toBe(none.ready)
    expect(failed.reconciliation).toEqual(none.reconciliation)
  })
})

describe('buildBokslutReadinessReport: the transition to K3', () => {
  const supabase = (period: typeof PERIOD = PERIOD) =>
    makeSupabase({ period: { data: period, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } })
  const transition = (overrides: Partial<K3TransitionForYear>): K3TransitionForYear => ({
    this_year: true,
    earlier: false,
    year_name: null,
    committed: false,
    journal_entry_id: null,
    voucher_date: null,
    transition_date: '2026-01-01',
    deferred_tax_relief: false,
    relief_rules: [],
    changed_principles: '',
    ...overrides,
  })
  // The decision as the årsredovisning reads it (eligibility.ts).
  const afterK2 = (made: K3TransitionForYear | null) => ({ firstYear: 'after_k2', transition: made, issue: k3TransitionIssue(made) })
  const reminderOf = (report: Awaited<ReturnType<typeof buildBokslutReadinessReport>>) =>
    report.reminders.find((r) => r.code === 'k3_transition_missing')

  beforeEach(() => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    listAccountsMock.mockResolvedValue([])
    frameworkMock.mockResolvedValue('k3')
  })

  it('warns first, with the way to the transition card, when a first K3 year after K2 has no booked transition', async () => {
    k3FirstYearMock.mockResolvedValueOnce(afterK2(null))

    const report = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')

    expect(report.reminders[0]).toEqual({
      code: 'k3_transition_missing',
      severity: 'warning',
      message:
        'Föregående räkenskapsår upprättades enligt K2, så det här är första året bolaget tillämpar K3. Övergången till K3 (K3 kapitel 35) är inte gjord för året. Bokför övergången innan räkenskapsåret stängs: årsredovisningen enligt K3 kräver den.',
      href: '/bookkeeping/year-end?period=fp-1#k3-overgang',
    })
    expect(frameworkMock).toHaveBeenCalledWith(expect.anything(), 'company-1', 'fp-1')
    expect(k3FirstYearMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: 'fp-1', period_start: PERIOD.period_start }),
    )
    // A warning, never a blocker.
    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it('says so of a transition started but not booked, and how to move one made on another year', async () => {
    k3FirstYearMock.mockResolvedValueOnce(afterK2(transition({})))
    const started = reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))
    expect(started?.message).toMatch(/är påbörjad men inte bokförd\. Bokför övergången innan räkenskapsåret stängs/)

    k3FirstYearMock.mockResolvedValueOnce(afterK2(transition({ this_year: false, year_name: '2026', committed: true })))
    const elsewhere = reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))
    expect(elsewhere?.message).toMatch(/registrerad för räkenskapsåret 2026, inte för det här\. Övergången görs för det första året/)
    expect(elsewhere?.message).toMatch(/Ta bort den i det årets bokslut/)
    expect(elsewhere?.message?.endsWith('årsredovisningen enligt K3 kräver den.')).toBe(true)
  })

  it('says of a transition whose voucher is dated another day since that it is reversed and booked again', async () => {
    k3FirstYearMock.mockResolvedValueOnce(afterK2(transition({ committed: true, journal_entry_id: 'je-k3', voucher_date: '2026-07-01' })))
    const moved = reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))
    expect(moved).toEqual({
      code: 'k3_transition_missing',
      severity: 'warning',
      message:
        'Föregående räkenskapsår upprättades enligt K2, så det här är första året bolaget tillämpar K3. Övergången till K3 (K3 kapitel 35) är bokförd med ett verifikat daterat 2026-07-01, men övergången görs per räkenskapsårets första dag, 2026-01-01 (K3 punkt 35.7 andra stycket). Ett verifikat med ett annat datum redovisas inte som en justering av ingående balans. Vänd verifikatet med storno och bokför sedan övergången på nytt i bokslutet, steg Kontroll. Bokför övergången innan räkenskapsåret stängs: årsredovisningen enligt K3 kräver den.',
      href: '/bookkeeping/year-end?period=fp-1#k3-overgang',
    })
  })

  it('stays silent once the transition is booked, outside a first year after K2, and on a return to K3', async () => {
    k3FirstYearMock.mockResolvedValueOnce(afterK2(transition({ committed: true })))
    expect(reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))).toBeUndefined()

    k3FirstYearMock.mockResolvedValueOnce({ firstYear: 'not_first', transition: null, issue: null })
    expect(reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))).toBeUndefined()

    // Made on an earlier year: outside what Accounted supports, which the årsredovisning says.
    k3FirstYearMock.mockResolvedValueOnce(afterK2(transition({ this_year: false, earlier: true, year_name: '2023', committed: true })))
    expect(reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))).toBeUndefined()
  })

  it('reads nothing for a K2 year or a closed year, and a failed read leaves the reminder out', async () => {
    frameworkMock.mockResolvedValueOnce('k2')
    expect(reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))).toBeUndefined()
    expect(k3FirstYearMock).not.toHaveBeenCalled()

    const closed = await buildBokslutReadinessReport(supabase({ ...PERIOD, is_closed: true }), 'company-1', 'user-1', 'fp-1')
    expect(reminderOf(closed)).toBeUndefined()
    expect(k3FirstYearMock).not.toHaveBeenCalled()

    k3FirstYearMock.mockRejectedValueOnce(new Error('down'))
    const failed = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')
    expect(reminderOf(failed)).toBeUndefined()
    expect(failed.ready).toBe(true)
  })
})

describe('buildBokslutReadinessReport: the deferred tax of a K3 year', () => {
  const supabase = (period: typeof PERIOD = PERIOD) =>
    makeSupabase({ period: { data: period, error: null }, settings: { data: { entity_type: 'aktiebolag' }, error: null } })
  // The decision as the årsredovisning reads it (eligibility.ts): the
  // transition's 20 600 kr on 2240 and no inputs saved for the year.
  const notComputed: K3DeferredTaxState = {
    balanceSheet: { liability: 20_600, asset: 0 },
    basis: 'none',
    computed: 0,
    access: { lockedThrough: null, year: null },
    withoutTaxPlan: [],
    laterTaxPlan: [],
  }
  const refusalsOf = (deferredTax: K3DeferredTaxState) =>
    k3DeferredTaxIssues({ has_other_temporary_differences: false }, { deferredTax, temporaryDifferenceHints: [] })
  const reminderOf = (report: Awaited<ReturnType<typeof buildBokslutReadinessReport>>) =>
    report.reminders.find((r) => r.code === 'k3_deferred_tax')

  beforeEach(() => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    listAccountsMock.mockResolvedValue([])
    frameworkMock.mockResolvedValue('k3')
  })

  it('warns after the transition with what the årsredovisning would refuse and how the step answers it, reading the framework once', async () => {
    const [refusal] = refusalsOf(notComputed)
    k3FirstYearMock.mockResolvedValueOnce({ firstYear: 'after_k2', transition: null, issue: k3TransitionIssue(null) })
    k3DeferredTaxMock.mockResolvedValueOnce([refusal])

    const report = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')

    expect(report.reminders.map((r) => r.code).slice(0, 2)).toEqual(['k3_transition_missing', 'k3_deferred_tax'])
    expect(reminderOf(report)).toEqual({
      code: 'k3_deferred_tax',
      severity: 'warning',
      message: `${refusal.message} ${refusal.remediation} Gör det innan räkenskapsåret stängs: årsredovisningen enligt K3 kräver det.`,
    })
    expect(refusal.code).toBe('AR-K3-DEFERRED-TAX-NOT-COMPUTED')
    expect(reminderOf(report)?.message).toMatch(/under Uppskjuten skatt i steget Dispositioner/)
    expect(k3DeferredTaxMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: 'fp-1', period_start: PERIOD.period_start, period_end: PERIOD.period_end }),
    )
    expect(frameworkMock).toHaveBeenCalledTimes(1)
    // A warning, never a blocker.
    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it('says before the close posts it that a first K3 year under the 35.27 relief carrying deferred tax is outside what Accounted supports', async () => {
    // Computed on the balansdag and not posted yet, a building without a tax
    // plan besides: the year is not asked to compute or post its deferred tax.
    const computedOnly: K3DeferredTaxState = {
      ...notComputed, balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs', computed: 18_540, withoutTaxPlan: ['Kontorshuset'],
    }
    const relief = {
      this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: null, voucher_date: null, transition_date: '2026-01-01', deferred_tax_relief: true,
    }
    const refusals = k3DeferredTaxIssues({ has_other_temporary_differences: true }, { deferredTax: computedOnly, temporaryDifferenceHints: [], transition: relief })
    expect(refusals.map((refusal) => refusal.code)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])
    const [outside] = refusals
    k3DeferredTaxMock.mockResolvedValueOnce(refusals)

    const report = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')

    // Nothing in the bokslut answers it: the close is told what it would post, not asked to do it first.
    expect(reminderOf(report)?.message).toBe(
      `${outside.message} ${outside.remediation} Ta ställning till det innan räkenskapsåret stängs: bokslutet föreslår årets uppskjutna skatt i steget Dispositioner och bokför den över resultaträkningen.`,
    )
    expect(reminderOf(report)?.message).not.toMatch(/kräver det/)
    expect(report.ready).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it('stays silent when nothing would be refused, reads nothing for a K2 year or a closed year, and a failed read leaves the reminder out', async () => {
    expect(reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))).toBeUndefined()

    k3DeferredTaxMock.mockClear()
    k3DeferredTaxMock.mockResolvedValue(refusalsOf(notComputed))
    frameworkMock.mockResolvedValueOnce('k2')
    expect(reminderOf(await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1'))).toBeUndefined()
    expect(k3DeferredTaxMock).not.toHaveBeenCalled()

    const closed = await buildBokslutReadinessReport(supabase({ ...PERIOD, is_closed: true }), 'company-1', 'user-1', 'fp-1')
    expect(reminderOf(closed)).toBeUndefined()
    const locked = await buildBokslutReadinessReport(supabase({ ...PERIOD, locked_at: '2026-03-01T00:00:00Z' } as never), 'company-1', 'user-1', 'fp-1')
    expect(reminderOf(locked)).toBeUndefined()
    expect(k3DeferredTaxMock).not.toHaveBeenCalled()

    k3DeferredTaxMock.mockRejectedValueOnce(new Error('down'))
    const failed = await buildBokslutReadinessReport(supabase(), 'company-1', 'user-1', 'fp-1')
    expect(reminderOf(failed)).toBeUndefined()
    expect(failed.ready).toBe(true)
  })
})

describe('buildBokslutReadinessReport: a check that could not be made', () => {
  const settings = (entity_type = 'aktiebolag') => ({ data: { entity_type, accounting_method: 'accrual' }, error: null as unknown })
  const report = (handlers: Partial<Parameters<typeof makeSupabase>[0]> = {}, gapRead?: { data: unknown; error: unknown }) => {
    const supabase = makeSupabase({ period: { data: PERIOD, error: null }, settings: settings(), ...handlers })
    if (gapRead) {
      // fiscalYearGapWarnings awaits the filter itself: no single() after it.
      const from = supabase.from as unknown as ReturnType<typeof vi.fn>
      const make = from.getMockImplementation() as (table: string) => Record<string, unknown>
      from.mockImplementation((table: string) => {
        const builder = make(table)
        if (table !== 'fiscal_periods') return builder
        const single = builder.single
        const chain: Record<string, unknown> = { ...builder, single, then: (resolve: (value: unknown) => void) => resolve(gapRead) }
        chain.select = vi.fn(() => chain)
        chain.eq = vi.fn(() => chain)
        return chain
      })
    }
    return buildBokslutReadinessReport(supabase, 'company-1', 'user-1', 'fp-1')
  }
  const said = (warnings: string[]) => warnings.filter((w) => w.startsWith('Kunde inte kontrolleras: '))
  const sentence = (names: string) =>
    `Kunde inte kontrolleras: ${names}. Ladda om sidan för att försöka igen, eller kontrollera det för hand innan året stängs.`
  const down = () => new Error('canceling statement due to statement timeout')

  beforeEach(() => {
    vi.mocked(validateYearEndReadiness).mockResolvedValue(baseValidation())
    vi.mocked(getReconciliationStatus).mockResolvedValue(RECON_CLEAN as never)
    listAccountsMock.mockReset()
    listAccountsMock.mockResolvedValue([])
    assetDifferencesMock.mockResolvedValue([])
    bookedTwiceMock.mockResolvedValue([])
  })

  it('says nothing when every check was made', async () => {
    expect(said((await report()).warnings)).toEqual([])
  })

  it.each<[string, string, () => void]>([
    ['the bank', 'bankavstämningen', () => vi.mocked(getReconciliationStatus).mockRejectedValueOnce(down())],
    ['the kundreskontra', 'kundreskontran mot konto 1510', () => vi.mocked(generateARReconciliation).mockRejectedValueOnce(down())],
    ['the leverantörsreskontra', 'leverantörsreskontran mot konto 2440', () => vi.mocked(generateAPReconciliation).mockRejectedValueOnce(down())],
    ['the sign-offs', 'signeringen av balanskontona', () => listAccountsMock.mockRejectedValueOnce(down())],
    ['the asset register', 'anläggningsregistret mot bokföringen', () => assetDifferencesMock.mockRejectedValueOnce(down())],
    ['the bank rows booked twice', 'banktransaktioner som är bokförda två gånger', () => bookedTwiceMock.mockRejectedValueOnce(down())],
    [
      'the transition to K3',
      'övergången till K3 och den uppskjutna skatten (gäller bara K3)',
      () => {
        frameworkMock.mockResolvedValueOnce('k3')
        k3FirstYearMock.mockRejectedValueOnce(down())
      },
    ],
    [
      'the deferred tax of a K3 year',
      'övergången till K3 och den uppskjutna skatten (gäller bara K3)',
      () => {
        frameworkMock.mockResolvedValueOnce('k3')
        k3DeferredTaxMock.mockRejectedValueOnce(down())
      },
    ],
    [
      'the framework both K3 checks rest on, once',
      'övergången till K3 och den uppskjutna skatten (gäller bara K3)',
      () => frameworkMock.mockRejectedValueOnce(down()),
    ],
  ])('names %s, and stops nothing', async (_name, name, fail) => {
    fail()
    const result = await report()
    expect(said(result.warnings)).toEqual([sentence(name)])
    expect(result.ready).toBe(true)
    expect(result.blockers).toEqual([])
  })

  it('names the chain of years, and the underlag for räntefördelning of an enskild firma', async () => {
    const gap = await report({}, { data: null, error: { message: 'timeout' } })
    expect(said(gap.warnings)).toEqual([sentence('om något räkenskapsår saknas')])

    vi.mocked(computeEfDeclarationPreview).mockRejectedValueOnce(down())
    const ef = await report({ settings: settings('enskild_firma') })
    expect(said(ef.warnings)).toEqual([sentence('underlaget för räntefördelning')])
  })

  it('names several in one warning, in a fixed order', async () => {
    bookedTwiceMock.mockRejectedValueOnce(down())
    vi.mocked(generateARReconciliation).mockRejectedValueOnce(down())
    vi.mocked(getReconciliationStatus).mockRejectedValueOnce(down())
    const result = await report()
    expect(said(result.warnings)).toEqual([
      sentence('bankavstämningen; banktransaktioner som är bokförda två gånger; kundreskontran mot konto 1510'),
    ])
  })

  it('does not hold the reskontra against the accounts when the accounting method could not be read', async () => {
    // Read as faktureringsmetoden, a kontantmetoden company was told that its reskontra did not agree.
    vi.mocked(generateARReconciliation).mockResolvedValue({ ...AR_CLEAN, is_reconciled: false, difference: 500 })
    const result = await report({ settings: { data: null, error: { message: 'timeout' } } })
    expect(result.reminders.map((r) => r.code)).not.toContain('ar_reconciliation_mismatch')
    expect(said(result.warnings)).toEqual([sentence('kundreskontran mot konto 1510; leverantörsreskontran mot konto 2440')])
  })
})
