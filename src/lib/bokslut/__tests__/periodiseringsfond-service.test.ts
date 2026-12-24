import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  proposeAvsattning,
  proposeAteforing,
  listExistingPeriodiseringsfonder,
  existingFonderFromTrialBalance,
  getPeriodiseringsfondCohortAccount,
  getSchablonintaktRate,
  resolveSchablonintaktRate,
  SchablonintaktRateNotConfiguredError,
  PFOND_MAX_HOLD_YEARS,
  type ExistingFond,
} from '../reserves/periodiseringsfond-service'
import { PFOND_AB_RATE } from '@/lib/reports/ink2/avsattning-cap'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fondSchablonintakt, type DispositionState } from '../dispositions-proposal-builder'
import type { TrialBalanceRow } from '@/types'

vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  generateTrialBalance: vi.fn(),
}))

describe('getPeriodiseringsfondCohortAccount', () => {
  it('maps fiscal year to BAS 212X account', () => {
    expect(getPeriodiseringsfondCohortAccount(2020)).toBe('2120')
    expect(getPeriodiseringsfondCohortAccount(2025)).toBe('2125')
    expect(getPeriodiseringsfondCohortAccount(2026)).toBe('2126')
    expect(getPeriodiseringsfondCohortAccount(2027)).toBe('2127')
  })

  it('returns 2129 for 2019 per BAS collision rule', () => {
    expect(getPeriodiseringsfondCohortAccount(2019)).toBe('2129')
  })
})

describe('getSchablonintaktRate', () => {
  it('returns the SLR for known closing years (IL 30 kap 6a §: SLR itself, not SLR + 1 pp)', () => {
    expect(getSchablonintaktRate(2025)).toBe(0.0196)
    expect(getSchablonintaktRate(2026)).toBe(0.0255)
    // Riksgälden, 2026-11-26: statslåneräntan per 30 November 2026 is 2,88 %.
    expect(getSchablonintaktRate(2027)).toBe(0.0288)
  })

  it('covers every closing year since the 100 %-of-SLR rule (2020-2024), floored at 0.5 %', () => {
    // SLR 30 Nov of the preceding year per Riksgälden: 2019 -0.09 %,
    // 2020 -0.10 %, 2021 0.23 % (all floored), 2022 1.94 %, 2023 2.62 %.
    expect(getSchablonintaktRate(2020)).toBe(0.005)
    expect(getSchablonintaktRate(2021)).toBe(0.005)
    expect(getSchablonintaktRate(2022)).toBe(0.005)
    expect(getSchablonintaktRate(2023)).toBe(0.0194)
    expect(getSchablonintaktRate(2024)).toBe(0.0262)
  })

  it('fails closed for unmapped years with a typed, registry-coded error', () => {
    expect(() => getSchablonintaktRate(2030)).toThrow(/not configured/)
    expect(() => getSchablonintaktRate(2030)).toThrow(SchablonintaktRateNotConfiguredError)
    // 2019 closings can be brutet år under the old 72 %-of-SLR factor: kept unmapped.
    expect(() => getSchablonintaktRate(2019)).toThrow(SchablonintaktRateNotConfiguredError)
    try {
      getSchablonintaktRate(2030)
    } catch (err) {
      expect((err as SchablonintaktRateNotConfiguredError).code).toBe(
        'SCHABLONINTAKT_RATE_NOT_CONFIGURED',
      )
      expect((err as SchablonintaktRateNotConfiguredError).fiscalYear).toBe(2030)
    }
  })
})

