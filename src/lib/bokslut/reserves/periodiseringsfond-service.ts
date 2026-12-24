import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fondMovementsFromTrialBalance } from '@/lib/reports/ink2/periodiseringsfond-uppraekning'
import type { TrialBalanceRow } from '@/types'
import type { ProposedDisposition } from '../types'
import { cohortYearFromAccount } from '@/lib/reports/ink2/periodiseringsfond-cohort'

export { cohortYearFromAccount }

/** Maximum periodiseringsfond avsättning for aktiebolag: 25 % of skattemässigt
 *  resultat före avsättning. Enskild firma uses 30 % but is handled in NE/INK1
 *  rather than booked. */
export const PFOND_AB_RATE = 0.25
export const PFOND_AB_RATE_PCT = '25 %'

/** Whole kronor: the 25 % of the överskott before the avdrag, never above it. */
function maxAvsattning(overskottBeforeAvdrag: number): number {
  return Math.floor(Math.max(0, Math.floor(roundOre(overskottBeforeAvdrag))) * PFOND_AB_RATE)
}

/** Over the cap by this much is rounding (the declaration's rows drop their öre), not an avdrag to correct. */
const PFOND_CAP_ROUNDING_KR = 3

/**
 * The cap when an avsättning on the books is above it, null while it is not:
 * "Juridiska personer får dra av högst ett belopp som motsvarar 25 procent av
 * överskottet av näringsverksamheten före avdraget" (IL 30 kap. 5 §). The
 * överskott can fall after the avsättning is booked, and one booked by hand
 * was never held to it. The bokslut holds the tax until it is corrected, and
 * the declaration says it.
 */
export function exceededAvsattningCap(avsattning: number, overskottBeforeAvdrag: number): number | null {
  const max = maxAvsattning(overskottBeforeAvdrag)
  return avsattning - max > PFOND_CAP_ROUNDING_KR ? max : null
}

/** Mandatory holding period: a fond avsatt år N must be återförd no later
 *  than räkenskapsår N+6 (IL 30 kap 7 §). */
export const PFOND_MAX_HOLD_YEARS = 6

/**
 * Schablonintäkt rate on periodiseringsfonder for juridiska personer
 * (IL 30 kap 6a §): statslåneräntan 30 November of the year preceding the
 * calendar year in which the beskattningsår ends, floored at 0.5 %. Note:
 * the rate is the SLR itself, NOT SLR + 1 procentenhet (that formula is
 * negativ räntefördelning). Keyed by the closing calendar year.
 *
 * The table starts at closing year 2020. The "100 % of SLR" rule applies to
 * beskattningsår that START 2019-01-01 or later (prop. 2017/18:245; before
 * that the rate was 72 % of SLR), so a 2019 closing can still be a brutet
 * räkenskapsår under the old factor: 2019 and earlier therefore stay
 * unmapped (fail closed) rather than carry a value that is wrong for some
 * companies. SLR values per Riksgälden's 30 November announcements.
 */
const SCHABLONINTAKT_RATE_BY_CLOSING_YEAR: Record<number, number> = {
  2020: 0.005, // SLR 2019-11-30 = -0.09 %, floored to 0.5 %
  2021: 0.005, // SLR 2020-11-30 = -0.10 %, floored to 0.5 %
  2022: 0.005, // SLR 2021-11-30 = 0.23 %, floored to 0.5 %
  2023: 0.0194, // SLR 2022-11-30 = 1.94 %
  2024: 0.0262, // SLR 2023-11-30 = 2.62 %
  2025: 0.0196, // SLR 2024-11-30 = 1.96 %
  2026: 0.0255, // SLR 2025-11-30 = 2.55 %
  2027: 0.0288, // SLR 2026-11-30 = 2.88 %
}

/**
 * Thrown when the closing year has no SLR in the table. Carries a registry
 * code so errorResponse() maps it to a specific Swedish message instead of a
 * generic "oväntat serverfel", and the fiscal year so the UI or an agent can
 * name the year.
 */
export class SchablonintaktRateNotConfiguredError extends Error {
  readonly code = 'SCHABLONINTAKT_RATE_NOT_CONFIGURED'
  constructor(readonly fiscalYear: number) {
    super(
      `Schablonintäkt rate for fiscal year ${fiscalYear} is not configured. `
      + 'Add the SLR (30 Nov of the preceding year, floor 0.5 %) to '
      + 'SCHABLONINTAKT_RATE_BY_CLOSING_YEAR in periodiseringsfond-service.ts.',
    )
    this.name = 'SchablonintaktRateNotConfiguredError'
  }
}

