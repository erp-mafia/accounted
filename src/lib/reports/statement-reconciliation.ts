import type { SupabaseClient } from '@supabase/supabase-js'
import { generateTrialBalance, type ClosingEntryMode } from './trial-balance'
import { generateIncomeStatement } from './income-statement'
import { generateINK2Declaration } from './ink2/ink2-engine'
import { generateNEDeclaration } from './ne-bilaga/ne-engine'
import { agreesInBooks, closingAccountWarning, comparedAmount } from './declaration-tie'

import { roundOre, truncateToWholeKronor } from '@/lib/money'
import {
  filesIncomeReturn,
  resolveCompanyEntityType,
  resultClosingAccounts,
  type ResultClosingAccounts,
} from '@/lib/company/entity-type'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'
/**
 * Årets resultat, as every surface reports it, side by side.
 *
 * Every year-end problem a customer has reported was a DISAGREEMENT between two
 * of our own screens, not a single wrong screen: the årsredovisning said one
 * figure and INK2 said another, so the customer did the reconciliation for us.
 * This puts the comparison in the product.
 *
 * Two families, and the distinction is load-bearing:
 *
 *   ledger + statutory  must agree exactly (bar öre truncation). Both describe
 *                       the position after bokslut. A mismatch here is a bug or
 *                       an unfinished bokslut, and is reported as such.
 *   operational         reports the result BEFORE bokslutsdispositioner and
 *                       skatt, so it legitimately differs today. The gap is
 *                       explained rather than flagged. When Stage 2 of #1051
 *                       lands (DECISIONS.md archive 2026-07-29) the families converge and
 *                       EXPECTED_OPERATIONAL_GAP can be dropped.
 *
 * Swedish labels: this surfaces next to the bokslut and declaration figures.
 */

export type ReconciliationFamily = 'ledger' | 'statutory' | 'operational'

export interface ReconciliationFigure {
  /** Swedish surface name, as the user sees it in the app. */
  surface: string
  family: ReconciliationFamily
  /** Whole kronor, or null when the surface cannot produce a figure. */
  aretsResultat: number | null
  /** Why the figure is null, or why it legitimately differs. */
  note?: string
}

export interface StatementReconciliation {
  fiscalYear: { id: string; name: string; start: string; end: string; isClosed: boolean }
  figures: ReconciliationFigure[]
  /** Human-readable mismatches that need attention. Empty means reconciled. */
  disagreements: string[]
  isReconciled: boolean
}

/**
 * Read the booked årets resultat, with its öre, off the form's closing
 * account in the CLOSED books. 2099 (2069 in an ideell förening) holds only
 * the current year's result: the prior year's is moved to the carry by the
 * next year's resultatdisposition. A form without a carry (enskild firma)
 * closes into the account that holds the rest of its equity (2010), so there
 * it is what the resultatavslut moved to the account.
 */
async function bookedResult(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  { closing, priorYearCarry }: ResultClosingAccounts,
): Promise<number> {
  const balance = async (closingEntry: ClosingEntryMode): Promise<number> => {
    const { rows } = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry })
    const row = rows.find((r) => r.account_number === closing)
    return row ? (Number(row.closing_credit) || 0) - (Number(row.closing_debit) || 0) : 0
  }
  const closed = await balance('include')
  return roundOre(priorYearCarry === null ? closed - (await balance('exclude-final')) : closed)
}

