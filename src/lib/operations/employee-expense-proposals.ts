/**
 * The booking proposed for each waiting expense report of a company
 * (lib/expenses/employee-report-proposal.ts), with the account the company
 * booked the seller on before: the seller's counterparty template, read by
 * the rule "Bokför direkt" applies (templateCostAccount), else the account
 * of the company's latest utlägg for the same seller
 * (lib/expenses/learned-account.ts).
 *
 * One press books what is proposed, so a proposal is made on less than the
 * approval form's own suggestion is:
 *   - the template must be this seller's by name (an alias or the same
 *     normalized name): a template found by a shared word or a near
 *     spelling is another seller's account;
 *   - a company that is not registered for moms deducts none: the form
 *     decides what the receipt's moms is;
 *   - an account whose moms is only partly deductible (representation, a
 *     hired or leased personbil) is left to the form, where the deductible
 *     part is stated;
 *   - a seller a booking review rule names is left to the form: the
 *     database's own check of the rules cannot see the seller of a claim
 *     registered from a report;
 *   - a report the reader made themselves gets none: they do not decide it.
 *
 * The account the person is owed on is the one the claim would be booked on
 * (readClaimantLiabilityAccount), sent back with the press, so what the row
 * showed is what is booked.
 *
 * A proposal only: the row shows it and one press sends it back as the
 * decision, which is validated and registered as every approval is, and
 * marked as made without the form (review_shown false), so a booking review
 * rule on the account, the amount or the moms still stops it. Best effort:
 * a read that fails leaves every report without a proposal, and the form
 * opens as before.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { grantCounterpartyKey } from '@/lib/booking-review/match'
import { loadActiveBookingReviewRules } from '@/lib/booking-review/rules'
import { findCounterpartyTemplatesBatch, type CounterpartyTemplateMatch } from '@/lib/bookkeeping/counterparty-templates'
import { isNotVatRegistered } from '@/lib/bookkeeping/vat-registration'
import { readClaimantLiabilityAccount } from '@/lib/expenses/claimant-liability-account'
import type { CompanyEmployeeExpenseReport } from '@/lib/expenses/employee-expense-reports'
import {
  proposeEmployeeReportApproval,
  proposedFiguresOf,
  type EmployeeReportApprovalProposal,
} from '@/lib/expenses/employee-report-proposal'
import { expenseClaimantKey } from '@/lib/expenses/expense-payout-candidates'
import { learnedExpenseAccount, merchantKey, type ExpenseAccountHistoryRow } from '@/lib/expenses/learned-account'
import { resolveExpenseLiabilityAccount } from '@/lib/expenses/payer'
import { templateCostAccount } from '@/lib/inkorg/owner-paid'
import type { Logger } from '@/lib/logger'
import { REPRESENTATION_ACCOUNTS } from '@/lib/spend/vat-codes'
import { isPersonbilLeaseOrHireAccount } from '@/lib/supplier-invoices/limited-deduction'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { Transaction } from '@/types'

/** How far back the company's utlägg are read for a seller's account: the newest ones. */
const CLAIMS_READ = 1000

/** A template that is this seller's by name, not one found by a shared word or a near spelling. */
function sellersOwn(match: CounterpartyTemplateMatch | undefined): CounterpartyTemplateMatch | null {
  return match && (match.matchMethod === 'exact_alias' || match.matchMethod === 'exact_normalized') ? match : null
}

/** An account whose moms is only partly deductible: the form states the part. */
function limitedDeduction(account: string): boolean {
  return REPRESENTATION_ACCOUNTS.has(account) || isPersonbilLeaseOrHireAccount(account)
}

export interface ProposedEmployeeExpenseApproval extends EmployeeReportApprovalProposal {
  /** The account's name in the company's chart, for the row. */
  expense_account_name: string | null
  /** The account the person is owed on. */
  liability_account: string
  /** It is not the usual one of their kind: the row then names it. */
  liability_is_own: boolean
}

export type EmployeeExpenseReportWithProposal = CompanyEmployeeExpenseReport & {
  /** The booking one press registers, or null: the form decides. */
  proposal: ProposedEmployeeExpenseApproval | null
}

const claimantOf = (report: CompanyEmployeeExpenseReport) => ({ employee_id: report.employee_id, claimant_name: report.employee_name })
const personOf = (report: CompanyEmployeeExpenseReport) => expenseClaimantKey(claimantOf(report))