/**
 * Fail closed for unmapped years: a statutory rate must never be guessed.
 * The table is an annual maintenance item (Riksbanken publishes the SLR on
 * 30 November); a missing year surfaces loudly here instead of silently
 * producing a wrong INK2S 4.6a adjustment. POST callers can still override
 * the rate per request while the table update lands.
 */
export function getSchablonintaktRate(fiscalYear: number): number {
  const rate = SCHABLONINTAKT_RATE_BY_CLOSING_YEAR[fiscalYear]
  if (rate === undefined) throw new SchablonintaktRateNotConfiguredError(fiscalYear)
  return rate
}

/**
 * Resolve the schablonintäkt rate for one bokslut run. The rate only matters
 * when some periodiseringsfond account carried a balance at beskattningsårets ingång
 * (IL 30 kap 6a §: schablonintäkt = rate × opening fond balance), so a
 * company without periodiseringsfonder never consults the table and never
 * fails on an unmapped year: the bokslut wizard must not 500 for the common
 * no-fond AB just because that year's SLR is missing (which is exactly what
 * happened for every pre-2025 closing before the table was backfilled). With
 * opening fonder the table is authoritative unless the caller supplied a
 * validated override; a missing year still fails closed.
 */
export function resolveSchablonintaktRate(
  fiscalYear: number,
  existingFonder: ReadonlyArray<Pick<ExistingFond, 'opening_balance'>>,
  override?: number,
): number {
  if (override !== undefined) return override
  const hasOpeningBalance = existingFonder.some((f) => f.opening_balance > 0)
  if (!hasOpeningBalance) return 0
  return getSchablonintaktRate(fiscalYear)
}

/**
 * BAS account convention: account = '212' + (fiscalYear % 10). 2020 → '2120',
 * 2025 → '2125'. The collision year 2019/2029 maps to '2129' per the BAS
 * 2020 seed; if a company has fonder in both years on the same account, the
 * service surfaces a warning so the user can split the balance manually.
 */
export function getPeriodiseringsfondCohortAccount(fiscalYear: number): string {
  if (fiscalYear === 2019) return '2129'
  return '212' + (fiscalYear % 10).toString()
}

export interface ExistingFond {
  /** BAS account number holding the fond (e.g. '2120'). */
  account_number: string
  /** Cohort year derived from account naming convention (e.g. 2020 for 2120
   *  and for 2130, its "nr 2" twin). Null for a fond account that names no
   *  year (211x): it counts in the schablonintäkt base, but the six-year
   *  limit cannot be checked for it. */
  cohort_year: number | null
  /** Current credit balance (positive = liability balance). */
  balance: number
  /** Credit balance at the START of the fiscal period (beskattningsårets
   *  ingång). This is the schablonintäkt base per IL 30 kap 6a §: a fond
   *  avsatt in this year's bokslut has opening 0 and yields none, while a
   *  fond fully återförd during the year still yields it in full. */
  opening_balance: number
  /** True if the fond must be returned this year (cohort_year + 6 ≤ closing_year).
   *  Always false when the cohort year is unknown. */
  must_return_this_year: boolean
}

export interface PfondAvsattningInput {
  /** Skattemässigt resultat före avsättning. 25 % cap is applied to this. */
  skattemassigtResultatBeforeAvsattning: number
  /** Amount the user wants to set aside. Defaults to the maximum (25 %). */
  desiredAmount?: number
  /** Closing year of the fiscal period (e.g. 2025 for FY ending 2025-12-31).
   *  Determines which cohort account to use. */
  fiscalYear: number
  /** Balance already booked on this year's cohort account (a previous
   *  avsättning in the same bokslut). Reduces the remaining headroom under
   *  the 25 % cap so re-running the flow can never double-provision. */
  alreadyProvisioned?: number
}

export interface PfondAvsattningComputation {
  rate: number
  maxAmount: number
  desiredAmount: number
  actualAmount: number
  cohortAccount: string
  cohortYear: number
  cappedToMax: boolean
  alreadyProvisioned: number
}