export async function reconcileStatements(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<StatementReconciliation> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  const figures: ReconciliationFigure[] = []
  const disagreements: string[] = []

  // Many companies have no settings row, so that miss falls through to
  // companies.entity_type. A failure there throws: an unknown form would
  // compare nothing and report isReconciled: true.
  const { data: settings } = await supabase
    .from('company_settings')
    .select('entity_type')
    .eq('company_id', companyId)
    .single()
  const form = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
  const accounts = resultClosingAccounts(form)
  const incomeReturn = filesIncomeReturn(form)

  // ── Ledger ────────────────────────────────────────────────────
  const booked = await bookedResult(supabase, companyId, fiscalPeriodId, accounts)
  const ledgerNotes = [
    ...(period.is_closed ? [] : ['Räkenskapsåret är inte stängt, så resultatet ligger kvar på resultatkontona.']),
    // ink3/ink3-engine.ts holds it to the books: "Stämmer" here must not speak for it.
    ...(incomeReturn === 'INK3' ? ['INK3 ingår inte i jämförelsen. Den stäms av mot bokföringen på sidan INK3.'] : []),
  ]
  figures.push({
    surface: `Bokfört resultat (konto ${accounts.closing})`,
    family: 'ledger',
    aretsResultat: truncateToWholeKronor(booked),
    note: ledgerNotes.join(' ') || undefined,
  })

  // ── Statutory: whichever declaration applies to this entity ───
  // Dispatched on entity_type, NOT by calling a generator and catching its
  // throw. Catch-as-control-flow swallowed genuine failures too (an internal
  // computation error, or generateTrialBalance's closing_entry_id guard on a
  // closed period) and mapped them to a null figure, which the comparison below
  // skips, so a real bug in the declaration generator made this function report
  // isReconciled: true. That is the exact opposite of what it exists to do.
  // The declaration's result with its öre, which is what the books must hold:
  // the filed rows each drop their own.
  let declaredWithOre: number | null = null
  let ink2Warnings: string[] = []
  const filesInk2 = incomeReturn === 'INK2'

  if (filesInk2 || incomeReturn === 'NE') {
    try {
      if (filesInk2) {
        const ink2 = await generateINK2Declaration(supabase, companyId, fiscalPeriodId)
        figures.push({
          surface: 'INK2R (3.26/3.27)',
          family: 'statutory',
          aretsResultat: ink2.ink2r['7450'] - ink2.ink2r['7550'],
        })
        declaredWithOre = ink2.resultWithOre
        ink2Warnings = ink2.warnings
      } else {
        const ne = await generateNEDeclaration(supabase, companyId, fiscalPeriodId)
        figures.push({
          surface: 'NE-bilaga (R11)',
          family: 'statutory',
          aretsResultat: ne.rutor.R11,
          note: 'NE-bilagan redovisar resultatet före skatt; det beskattas hos ägaren.',
        })
        declaredWithOre = ne.resultWithOre
      }
    } catch (err) {
      // The applicable declaration exists but could not be produced. That is a
      // finding, not an absence: surface it instead of returning "reconciled".
      const reason = err instanceof Error ? err.message : String(err)
      figures.push({
        surface: filesInk2 ? 'INK2R (3.26/3.27)' : 'NE-bilaga (R11)',
        family: 'statutory',
        aretsResultat: null,
        note: `Deklarationen kunde inte genereras: ${reason}`,
      })
      disagreements.push(
        `Deklarationen kunde inte genereras och kan därför inte stämmas av mot bokföringen: ${reason}`,
      )
    }
  } else if (incomeReturn !== 'INK3') {
    figures.push({
      surface: 'Deklaration',
      family: 'statutory',
      aretsResultat: null,
      note: 'Ingen deklarationsblankett stöds för den här företagsformen.',
    })
  }

  // ── Operational ───────────────────────────────────────────────
  const incomeStatement = await generateIncomeStatement(supabase, companyId, fiscalPeriodId)
  figures.push({
    surface: 'Resultaträkning',
    family: 'operational',
    aretsResultat: truncateToWholeKronor(incomeStatement.net_result),
    note: 'Visar resultatet före bokslutsdispositioner och skatt.',
  })

  // ── Compare within the families that must agree ───────────────
  const statutory = figures.find((f) => f.family === 'statutory')
  if (period.is_closed && statutory && declaredWithOre !== null) {
    const closingAccountNote = closingAccountWarning(declaredWithOre, booked, accounts.closing)
    if (ink2Warnings.includes(closingAccountNote)) {
      // 2099 holds something else than the result, and the INK2 page has found the result moved to eget kapital all the same.
      const ledger = figures.find((f) => f.family === 'ledger')
      if (ledger) ledger.note = closingAccountNote
    } else if (!agreesInBooks(declaredWithOre, booked)) {
      const declared = `${statutory.surface} bygger på ett resultat på ${comparedAmount(declaredWithOre)}, men`
      disagreements.push(
        accounts.priorYearCarry === null
          ? `${declared} bokslutet förde ${comparedAmount(booked)} till konto ${accounts.closing}. Deklarationen stämmer inte med bokslutet.`
          : `${declared} bokföringen visar ${comparedAmount(booked)} på konto ${accounts.closing}. Deklarationen stämmer inte med det fastställda bokslutet.`,
      )
    } else if (statutory.aretsResultat !== truncateToWholeKronor(booked)) {
      // Two different figures and "Stämmer": say why.
      const why = 'Blanketten fylls i med hela kronor på varje rad, utan ören, så summan kan skilja några kronor från bokföringen.'
      statutory.note = statutory.note ? `${statutory.note} ${why}` : why
    }
  }

  return {
    fiscalYear: {
      id: period.id as string,
      name: period.name as string,
      start: period.period_start as string,
      end: period.period_end as string,
      isClosed: period.is_closed as boolean,
    },
    figures,
    disagreements,
    isReconciled: disagreements.length === 0,
  }
}
