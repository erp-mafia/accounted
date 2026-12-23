import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { ensureSkattekontoAccountDerived } from '@/lib/skatteverket/skattekonto-account'
import { refreshSkattekontoProposals } from '../../skatteverket/lib/skattekonto-proposals'

const log = createLogger('arcim-skattekonto-after-import')

export interface SkattekontoAfterImport {
  /** Rows linked without a person: exact, one to one. */
  linked: number
  /** Rows left open with a proposal. */
  proposed: number
}

/**
 * After a Bokio import, the skattekonto rows that arrived before the books get
 * the sync's own matching step (refreshSkattekontoProposals): an exact
 * one-to-one match is linked, never one a person took off, and every other
 * match is proposed. Work an agent started only proposes. Called after the
 * SIE import and after the register job, so either arrival order works; the
 * sync covers rows that arrive after the books. Best effort, never throws.
 */
export async function refreshSkattekontoAfterImport(
  supabase: SupabaseClient,
  companyId: string,
): Promise<SkattekontoAfterImport> {
  const account = await ensureSkattekontoAccountDerived(supabase, companyId, (err) =>
    log.warn('skattekonto account not derived', {
      companyId,
      message: err instanceof Error ? err.message : String(err),
    }),
  )
  const { linked, proposed } = await refreshSkattekontoProposals(supabase, companyId, account)
  return { linked: linked.length, proposed }
}