/**
 * Propose a periodiseringsfond avsättning. Caps the user's desired amount
 * to 25 % of skattemässigt resultat före avsättning (rounded down to whole
 * krona). Returns null when no positive avsättning would result (loss year
 * or zero desired).
 */
export function proposeAvsattning(input: PfondAvsattningInput): ProposedDisposition | null {
  const maxAmount = maxAvsattning(input.skattemassigtResultatBeforeAvsattning)
  // The 25 % cap applies to the YEAR's total avsättning: anything already
  // booked on this year's cohort account consumes headroom.
  const alreadyProvisioned = Math.max(0, Math.floor(roundOre(input.alreadyProvisioned ?? 0)))
  const headroom = Math.max(0, maxAmount - alreadyProvisioned)
  const desiredAmount = Math.max(0, Math.floor(input.desiredAmount ?? headroom))
  const actualAmount = Math.min(desiredAmount, headroom)
  const cohortAccount = getPeriodiseringsfondCohortAccount(input.fiscalYear)
  const cappedToMax = desiredAmount > headroom

  if (actualAmount === 0) {
    return null
  }

  const computation: PfondAvsattningComputation = {
    rate: PFOND_AB_RATE,
    maxAmount,
    desiredAmount,
    actualAmount,
    cohortAccount,
    cohortYear: input.fiscalYear,
    cappedToMax,
    alreadyProvisioned,
  }

  const warnings: string[] = []
  if (cappedToMax) {
    warnings.push(
      alreadyProvisioned > 0
        ? `Begärt belopp (${desiredAmount} kr) översteg kvarvarande utrymme under ${PFOND_AB_RATE_PCT}-taket (${maxAmount} kr, varav ${alreadyProvisioned} kr redan avsatt). Avsättningen begränsades till ${headroom} kr.`
        : `Begärt belopp (${desiredAmount} kr) översteg ${PFOND_AB_RATE_PCT}-taket. Avsättningen begränsades till ${maxAmount} kr.`,
    )
  }

  return {
    kind: 'periodiseringsfond_avsattning',
    label: `Avsättning till periodiseringsfond ${input.fiscalYear}`,
    description: `Debet 8811, kredit ${cohortAccount}. Max ${PFOND_AB_RATE_PCT} av skattemässigt resultat.`,
    amount: actualAmount,
    lines: [
      {
        account_number: '8811',
        debit_amount: actualAmount,
        credit_amount: 0,
        line_description: `Avsättning periodiseringsfond ${input.fiscalYear}`,
      },
      {
        account_number: cohortAccount,
        debit_amount: 0,
        credit_amount: actualAmount,
        line_description: `Periodiseringsfond ${input.fiscalYear}`,
      },
    ],
    warnings,
    computation: computation as unknown as Record<string, unknown>,
  }
}

/**
 * The periodiseringsfonder of one fiscal year, read off the year's trial
 * balance with every entry included: `opening_balance` is the ingående balans
 * the trial balance opens each fond account with, `balance` its utgående
 * balans. The trial balance decides what the year's IB is: the linked IB
 * verifikat, or for a year without one the balances carried from earlier
 * years plus a posted IB verifikat on the year's first day that the year does
 * not link (findUnlinkedOpeningBalance), kept out of the year's movements.
 * INK2S 4.6a, 4.6d and INK2R 2.29 read the same trial balance rows (4.6d
 * through fondMovementsFromTrialBalance, as here), so the bokslut's
 * schablonintäkt, uppräkning and återföringar rest on the fonder the
 * declaration files.
 *
 * This read once summed the fond accounts' lines itself and split them at the
 * year's first day, which took such an IB verifikat for a movement of the
 * year: the fond opened at 0, so the bolagsskatt left out the schablonintäkt
 * INK2S 4.6a declared, and on an account with earlier history it counted
 * twice.
 */
export async function listExistingPeriodiseringsfonder(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
): Promise<ExistingFond[]> {
  const { rows } = await generateTrialBalance(supabase, companyId, period.id, {
    closingEntry: 'include',
    // The chart only labels rows; the amounts never depend on it.
    chart: [],
  })
  return existingFonderFromTrialBalance(rows, period.period_end)
}

