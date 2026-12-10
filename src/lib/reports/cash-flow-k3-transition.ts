/**
 * The transition to K3 in the kassaflödesanalys: the ledger's question to
 * the year-end block, "has the company made its transition to K3, and which
 * verifikat did it book?".
 *
 * The kassaflödesanalys asks it because the first K3 year after K2 opens
 * with the transition's verifikat: they book the differences between the
 * principles against equity in the opening balance sheet (K3 punkt 35.11),
 * so they are no movement of the year (kassaflodesanalys.ts,
 * loadCashFlowYear). The answers are the year-end block's own: the
 * transition as a year reads it (loadK3TransitionForYear) and its one
 * recogniser of the transition's verifikat (isK3TransitionVoucher), the same
 * the equity specification reads. This file is the ledger's side of the
 * contract and imports nothing at runtime; the implementation is wired in
 * lib/composition/cash-flow-k3-transition.ts, which the ledger imports
 * statically (no lib/init, no event bus).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModuleId } from '@/lib/modules/manifest'

/** The transition as the kassaflödesanalys reads it. */
export interface CashFlowK3TransitionRef {
  /** The verifikat the transition records (null: none booked). */
  journal_entry_id: string | null
  /** The first day of the year it is made on (35.7 andra stycket); null when that year cannot be read. */
  transition_date: string | null
}

/** A verifikat as the recogniser reads it. */
export interface CashFlowK3TransitionEntry {
  id: string
  entry_date: string
  source_type: string | null
  description: string | null
}

export interface CashFlowK3Transition {
  /** The module that owns the code behind the answers (lib/modules/manifest.ts). */
  readonly module: ModuleId
  /**
   * The company's transition to K3 as `year` reads it; null when none is
   * started. Throws on a failed read.
   */
  forYear(
    supabase: SupabaseClient,
    companyId: string,
    year: { id: string; period_start: string },
  ): Promise<CashFlowK3TransitionRef | null>
  /** Whether `entry` is a verifikat the transition booked. */
  booked(entry: CashFlowK3TransitionEntry, transition: CashFlowK3TransitionRef): boolean
}