describe('resolveSchablonintaktRate', () => {
  const fond = (opening_balance: number): ExistingFond => ({
    account_number: '2120',
    cohort_year: 2020,
    balance: opening_balance,
    opening_balance,
    must_return_this_year: false,
  })

  it('returns 0 without consulting the table when no fond has an opening balance', () => {
    // The common no-fond AB: an unmapped year must never break its bokslut.
    expect(resolveSchablonintaktRate(2019, [])).toBe(0)
    expect(resolveSchablonintaktRate(2030, [])).toBe(0)
    // A fond avsatt in THIS bokslut (opening 0) yields no schablonintäkt either.
    expect(resolveSchablonintaktRate(2030, [fond(0)])).toBe(0)
  })

  it('returns the table rate when a fond carried an opening balance', () => {
    expect(resolveSchablonintaktRate(2024, [fond(100_000)])).toBe(0.0262)
  })

  it('still fails closed for an unmapped year when fonder exist', () => {
    expect(() => resolveSchablonintaktRate(2030, [fond(100_000)])).toThrow(
      SchablonintaktRateNotConfiguredError,
    )
  })

  it('prefers a caller-supplied override regardless of the table', () => {
    expect(resolveSchablonintaktRate(2030, [fond(100_000)], 0.03)).toBe(0.03)
    expect(resolveSchablonintaktRate(2024, [], 0.03)).toBe(0.03)
  })
})

describe('proposeAvsattning', () => {
  it('caps avsättning at 25% of base', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 400_000,
      desiredAmount: 200_000, // user asks for 50%: should be capped
      fiscalYear: 2025,
    })
    expect(result).not.toBeNull()
    expect(result!.amount).toBe(100_000) // 25% of 400_000
    expect(result!.warnings).toHaveLength(1)
    expect(result!.warnings[0]).toContain('25 %')
    expect(result!.lines[0].account_number).toBe('8811')
    expect(result!.lines[1].account_number).toBe('2125')
  })

  it('defaults to maximum when desiredAmount is omitted', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 400_000,
      fiscalYear: 2025,
    })
    expect(result!.amount).toBe(100_000)
    expect(result!.warnings).toHaveLength(0)
  })

  it('honors a smaller desiredAmount', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 400_000,
      desiredAmount: 30_000,
      fiscalYear: 2025,
    })
    expect(result!.amount).toBe(30_000)
    expect(result!.warnings).toHaveLength(0)
  })

  it('returns null when base is negative (loss year)', () => {
    expect(
      proposeAvsattning({
        skattemassigtResultatBeforeAvsattning: -100_000,
        fiscalYear: 2025,
      }),
    ).toBeNull()
  })

  it('returns null when desired is zero', () => {
    expect(
      proposeAvsattning({
        skattemassigtResultatBeforeAvsattning: 400_000,
        desiredAmount: 0,
        fiscalYear: 2025,
      }),
    ).toBeNull()
  })

  it('emits balanced lines (debit 8811 = credit 21XX)', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 400_000,
      fiscalYear: 2026,
    })
    expect(result!.lines).toHaveLength(2)
    const totalDebit = result!.lines.reduce((s, l) => s + l.debit_amount, 0)
    const totalCredit = result!.lines.reduce((s, l) => s + l.credit_amount, 0)
    expect(totalDebit).toBe(totalCredit)
    expect(result!.lines[1].account_number).toBe('2126')
  })

  it('uses fiscal year for cohort account number', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 100_000,
      fiscalYear: 2027,
    })
    expect(result!.lines[1].account_number).toBe('2127')
  })

  it('reduces headroom by an already-provisioned current-year fond', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 400_000,
      fiscalYear: 2025,
      alreadyProvisioned: 60_000,
    })
    // 25% of 400_000 = 100_000 cap; 60_000 already booked -> 40_000 left
    expect(result!.amount).toBe(40_000)
  })

  it('returns null when the year cap is already fully provisioned', () => {
    expect(
      proposeAvsattning({
        skattemassigtResultatBeforeAvsattning: 400_000,
        fiscalYear: 2025,
        alreadyProvisioned: 100_000,
      }),
    ).toBeNull()
    // Over-provisioned (legacy double booking) must not propose more either
    expect(
      proposeAvsattning({
        skattemassigtResultatBeforeAvsattning: 400_000,
        fiscalYear: 2025,
        alreadyProvisioned: 150_000,
      }),
    ).toBeNull()
  })

  it('caps an explicit desiredAmount to the remaining headroom with a warning', () => {
    const result = proposeAvsattning({
      skattemassigtResultatBeforeAvsattning: 400_000,
      desiredAmount: 80_000,
      fiscalYear: 2025,
      alreadyProvisioned: 60_000,
    })
    expect(result!.amount).toBe(40_000)
    expect(result!.warnings).toHaveLength(1)
    expect(result!.warnings[0]).toContain('redan avsatt')
  })
})

