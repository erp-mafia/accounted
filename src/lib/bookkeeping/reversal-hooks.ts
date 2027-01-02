/**
 * Reversal hooks: the business-state mirrors a storno must run.
 *
 * reverseEntry() restores the general ledger; some source types also leave
 * state outside it that must follow the storno (an invoice reads paid, a
 * ROT/RUT begäran reads reclaimed). Those mirrors are reversal hooks. This
 * file is the ledger's side of the contract and imports no block: the hook
 * list itself is wired in lib/composition/reversal-hooks.ts, which engine.ts
 * imports statically, so every runtime that can call reverseEntry has the
 * hooks (no lib/init, no event bus, no parameter a caller could leave empty).
 *
 * A hook's beforeReversal runs before anything is written and may throw to
 * refuse the storno; its afterReversal runs after the storno is posted, the
 * original is marked reversed and the engine's own releases are done, and
 * before the journal_entry.committed / journal_entry.reversed emits. Nothing
 * catches a hook's throw: it propagates, the storno stands and the emits are
 * skipped.
 *
 * Hooks always run, whatever package switches a company has: they keep a
 * sub-ledger in step with the ledger, which is data integrity, not a
 * feature. correctEntry (storno plus rättelse) runs none of them.
 *
 * A correction is booked as source_type 'correction' with no source_id,
 * while the records its original booked now name it
 * (lib/core/bookkeeping/correction-payment-relink.ts). The storno of a
 * correction runs, for the source type of the verifikat it corrects
 * (correctedOriginalOf, lib/core/bookkeeping/correction-chain.ts), the hooks
 * marked followsCorrection, and no other (selectCorrectionReversalHooks).
 * Where the correction was moved out of a locked stretch, the records still
 * name the verifikat it corrects: a hook finds them by recordsEntryId.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModuleId } from '@/lib/modules/manifest'
import type { JournalEntry, JournalEntrySourceType } from '@/types'
import { ReversalHookMissingError } from '@/lib/bookkeeping/errors'

export { ReversalHookMissingError }

export interface ReversalHookContext {
  readonly supabase: SupabaseClient
  readonly companyId: string
  /** reverseEntry's userId: who the storno is posted for. */
  readonly userId: string
  /** The posted original being reversed, with its lines, exactly as reverseEntry read it. */
  readonly entry: JournalEntry
  /**
   * Set only on the collections rebook's storno (reverseEntry option
   * collectionsRebook, lib/collections/rebook.ts): the payment mirror leaves
   * the payment rows the collections provider collected, which the rebook
   * removes itself inside the window block_delete_collected_payment opens
   * for it. Absent on every other storno.
   */
  readonly leaveCollectedPaymentRows?: true
  /**
   * Set only on the stornos of Korrigera lönekörning (reverseEntry option
   * salaryRunCorrection, lib/salary/correct-run.ts): the run's verifikat are
   * reversed together and the run is marked corrected after them, so the
   * salary run hook lets them through. Absent on every other storno.
   */
  readonly salaryRunCorrection?: true
  /**
   * Set only on the storno of an expense claim's removal (reverseEntry option
   * expenseClaimRemoval, deleteExpenseClaim in lib/expenses/expense-claims-service.ts):
   * the claim is removed right after its verifikat is reversed, so the
   * expense claim hook lets it through. Absent on every other storno.
   */
  readonly expenseClaimRemoval?: true
  /**
   * Set only on the storno of a correction: the verifikat it corrects, at the
   * root of its correction_of_id chain, with the source columns it was booked
   * with. `entry` is still the correction being reversed. Absent on every
   * other storno.
   */
  readonly correctedOriginal?: {
    readonly id: string
    readonly source_type: JournalEntrySourceType
    readonly source_id: string | null
  }
  /**
   * The verifikat the records of `entry` name: `entry` itself, except on the
   * storno of a correction whose records stayed on a verifikat behind a lock
   * (correctedChainOf, lib/core/bookkeeping/correction-chain.ts).
   */
  readonly recordsEntryId: string
}