/**
 * The fonder in a fiscal year's trial balance rows (closing entries
 * included): every INK2R 2.29 account (211x-213x), since IL 30 kap. 6 a §
 * puts every fond the company has at beskattningsårets ingång in the base,
 * whichever of those accounts it is booked on. Marks any fond whose
 * cohort_year + 6 ≤ closing_year as `must_return_this_year`. Accounts where
 * BOTH balances are zero are dropped; a fond fully återförd during the year
 * is kept (closing 0, opening > 0) so its schablonintäkt survives.
 */
export function existingFonderFromTrialBalance(
  rows: readonly TrialBalanceRow[],
  closingDate: string,
): ExistingFond[] {
  const closingYear = parseInt(closingDate.slice(0, 4), 10)
  if (Number.isNaN(closingYear)) {
    throw new Error(`Invalid closing date: ${closingDate}`)
  }

  const fonder: ExistingFond[] = []
  for (const { accountNumber, opening, closing } of fondMovementsFromTrialBalance(rows)) {
    if (Math.abs(closing) < 0.005 && Math.abs(opening) < 0.005) continue
    const cohortYear = cohortYearFromAccount(accountNumber)
    fonder.push({
      account_number: accountNumber,
      cohort_year: cohortYear,
      balance: roundOre(closing),
      opening_balance: roundOre(opening),
      must_return_this_year:
        cohortYear !== null && cohortYear + PFOND_MAX_HOLD_YEARS <= closingYear,
    })
  }

  // Oldest cohort first; fonder without a cohort year last.
  fonder.sort((a, b) => {
    if (a.cohort_year !== b.cohort_year) {
      if (a.cohort_year === null) return 1
      if (b.cohort_year === null) return -1
      return a.cohort_year - b.cohort_year
    }
    return a.account_number.localeCompare(b.account_number)
  })
  return fonder
}

export interface PfondAteforingProposal {
  /** One proposal per individual fond being returned. The wizard renders these
   *  as separate cards; mandatory ones (must_return_this_year) cannot be skipped. */
  proposals: ProposedDisposition[]
}

/**
 * Propose periodiseringsfond reversals. Forces reversal of any fond reaching
 * its 6-year limit; offers optional reversal of newer fonder. The
 * schablonintäkt on the fonder is not an återföring: the bokslut takes it
 * from the declaration's computation (fondSchablonintakt in
 * dispositions-proposal-builder).
 */
export function proposeAteforing(
  existingFonder: ExistingFond[],
  options: {
    /** Map from account_number to desired return amount. Omit entries the
     *  user does not want to return (mandatory ones are returned regardless). */
    returns?: Record<string, number>
  } = {},
): PfondAteforingProposal {
  const proposals: ProposedDisposition[] = []

  for (const fond of existingFonder) {
    const fondName = fond.cohort_year === null
      ? `konto ${fond.account_number}`
      : String(fond.cohort_year)

    // A fond with no (or negative) closing balance has nothing to return.
    // Negative balances are a data anomaly (e.g. a debit-only view of a
    // storno pair); proposing a negative återföring would produce an
    // uncommittable entry.
    if (fond.balance <= 0) continue

    const desiredReturn = options.returns?.[fond.account_number] ?? 0
    const isMandatory = fond.must_return_this_year
    const returnAmount = isMandatory
      ? fond.balance // forced full reversal
      : Math.min(Math.max(0, Math.floor(desiredReturn)), fond.balance)

    if (returnAmount <= 0) continue

    const warnings: string[] = []
    if (isMandatory) {
      warnings.push(
        `Periodiseringsfond ${fondName} har nått 6-årsgränsen och måste återföras.`,
      )
    }

    proposals.push({
      kind: 'periodiseringsfond_ateforing',
      label: `Återföring periodiseringsfond ${fondName}`,
      description: `Debet ${fond.account_number}, kredit 8819.`,
      amount: returnAmount,
      lines: [
        {
          account_number: fond.account_number,
          debit_amount: returnAmount,
          credit_amount: 0,
          line_description: `Återföring periodiseringsfond ${fondName}`,
        },
        {
          account_number: '8819',
          debit_amount: 0,
          credit_amount: returnAmount,
          line_description: `Återföring periodiseringsfond ${fondName}`,
        },
      ],
      warnings,
      computation: {
        cohort_year: fond.cohort_year,
        opening_balance: fond.balance,
        return_amount: returnAmount,
        was_mandatory: isMandatory,
      },
      required: isMandatory,
    })
  }

  return { proposals }
}
