import type { SupabaseClient } from '@supabase/supabase-js'
import { generateTrialBalance } from './trial-balance'
import type { DimensionSelection } from './dimension-filter'
import { isZeroOre, roundOre } from '@/lib/money'
import { isAretsResultatAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import type { IncomeStatementReport, IncomeStatementSection, TrialBalanceRow } from '@/types'
import { internalAccountingNet } from './internal-accounting'
import {
  AKTIVERAT_ARBETE_RANGES,
  INCOME_STATEMENT_DEFINITIONS,
  NETTOOMSATTNING_RANGES,
  OVRIGA_RORELSEINTAKTER_RANGES,
  inAccountRanges,
  type AccountRange,
} from './income-definitions'

/**
 * Generate Income Statement (Resultaträkning)
 *
 * Filters to class 3-8 accounts:
 * - Rörelseintäkter (3xxx): Revenue. total_revenue is all of class 3; the
 *   statutory nettoomsättning (3000-3799) and the other RR revenue lines are
 *   returned separately, see income-definitions.ts
 * - Rörelsekostnader (4-7xxx): Operating expenses
 * - Finansiella poster (8xxx): Financial items
 * - Resultat före bokslutstransaktioner: Net result (not årets resultat:
 *   every year-end entry is left out, see below)
 */
export async function generateIncomeStatement(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options?: {
    fromDate?: string
    toDate?: string
    /** SIE dim → code filter ({"6":"P001"}, or several codes summed). P&L-safe: see trial-balance.ts. */
    dimensions?: DimensionSelection
  }
): Promise<IncomeStatementReport> {
  // Exclude year-end closing entries: after closing, P&L accounts (3-8) are
  // zeroed by the closing verifikat (8999 → 2099). Including them collapses
  // the resultaträkning to zero. The income statement must reflect the
  // pre-closing activity for the year.
  const { rows } = await generateTrialBalance(supabase, companyId, fiscalPeriodId, {
    // Operational convention, unchanged. Moving this to 'exclude-final' is
    // Stage 2 of #1051 and deliberately deferred: see DECISIONS.md archive 2026-07-29.
    closingEntry: 'exclude-all-year-end',
    fromDate: options?.fromDate,
    toDate: options?.toDate,
    dimensions: options?.dimensions,
  })

  // With a fromDate after period start, the trial balance rolls all earlier
  // activity (P&L accounts included) into the opening columns, so the closing
  // columns hold year-to-date figures, not the requested window. A ranged
  // resultaträkning must therefore sum period movements only: the same
  // convention resultatrapport uses. Without a fromDate the closing columns
  // equal the movements for P&L accounts and behavior is unchanged.
  return buildIncomeStatementFromRows(rows, {
    periodMovements: Boolean(options?.fromDate),
  })
}

/**
 * Pure income-statement assembly from trial balance rows. Extracted so
 * callers that already hold pre-computed rows (e.g. the KPI route's
 * single-round-trip aggregate path) can reuse the section/rounding logic
 * without re-fetching journal lines. The rows must come from a trial
 * balance generated with excludeYearEndClosing (see generateIncomeStatement
 * above for why).
 */
export function buildIncomeStatementFromRows(
  rows: TrialBalanceRow[],
  buildOptions?: {
    /**
     * Sum period movements (period_debit/period_credit) instead of closing
     * balances. Required whenever the rows were generated with a fromDate
     * after period start: the roll-forward puts pre-range P&L activity into
     * the opening columns and the closing columns become year-to-date.
     */
    periodMovements?: boolean
  }
): IncomeStatementReport {
  const periodMovements = buildOptions?.periodMovements ?? false
  // Filter to income/expense accounts (class 3-8)
  const incomeExpenseRows = rows.filter(
    (r) => r.account_class >= 3 && r.account_class <= 8
  )

  // Revenue sections (class 3)
  const revenueSections = buildSections(
    incomeExpenseRows.filter((r) => r.account_class === 3),
    {
      '30': 'Huvudintäkter',
      '31': 'Momsfria intäkter',
      '32': 'Förmåner',
      '33': 'Försäljning tjänster utanför Sverige',
      '34': 'Egna uttag',
      '35': 'Fakturerade kostnader',
      '36': 'Sidointäkter',
      '37': 'Intäktskorrigeringar',
      '38': 'Aktiverat arbete',
      '39': 'Övriga rörelseintäkter',
    },
    'credit', // Revenue has credit normal balance
    'Övriga intäkter',
    periodMovements,
  )

  // Expense sections (class 4-7)
  const expenseSections = buildSections(
    incomeExpenseRows.filter((r) => r.account_class >= 4 && r.account_class <= 7),
    {
      '40': 'Varor och material',
      '41': 'Förändring lager',
      '42': 'Sålda handelsvaror VMB',
      '43': 'Råvaror och material',
      '44': 'Inköp omvänd betalningsskyldighet',
      '45': 'Inköp utlandet',
      '46': 'Underentreprenader och legoarbeten',
      '47': 'Erhållna rabatter',
      '48': 'Andra produktionskostnader',
      '49': 'Lagerförändringar',
      '50': 'Lokalkostnader',
      '51': 'Fastighetskostnader',
      '52': 'Hyra av tillgångar',
      '53': 'Energikostnader',
      '54': 'Förbrukningsinventarier och förbrukningsmaterial',
      '55': 'Reparation och underhåll',
      '56': 'Transportkostnader',
      '57': 'Frakter och transporter',
      '58': 'Resekostnader',
      '59': 'Reklam och PR',
      '60': 'Övriga försäljningskostnader',
      '61': 'Kontorsmateriel',
      '62': 'Tele och post',
      '63': 'Försäkringar och riskkostnader',
      '64': 'Förvaltningskostnader',
      '65': 'Övriga externa tjänster',
      '67': 'Särskilt för ideella föreningar och stiftelser',
      '68': 'Inhyrd personal',
      '69': 'Övriga kostnader',
      '70': 'Löner kollektivanställda',
      '72': 'Löner tjänstemän/företagsledare',
      '73': 'Kostnadsersättningar och förmåner',
      '74': 'Pensionskostnader',
      '75': 'Sociala avgifter',
      '76': 'Övriga personalkostnader',
      '77': 'Nedskrivningar',
      '78': 'Avskrivningar',
      '79': 'Övriga rörelsekostnader',
    },
    'debit', // Expenses have debit normal balance
    'Övriga kostnader',
    periodMovements,
  )

  // Financial sections (class 8): exclude årets resultat (8990-8999).
  // These are closing accounts: when an omföring posts "8999 debit → 2099
  // credit" (or through 8990) to move the computed profit into equity,
  // including that debit balance here cancels out the revenue/expense
  // difference and drives net_result to zero. The income statement shows the
  // *computed* årets resultat as (revenue - expenses + financial), so their
  // own balance must stay out.
  const financialSections = buildSections(
    incomeExpenseRows.filter(
      (r) => r.account_class === 8 && !isAretsResultatAccount(r.account_number)
    ),
    {
      '80': 'Resultat andelar koncernföretag',
      '81': 'Resultat andelar intresseföretag',
      '82': 'Resultat övriga värdepapper',
      '83': 'Ränteintäkter',
      '84': 'Räntekostnader',
      '88': 'Bokslutsdispositioner',
      '89': 'Skatter och årets resultat',
    },
    'mixed',
    'Övriga finansiella poster',
    periodMovements,
  )

  const totalRevenue = revenueSections.reduce((sum, s) => sum + s.subtotal, 0)
  const totalExpenses = expenseSections.reduce((sum, s) => sum + s.subtotal, 0)
  const totalFinancial = financialSections.reduce((sum, s) => sum + s.subtotal, 0)

  // Statutory RR revenue lines, summed from the same rounded row amounts as
  // the sections so nettoomsattning + aktiverat_arbete + ovriga_rorelseintakter
  // always equals total_revenue for 4-digit BAS accounts.
  const revenueRows = revenueSections.flatMap((s) => s.rows)
  const sumRanges = (ranges: readonly AccountRange[]) =>
    roundOre(
      revenueRows
        .filter((row) => inAccountRanges(row.account_number, ranges))
        .reduce((sum, row) => sum + row.amount, 0),
    )

  const netResult = roundOre(totalRevenue - totalExpenses + totalFinancial)
  const internal = internalAccountingNet(rows, (r) =>
    periodMovements ? r.period_credit - r.period_debit : r.closing_credit - r.closing_debit)

  return {
    revenue_sections: revenueSections.filter((s) => s.rows.length > 0),
    total_revenue: roundOre(totalRevenue),
    expense_sections: expenseSections.filter((s) => s.rows.length > 0),
    total_expenses: roundOre(totalExpenses),
    financial_sections: financialSections.filter((s) => s.rows.length > 0),
    total_financial: roundOre(totalFinancial),
    net_result: netResult,
    ...(isZeroOre(internal) ? {} : { internal_accounting: { amount: internal, result: roundOre(netResult + internal) } }),
    nettoomsattning: sumRanges(NETTOOMSATTNING_RANGES),
    aktiverat_arbete: sumRanges(AKTIVERAT_ARBETE_RANGES),
    ovriga_rorelseintakter: sumRanges(OVRIGA_RORELSEINTAKTER_RANGES),
    rorelseresultat: roundOre(totalRevenue - totalExpenses),
    definitions: INCOME_STATEMENT_DEFINITIONS,
    period: { start: '', end: '' }, // Will be filled by caller
  }
}

/**
 * Build report sections from trial balance rows.
 *
 * Every row is assigned to exactly one section: either a known 2-digit group
 * (from `groupLabels`) or the `fallbackTitle` catch-all for any group not in
 * the map. The catch-all is what keeps the report complete: without it, an
 * account whose group code is missing from `groupLabels` (e.g. 53xx
 * energikostnader, 48xx, 67xx) would be silently dropped from both the
 * breakdown and the computed subtotal/total/net_result.
 */
function buildSections(
  rows: TrialBalanceRow[],
  groupLabels: Record<string, string>,
  normalBalance: 'debit' | 'credit' | 'mixed',
  fallbackTitle: string,
  periodMovements = false
): IncomeStatementSection[] {
  const makeSection = (title: string, groupRows: TrialBalanceRow[]): IncomeStatementSection => {
    const sectionRows = groupRows.map((r) => {
      // Expenses (debit) use debit - credit; revenue (credit) and financial
      // (mixed) use credit - debit. Ranged reports sum the window's movements
      // (period columns); full-period reports keep the closing columns.
      const debit = periodMovements ? r.period_debit : r.closing_debit
      const credit = periodMovements ? r.period_credit : r.closing_credit
      const amount =
        normalBalance === 'debit'
          ? debit - credit
          : credit - debit

      return {
        account_number: r.account_number,
        account_name: r.account_name,
        amount: roundOre(amount),
      }
    })

    const subtotal = sectionRows.reduce((sum, r) => sum + r.amount, 0)

    return {
      title,
      rows: sectionRows.filter((r) => Math.abs(r.amount) > 0.005),
      subtotal: roundOre(subtotal),
    }
  }

  const sections: IncomeStatementSection[] = []
  const matched = new Set<string>()

  for (const [groupCode, title] of Object.entries(groupLabels)) {
    const groupRows = rows.filter((r) => r.account_number.startsWith(groupCode))
    if (groupRows.length === 0) continue
    for (const r of groupRows) matched.add(r.account_number)
    sections.push(makeSection(title, groupRows))
  }

  // Catch-all: any row whose 2-digit group is not in groupLabels. Guarantees no
  // account is ever excluded from the subtotal/total/net_result.
  const orphans = rows.filter((r) => !matched.has(r.account_number))
  if (orphans.length > 0) sections.push(makeSection(fallbackTitle, orphans))

  return sections
}