describe('proposeAteforing', () => {
  it('forces full reversal of 6+ year old fonder and marks them required', () => {
    const fonder: ExistingFond[] = [
      {
        account_number: '2120',
        cohort_year: 2020,
        balance: 50_000,
        opening_balance: 50_000,
        must_return_this_year: true,
      },
    ]
    const result = proposeAteforing(fonder)
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0].amount).toBe(50_000)
    expect(result.proposals[0].required).toBe(true)
    expect(result.proposals[0].warnings[0]).toContain('6-årsgränsen')
  })

  it('skips non-mandatory fonder when no return amount requested', () => {
    const fonder: ExistingFond[] = [
      {
        account_number: '2122',
        cohort_year: 2022,
        balance: 100_000,
        opening_balance: 100_000,
        must_return_this_year: false,
      },
    ]
    const result = proposeAteforing(fonder)
    expect(result.proposals).toHaveLength(0)
  })

  it('returns the requested optional amount when user opts in', () => {
    const fonder: ExistingFond[] = [
      {
        account_number: '2123',
        cohort_year: 2023,
        balance: 80_000,
        opening_balance: 80_000,
        must_return_this_year: false,
      },
    ]
    const result = proposeAteforing(fonder, {
      returns: { '2123': 50_000 },
    })
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0].amount).toBe(50_000)
    expect(result.proposals[0].required).toBeFalsy()
  })

  it('caps optional returns to the actual balance', () => {
    const fonder: ExistingFond[] = [
      {
        account_number: '2124',
        cohort_year: 2024,
        balance: 30_000,
        opening_balance: 30_000,
        must_return_this_year: false,
      },
    ]
    const result = proposeAteforing(fonder, {
      returns: { '2124': 100_000 },
    })
    expect(result.proposals[0].amount).toBe(30_000) // capped to balance
  })

  it('emits balanced lines (debit 21XX = credit 8819)', () => {
    const fonder: ExistingFond[] = [
      {
        account_number: '2120',
        cohort_year: 2020,
        balance: 50_000,
        opening_balance: 50_000,
        must_return_this_year: true,
      },
    ]
    const result = proposeAteforing(fonder)
    const lines = result.proposals[0].lines
    expect(lines).toHaveLength(2)
    expect(lines[0].account_number).toBe('2120')
    expect(lines[0].debit_amount).toBe(50_000)
    expect(lines[1].account_number).toBe('8819')
    expect(lines[1].credit_amount).toBe(50_000)
  })

  it('never proposes a return for zero or negative closing balances', () => {
    // A negative balance is a data anomaly (e.g. a debit-only view of a
    // storno pair): proposing a negative återföring would produce an
    // uncommittable entry.
    const fonder: ExistingFond[] = [
      {
        account_number: '2125',
        cohort_year: 2025,
        balance: -396_459,
        opening_balance: 0,
        must_return_this_year: false,
      },
      {
        account_number: '2120',
        cohort_year: 2020,
        balance: 0,
        opening_balance: 0,
        must_return_this_year: true,
      },
    ]
    const result = proposeAteforing(fonder)
    expect(result.proposals).toHaveLength(0)
  })

  it('exposes constants used by callers', () => {
    expect(PFOND_AB_RATE).toBe(0.25)
    expect(PFOND_MAX_HOLD_YEARS).toBe(6)
  })
})

