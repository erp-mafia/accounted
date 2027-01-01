/**
 * The account role vocabulary: what a posting or a report means by an
 * account, independent of any country's chart.
 *
 * A call site asks for a role ("the receivables account") instead of
 * spelling a chart number, and the company's jurisdiction pack answers with
 * its account (lib/bookkeeping/account-roles/index.ts). Sweden is pack one,
 * with the BAS defaults in ./se-bas.ts; another country supplies its own
 * accounts for the same roles.
 *
 * Ids are neutral English snake_case and stable: a role may be added, never
 * renamed or given another meaning, because packs, tests and (later) the
 * posting port and its booking proposals key on them. A role belongs here
 * only when a call site needs it; per-rate VAT roles name the rate, so a pack
 * supplies the rates its country has and leaves the others out. A role for a
 * Swedish scheme (rot_rut_receivable) is SE-only the same way: the SE pack
 * answers it and any other pack omits it.
 */
export const ACCOUNT_ROLES = [
  /** The bank account a payment settles on when nothing names a specific one. */
  'bank',
  /** Trade receivables from customers: the customer ledger's control account. */
  'accounts_receivable',
  /** Trade payables to suppliers: the supplier ledger's control account. */
  'accounts_payable',
  /** Output VAT on domestic sales at 25 %. */
  'output_vat_25',
  /** Output VAT on domestic sales at 12 %. */
  'output_vat_12',
  /** Output VAT on domestic sales at 6 %. */
  'output_vat_6',
  /** Deductible input VAT charged by suppliers. */
  'input_vat',
  /** The clearing account a VAT period's net is moved to; credit is VAT to pay. */
  'vat_settlement',
  /** Net VAT the tax authority owes the company back (a refund period). */
  'vat_receivable',
  /** Rounding differences: minor-unit and whole-unit rounding on payments and filings. */
  'rounding',
  /** Advances received from customers: a liability to refund or offset against a later invoice. */
  'customer_advances',
  /**
   * Fees a bank or payment provider charges for moving money: bank charges,
   * card acquiring, a payment provider's fee withheld from its payout.
   */
  'payment_fees',
  /** Exchange-rate gains on operating receivables and payables (not on financial items). */
  'operating_fx_gain',
  /** Exchange-rate losses on operating receivables and payables (not on financial items). */
  'operating_fx_loss',
  /** Exchange-rate gains on short-term financial items: a bank account kept in a foreign currency. */
  'financial_fx_gain',
  /** Exchange-rate losses on short-term financial items: a bank account kept in a foreign currency. */
  'financial_fx_loss',
  /** Input VAT the buyer self-assesses on a reverse-charge acquisition from abroad (EU or third country). */
  'input_vat_reverse_charge_foreign',
  /** Input VAT the buyer self-assesses on a domestic reverse-charge purchase. */
  'input_vat_reverse_charge_domestic',
  /**
   * SE-only: the tax authority's share of a ROT/RUT invoice (fakturamodellen),
   * a receivable until the payout clears it. Named after the Swedish scheme
   * because only a country with that scheme has the account: a pack without
   * it leaves the role out, and resolveAccountRole refuses it there
   * (ACCOUNT_ROLE_NOT_IN_PACK) instead of borrowing the BAS number.
   */
  'rot_rut_receivable',
  /**
   * Sales to consumers in other EU countries taxed there through the EU's
   * one-stop shop (OSS): declared in the OSS return, never in the domestic
   * VAT return.
   */
  'oss_sales',
  /** Output VAT owed to other EU countries through the one-stop shop (OSS). */
  'oss_output_vat',
  /** Sales of goods shipped to a customer outside the EU: an export, no domestic VAT. */
  'export_goods_sales',
  /** Per diem for a business trip abroad paid within the tax-free allowance: a payroll cost outside gross pay. */
  'foreign_per_diem_tax_free',
  /** The part of a foreign per diem above the tax-free allowance: taxed as pay. */
  'foreign_per_diem_taxable',
  /**
   * Interest a customer owes for paying an invoice late (dröjsmålsränta),
   * charged on a räntefaktura: financial income on a short-term receivable,
   * no supply and no VAT.
   */
  'late_payment_interest_income',
  /**
   * Output VAT the buyer self-assesses on a reverse-charge purchase at 25 %:
   * the credit of the self-assessed pair whose debit is the reverse-charge
   * input VAT of the same purchase.
   */
  'output_vat_reverse_charge_25',
  /**
   * A card acquirer's or payment provider's balance: what it owes the company
   * for a sale until its payout reaches the bank.
   */
  'payment_provider_balance',
  /** Exercise and wellness the employer pays for its staff (in Sweden friskvård). */
  'staff_wellness',
  /**
   * Tax and contributions whose payment the tax authority has deferred (a
   * granted deferral, in Sweden anstånd): a liability split out of the tax
   * account's balance until the deferral ends and the amount is charged back.
   */
  'tax_payment_deferral',
  /** What the company owes an employee, e.g. for a purchase they paid with their own money. */
  'employee_liability',
  /** Net pay owed to employees and not paid out yet. */
  'salary_liability',
] as const

export type AccountRole = (typeof ACCOUNT_ROLES)[number]

/** One pack's answer per role. A role the pack has no account for is absent. */
export type AccountRoleAccounts = Readonly<Partial<Record<AccountRole, string>>>

const ROLE_SET: ReadonlySet<string> = new Set(ACCOUNT_ROLES)

export function isAccountRole(value: unknown): value is AccountRole {
  return typeof value === 'string' && ROLE_SET.has(value)
}
