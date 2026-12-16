/**
 * The attest gate: which supplier invoices a payment must leave out because
 * the company's attest policy requires attest for them and it has not been
 * given (attest_required, batch-eligibility.ts), and whether the company
 * attests supplier invoices at all (the unattested warning). The payment file
 * (batch-service.ts) and the bank payment preparation (orders/prepare.ts)
 * both ask it before they pay; a manual payment (orders/prepare-manual.ts),
 * which has no invoice to attest, is refused where the company attests.
 *
 * The policy is supplier invoices' own rule
 * (lib/supplier-invoices/attest-policy-read.ts) and payments sits below that
 * block, so this file is payments' side of the contract and imports nothing
 * at runtime: the gate itself is wired in
 * lib/composition/payment-attest-gate.ts, which these paths import statically.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModuleId } from '@/lib/modules/manifest'

export interface PaymentAttestGate {
  /** Stable, kebab-case. */
  readonly id: string
  /** The module that owns the rule the gate reads (lib/modules/manifest.ts). */
  readonly module: ModuleId
  /**
   * The invoices among `invoiceIds` that payment must leave out; empty when
   * the policy asks for nothing. Throws when it cannot tell: payment must not
   * read "no attest needed" from a failed read.
   */
  blockedInvoiceIds(supabase: SupabaseClient, companyId: string, invoiceIds: readonly string[]): Promise<Set<string>>
  /**
   * True when the company has an attest step for supplier invoices at all:
   * faktureringsmetoden with the attest policy on. Elsewhere nothing waits
   * for attest, so payment does not warn that an invoice is not attested
   * (unattested, batch-eligibility.ts). A failed read answers true: the
   * warning never blocks, and a manual payment, refused on true, fails closed.
   */
  attestsSupplierInvoices(supabase: SupabaseClient, companyId: string): Promise<boolean>
  /**
   * True when the company attests its utlägg too: the policy's switch for
   * expense claims, where it attests supplier invoices. Throws on a failed
   * read.
   */
  attestsExpenseClaims(supabase: SupabaseClient, companyId: string): Promise<boolean>
  /**
   * The registered expense claims among `claimIds` that a payout (a bank
   * payment, a payslip line) must leave out: the policy requires attest for
   * them and it has not been given. Empty where the company does not attest
   * utlägg. Throws when it cannot tell.
   */
  blockedExpenseClaimIds(supabase: SupabaseClient, companyId: string, claimIds: readonly string[]): Promise<Set<string>>
  /**
   * True where the policy and its switch for utlägg are on, whatever the
   * accounting method: a claim then goes on a payslip line only through the
   * server's own write (the service role), which the database holds to.
   * Throws on a failed read.
   */
  expenseClaimLinksByServer(supabase: SupabaseClient, companyId: string): Promise<boolean>
}