describe('proposeAteforing: a fond without a cohort year', () => {
  const fond2110: ExistingFond = {
    account_number: '2110',
    cohort_year: null,
    balance: 50_000,
    opening_balance: 50_000,
    must_return_this_year: false,
  }

  it('is never forced back', () => {
    const result = proposeAteforing([fond2110])
    expect(result.proposals).toEqual([])
  })

  it('is returned from the account that holds it when the user asks, named by account', () => {
    const result = proposeAteforing([fond2110], {
      returns: { '2110': 20_000 },
    })
    expect(result.proposals).toHaveLength(1)
    expect(result.proposals[0]).toMatchObject({
      label: 'Återföring periodiseringsfond konto 2110',
      amount: 20_000,
      required: false,
    })
    expect(result.proposals[0].lines[0]).toMatchObject({ account_number: '2110', debit_amount: 20_000 })
    expect(result.proposals[0].lines[1]).toMatchObject({ account_number: '8819', credit_amount: 20_000 })
  })
})

/**
 * A trial balance row of one account, its opening and closing balances
 * credit-positive (a fond is a credit balance), as generateTrialBalance gives it.
 */
function tbRow(accountNumber: string, opening: number, closing: number): TrialBalanceRow {
  const movement = closing - opening
  return {
    account_number: accountNumber,
    account_name: `Konto ${accountNumber}`,
    account_class: Number(accountNumber.charAt(0)),
    opening_debit: Math.max(0, -opening),
    opening_credit: Math.max(0, opening),
    period_debit: Math.max(0, -movement),
    period_credit: Math.max(0, movement),
    closing_debit: Math.max(0, -closing),
    closing_credit: Math.max(0, closing),
  }
}

describe('listExistingPeriodiseringsfonder', () => {
  const supabase = {} as SupabaseClient
  const mockTrialBalance = vi.mocked(generateTrialBalance)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function trialBalanceOf(rows: TrialBalanceRow[]) {
    mockTrialBalance.mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true })
  }

  it("reads the year's trial balance with every entry in it, the balance-sheet reading", async () => {
    trialBalanceOf([])

    const result = await listExistingPeriodiseringsfonder(
      supabase, 'company-1', { id: 'period-2025', period_end: '2025-12-31' },
    )

    expect(result).toEqual([])
    expect(mockTrialBalance).toHaveBeenCalledTimes(1)
    expect(mockTrialBalance).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'period-2025',
      expect.objectContaining({ closingEntry: 'include' }),
    )
  })

  it("takes a fond's opening balance from the trial balance's IB, which an IB verifikat on the year's first day opens", async () => {
    // A posted IB verifikat on 2026-01-01 that the year does not link: the
    // trial balance opens 2124 with it (findUnlinkedOpeningBalance) and keeps
    // it out of the year's movements. Read here as it opens there.
    trialBalanceOf([
      tbRow('1930', -100_000, -200_000),
      tbRow('2124', 100_000, 100_000),
    ])

    const fonder = await listExistingPeriodiseringsfonder(
      supabase, 'company-1', { id: 'period-2026', period_end: '2026-12-31' },
    )

    expect(fonder).toEqual([
      {
        account_number: '2124',
        cohort_year: 2024,
        balance: 100_000,
        opening_balance: 100_000,
        must_return_this_year: false,
      },
    ])
    // 100 000 kr at 2,55 % (SLR 2025-11-30), as INK2S 4.6a reads the same row.
    const state = { fiscalYear: 2026, periodStart: '2026-01-01', periodEnd: '2026-12-31', existingFonder: fonder }
    expect(fondSchablonintakt(state as DispositionState).amount).toBe(2_550)
  })

  it('propagates a trial balance that cannot be read', async () => {
    mockTrialBalance.mockRejectedValue(new Error('get_trial_balance_aggregates failed'))

    await expect(
      listExistingPeriodiseringsfonder(supabase, 'company-1', { id: 'period-2025', period_end: '2025-12-31' }),
    ).rejects.toThrow('get_trial_balance_aggregates failed')
  })
})