/** What an afterReversal gets: the context plus the storno reverseEntry posted. */
export interface ReversalHookAfterContext extends ReversalHookContext {
  readonly storno: { readonly id: string; readonly entry_date: string }
}

export interface ReversalHook {
  /** Stable, kebab-case, unique in the list. */
  readonly id: string
  /** The module that owns the code the hook runs (lib/modules/manifest.ts). */
  readonly module: ModuleId
  /** The source types whose storno runs this hook. */
  readonly sourceTypes: readonly JournalEntrySourceType[]
  /**
   * The hook also runs on the storno of a correction of a verifikat of one of
   * sourceTypes (ReversalHookContext.correctedOriginal). Set where the
   * record the hook reads is one the rättelse moves to the correction, so the
   * hook finds it by the correction's id, or where the hook reads its record
   * by the corrected verifikat itself (the salary run and the payout of
   * utlägg, which stay on it). Any other hook whose record stays on the original is left off for
   * corrections.
   */
  readonly followsCorrection?: true
  /** Before anything is written. A throw refuses the storno; no voucher number is spent. */
  beforeReversal?(ctx: ReversalHookContext): Promise<void>
  /** After the storno is posted and the original marked reversed, before the emits. */
  afterReversal?(ctx: ReversalHookAfterContext): Promise<void>
}

/**
 * The source types whose storno must run a business-state mirror: exactly
 * the source types a hook covers today. A storno of one of these with no
 * registered hook is refused (selectReversalHooks).
 */
export const REVERSAL_MIRROR_REQUIRED: readonly JournalEntrySourceType[] = Object.freeze([
  'invoice_paid',
  'invoice_cash_payment',
  'supplier_invoice_paid',
  'supplier_invoice_cash_payment',
  'rot_rut_reclaim',
  'rot_rut_reclassification',
  'collection_settlement',
  'customer_loss',
  'counterparty_setoff',
  // A K3 component replacement (lib/bokslut/assets/component-reversal.ts);
  // every other system voucher passes the hook untouched.
  'system',
  // A supplier invoice's registration, a customer invoice's verifikat, a
  // salary run's and an expense claim's: each hook acts only on a verifikat
  // its invoice, run or claim points at, and passes every other one untouched.
  'supplier_invoice_registered',
  'invoice_created',
  'salary_payment',
  'expense_claim',
  // A payout of utlägg: its claims are unpaid again.
  'expense_payout',
  // A verifikat that was in the books before the invoice was linked to it: a
  // customer or supplier invoice in the register can name one as its own.
  'import',
  'manual',
] satisfies JournalEntrySourceType[])

/**
 * The hooks in `all` that cover `sourceType`, in list order. Throws
 * ReversalHookMissingError when the source type is in
 * REVERSAL_MIRROR_REQUIRED and no hook covers it: reverseEntry calls this
 * before anything is written, so the refusal leaves nothing behind.
 */
export function selectReversalHooks(
  all: readonly ReversalHook[],
  sourceType: string | null | undefined,
): ReversalHook[] {
  if (!sourceType) return []
  const selected = all.filter((hook) => (hook.sourceTypes as readonly string[]).includes(sourceType))
  if (selected.length === 0 && (REVERSAL_MIRROR_REQUIRED as readonly string[]).includes(sourceType)) {
    throw new ReversalHookMissingError(sourceType)
  }
  return selected
}

/**
 * The hooks in `all` that the storno of a correction runs: those that cover
 * `correctedSourceType`, the source type of the verifikat it corrects, and
 * follow a correction (followsCorrection), in list order. Never throws: a
 * source type whose hooks all stay on the original runs none, as every
 * correction did before.
 */
export function selectCorrectionReversalHooks(
  all: readonly ReversalHook[],
  correctedSourceType: string | null | undefined,
): ReversalHook[] {
  if (!correctedSourceType) return []
  return all.filter(
    (hook) => hook.followsCorrection === true && (hook.sourceTypes as readonly string[]).includes(correctedSourceType),
  )
}
