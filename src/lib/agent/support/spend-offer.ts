import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { listAvailableSpendProviders } from '@/lib/spend/service'
import { withTimeout } from '@/lib/utils'

const log = createLogger('agent.support')

/** Accounted Connect answers in well under a second; a question does not wait for one that does not. */
const CONNECT_WAIT_MS = 2_000

/**
 * What the support assistant is told when a company cannot connect a card or
 * spend platform. The page texts hold Kopplingar's Kortköp row for everyone,
 * but the page shows it only where Accounted Connect offers a provider
 * (ConnectionsSettingsContent), so without this the assistant sent people to
 * a row they could not see, and insisted when they said so.
 */
export function spendNotOfferedLines(): string {
  return [
    'Kortköp:',
    '- Att koppla företagskort eller en utgiftsplattform (till exempel Pleo) går inte för det här företaget i dag. Raden Kortköp visas inte under Kopplingar, och inget kan kopplas på sidan /settings/spend.',
    '- Hänvisa inte till Kortköp och föreslå det inte, fast sidtexterna nämner det. Frågar användaren efter kopplingen: säg att den inte går att använda i dag.',
  ].join('\n')
}

/**
 * The lines for one company, or null when there is nothing to say: Connect
 * offers it a provider, or whether it does cannot be read. The caller leaves
 * them out for a company that already has a connection.
 */
export async function loadSpendNotOfferedLines(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
): Promise<string | null> {
  try {
    const outcome = await withTimeout(listAvailableSpendProviders({ supabase, companyId, userId, log }), CONNECT_WAIT_MS)
    // An installation without a connector key offers nothing, which is an answer.
    if (!outcome.ok) return outcome.code === 'SPEND_CONNECT_UNCONFIGURED' ? spendNotOfferedLines() : null
    if (outcome.dryRun) return null
    return outcome.data.providers.length === 0 ? spendNotOfferedLines() : null
  } catch (err) {
    log.warn('spend offer unavailable', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}