describe('existingFonderFromTrialBalance', () => {
  it('reads opening and closing credit-positive, maps cohort years and sorts the oldest first', () => {
    const result = existingFonderFromTrialBalance(
      [
        // 2125 avsatt during the year: closing 80 000, opening 0
        tbRow('2125', 0, 80_000),
        tbRow('2120', 50_000, 50_000),
        // 2129 is the 2019 collision account per the BAS 2020 seed
        tbRow('2129', 10_000, 10_000),
        // 2150 (ackumulerade överavskrivningar) is not a periodiseringsfond
        tbRow('2150', 5_000, 5_000),
        tbRow('1930', -50_000, -50_000),
      ],
      '2026-12-31',
    )

    expect(result).toEqual([
      {
        account_number: '2129',
        cohort_year: 2019,
        balance: 10_000,
        opening_balance: 10_000,
        must_return_this_year: true, // 2019 + 6 = 2025 <= 2026
      },
      {
        account_number: '2120',
        cohort_year: 2020,
        balance: 50_000,
        opening_balance: 50_000,
        must_return_this_year: true, // 2020 + 6 = 2026 <= 2026
      },
      {
        account_number: '2125',
        cohort_year: 2025,
        balance: 80_000,
        opening_balance: 0,
        must_return_this_year: false, // 2025 + 6 = 2031 > 2026
      },
    ])
  })

  it('keeps a fond booked on 211x or 213x, the whole INK2R 2.29 range, in the list', () => {
    const result = existingFonderFromTrialBalance(
      [
        // 2110 names no year: in the base, six-year limit unknown
        tbRow('2110', 200_000, 200_000),
        // 2130 is "Periodiseringsfond 2020: nr 2": cohort 2020
        tbRow('2130', 30_000, 30_000),
        tbRow('2135', 40_000, 40_000),
        tbRow('2124', 60_000, 60_000),
        // Outside 211x-213x: never a periodiseringsfond
        tbRow('2140', 9_000, 9_000),
        tbRow('2150', 70_000, 70_000),
      ],
      '2026-12-31',
    )

    // Oldest cohort first, the fond without a cohort year last
    expect(result.map((fond) => [fond.account_number, fond.cohort_year, fond.must_return_this_year])).toEqual([
      ['2130', 2020, true], // 2020 + 6 = 2026 <= 2026
      ['2124', 2024, false],
      ['2135', 2025, false],
      ['2110', null, false],
    ])
  })

  it('puts the opening balance of 211x and 213x fonder in the schablonintäkt base', () => {
    const fonder = existingFonderFromTrialBalance(
      [tbRow('2110', 200_000, 200_000), tbRow('2133', 100_000, 100_000), tbRow('2124', 100_000, 100_000)],
      '2025-12-31',
    )
    const state = { fiscalYear: 2025, periodStart: '2025-01-01', periodEnd: '2025-12-31', existingFonder: fonder }

    // 400 000 kr at 1,96 % (SLR 2024-11-30) = 7 840 kr, Skatteverket's own
    // example amount; with only the 212x account in the base it was 1 960 kr.
    expect(fondSchablonintakt(state as DispositionState).amount).toBe(7_840)
    // Nothing is past its sixth year and nothing was asked back: no återföring.
    expect(proposeAteforing(fonder).proposals).toEqual([])
  })

  it('consults the SLR table when the only opening fond is on 2110', () => {
    const fonder = existingFonderFromTrialBalance([tbRow('2110', 200_000, 200_000)], '2025-12-31')

    expect(resolveSchablonintaktRate(2025, fonder)).toBe(0.0196)
  })

  it('keeps a fond fully återförd during the year (closing 0, opening > 0)', () => {
    const result = existingFonderFromTrialBalance([tbRow('2121', 40_000, 0)], '2026-12-31')

    expect(result).toEqual([
      {
        account_number: '2121',
        cohort_year: 2021,
        balance: 0,
        opening_balance: 40_000,
        must_return_this_year: false, // 2021 + 6 = 2027 > 2026
      },
    ])
  })

  it('drops a fond account whose balances are both below the 0.005 threshold', () => {
    const result = existingFonderFromTrialBalance([tbRow('2123', 0.004, 0.004), tbRow('2124', 0, 30_000)], '2026-12-31')

    expect(result.map((fond) => fond.account_number)).toEqual(['2124'])
  })

  it('rejects an unparseable closing date', () => {
    expect(() => existingFonderFromTrialBalance([], 'not-a-date')).toThrow('Invalid closing date: not-a-date')
  })
})