/** The account each person with a proposal is owed on, read once per person. */
async function liabilityByPerson(
  supabase: SupabaseClient,
  companyId: string,
  reports: CompanyEmployeeExpenseReport[],
): Promise<Map<string, Pick<ProposedEmployeeExpenseApproval, 'liability_account' | 'liability_is_own'>>> {
  const people = new Map(reports.map((report) => [personOf(report), report]))
  if (people.size === 0) return new Map()
  const company = await supabase.from('companies').select('entity_type').eq('id', companyId).maybeSingle()
  if (company.error) throw company.error
  const entityType = (company.data as { entity_type?: string | null } | null)?.entity_type
  if (!entityType) throw new Error('the legal form of the company was not read')
  return new Map(
    await Promise.all(
      [...people].map(async ([person, report]) => {
        const usual = resolveExpenseLiabilityAccount(entityType, report.employee_id ? 'employee' : 'owner')
        const account = await readClaimantLiabilityAccount(supabase, companyId, claimantOf(report), usual)
        return [person, { liability_account: account, liability_is_own: account !== usual }] as const
      }),
    ),
  )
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
    // Read one after the other, cheapest refusal first: a company that deducts no moms needs none of the rest.
    const settings = await supabase.from('company_settings').select('vat_registered').eq('company_id', companyId).maybeSingle()
    if (settings.error) throw settings.error
    // Not registered for moms: none of the receipt's moms is deducted, which the form decides.
    if (isNotVatRegistered((settings.data as { vat_registered?: boolean | null } | null)?.vat_registered ?? null)) return none()
    const chart = await fetchAllRows<{ account_number: string; account_name: string | null }>(({ from, to }) =>
      supabase
        .from('chart_of_accounts')
        .select('account_number, account_name')
        .eq('company_id', companyId)
        .eq('is_active', true)
        .order('account_number', { ascending: true })
        .range(from, to),
    )
    const claims = await supabase
      .from('expense_claims')
      .select('description, expense_account, created_at')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(CLAIMS_READ)
    if (claims.error) throw claims.error
    const reviewRules = await loadActiveBookingReviewRules(supabase, companyId)
    const names = new Map(chart.map((account) => [account.account_number, account.account_name]))
    // An empty chart rules nothing out in learnedExpenseAccount; here it means no account can be proposed.
    if (names.size === 0) return none()
    const chartNumbers = new Set(names.keys())
    const reviewedSellers = new Set(reviewRules.map((rule) => rule.counterparty_key).filter((key): key is string => !!key))

    // One read of the templates for every seller, however many receipts each has.
    const sellers = new Map<string, string>()
    for (const report of candidates) {
      const seller = sellerOf(report) as string
      if (!sellers.has(merchantKey(seller))) sellers.set(merchantKey(seller), seller)
    }
    const templates = await findCounterpartyTemplatesBatch(
      supabase,
      companyId,
      [...sellers].map(([key, seller]) => ({ id: key, merchant_name: null, description: seller }) as unknown as Transaction),
    )
    const accountBySeller = new Map<string, string | null>()
    for (const [key, seller] of sellers) {
      // A seller a booking review rule names is reviewed in the form.
      const sellerKey = grantCounterpartyKey(seller, null, null)
      if (sellerKey && reviewedSellers.has(sellerKey)) {
        accountBySeller.set(key, null)
        continue
      }
      const learned = learnedExpenseAccount({
        templateAccount: templateCostAccount(sellersOwn(templates.get(key))),
        merchant: seller,
        claims: (claims.data ?? []) as ExpenseAccountHistoryRow[],
        chart: chartNumbers,
      })
      accountBySeller.set(key, learned && !limitedDeduction(learned.account) ? learned.account : null)
    }

    const proposed = reports.map((report) => {
      const seller = sellerOf(report)
      return report.own || !seller ? null : proposeEmployeeReportApproval(report, accountBySeller.get(merchantKey(seller)) ?? null)
    })
    const owed = await liabilityByPerson(supabase, companyId, reports.filter((_, i) => proposed[i]))
    return reports.map((report, i) => {
      const proposal = proposed[i]
      const liability = owed.get(personOf(report))
      return {
        ...report,
        proposal: proposal && liability ? { ...proposal, expense_account_name: names.get(proposal.expense_account) ?? null, ...liability } : null,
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
