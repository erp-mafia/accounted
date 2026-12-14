/**
 * The booking proposed for each waiting expense report of a company
 * (lib/expenses/employee-report-proposal.ts), with the account found the
 * way the approval form finds it: the seller's counterparty template, read
 * by the rule "Bokför direkt" applies (templateCostAccount), else the
 * account of the company's latest utlägg for the same seller
 * (lib/expenses/learned-account.ts). A report the reader made themselves
 * gets none: they do not decide it.
 *
 * A proposal only: the row shows it and one press sends it back as the
 * decision, which is validated and registered as every approval is, and
 * marked as made without the form (review_shown false), so a booking review
 * rule still stops it. Best effort: a read that fails leaves every report
 * without a proposal, and the form opens as before.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { findCounterpartyTemplateForName } from '@/lib/bookkeeping/counterparty-templates'
import type { CompanyEmployeeExpenseReport } from '@/lib/expenses/employee-expense-reports'
import {
  proposeEmployeeReportApproval,
  proposedFiguresOf,
  type EmployeeReportApprovalProposal,
} from '@/lib/expenses/employee-report-proposal'
import { learnedExpenseAccount, merchantKey, type ExpenseAccountHistoryRow } from '@/lib/expenses/learned-account'
import { templateCostAccount } from '@/lib/inkorg/owner-paid'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

export interface ProposedEmployeeExpenseApproval extends EmployeeReportApprovalProposal {
  /** The account's name in the company's chart, for the row. */
  expense_account_name: string | null
}

export type EmployeeExpenseReportWithProposal = CompanyEmployeeExpenseReport & {
  /** The booking one press registers, or null: the form decides. */
  proposal: ProposedEmployeeExpenseApproval | null
}

export async function withApprovalProposals(
  supabase: SupabaseClient,
  companyId: string,
  reports: CompanyEmployeeExpenseReport[],
  log: Pick<Logger, 'warn'>,
): Promise<EmployeeExpenseReportWithProposal[]> {
  const none = () => reports.map((report) => ({ ...report, proposal: null }))
  const sellerOf = (report: CompanyEmployeeExpenseReport) => report.reading?.supplier?.name?.trim() || null
  // Only reports that would have a proposal with an account are looked up at all.
  const candidates = reports.filter((report) => !report.own && sellerOf(report) && proposedFiguresOf(report))
  if (candidates.length === 0) return none()

  try {
    const [claims, chart] = await Promise.all([
      fetchAllRows<ExpenseAccountHistoryRow>(({ from, to }) =>
        supabase
          .from('expense_claims')
          .select('description, expense_account, created_at')
          .eq('company_id', companyId)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to),
      ),
      fetchAllRows<{ account_number: string; account_name: string | null }>(({ from, to }) =>
        supabase
          .from('chart_of_accounts')
          .select('account_number, account_name')
          .eq('company_id', companyId)
          .eq('is_active', true)
          .order('account_number', { ascending: true })
          .range(from, to),
      ),
    ])
    const names = new Map(chart.map((account) => [account.account_number, account.account_name]))
    // An empty chart rules nothing out in learnedExpenseAccount; here it means no account can be proposed.
    if (names.size === 0) return none()
    const chartNumbers = new Set(names.keys())

    // One lookup per seller, however many receipts it has.
    const accountBySeller = new Map<string, string | null>()
    for (const report of candidates) {
      const seller = sellerOf(report) as string
      const key = merchantKey(seller)
      if (accountBySeller.has(key)) continue
      const match = await findCounterpartyTemplateForName(supabase, companyId, seller)
      const learned = learnedExpenseAccount({
        templateAccount: templateCostAccount(match),
        merchant: seller,
        claims,
        chart: chartNumbers,
      })
      accountBySeller.set(key, learned?.account ?? null)
    }

    return reports.map((report) => {
      const seller = sellerOf(report)
      const proposal =
        report.own || !seller ? null : proposeEmployeeReportApproval(report, accountBySeller.get(merchantKey(seller)) ?? null)
      return {
        ...report,
        proposal: proposal ? { ...proposal, expense_account_name: names.get(proposal.expense_account) ?? null } : null,
      }
    })
  } catch (err) {
    log.warn('booking proposals for employee expense reports were not read: the form decides each', {
      company_id: companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return none()
  }
}
