/**
 * The register read a client's own answer brings: when a firmatecknare has
 * identified on the connect link and answered the byrå's question, the byrå's
 * kundkännedom lacks only what Bolagsverket's registers say and the byrå's own
 * assessment. The registers are read then, so the drawer opens filled in.
 *
 * Read as the byrå person who sent the link, whose reach the token door has
 * checked, and counted like a read they press for: the same two asks per
 * client and day and the same allowance, which this identification has just
 * raised by one (../register-allowance.ts). Best effort, after the person's
 * page has its answer: without it the drawer offers the read.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { registerAskAllowed, runRegisterCheck } from '../register-check'
import type { ClientLinkRow } from './links'
import type { ClientLinkIdentity } from './sitting'

/** Whether an answer on the link brings a read: the byrå asked for its kundkännedom, and the person signs for the company. */
export function answerBringsRegisterRead(link: Pick<ClientLinkRow, 'steps'>, identity: Pick<ClientLinkIdentity, 'signatory'>): boolean {
  return link.steps.includes('kyc') && identity.signatory
}

/** Reads the registers about the link's company. Never throws. */
export async function readRegistersForLink(
  service: SupabaseClient,
  link: Pick<ClientLinkRow, 'team_id' | 'company_id' | 'created_by'>,
  log: Logger,
): Promise<void> {
  const scope = { teamId: link.team_id, companyId: link.company_id }
  try {
    if (!(await registerAskAllowed(scope))) return
    const result = await runRegisterCheck(service, service, scope, link.created_by)
    log.info('registers read after the client answered', { status: result.status })
  } catch (error) {
    log.warn('registers not read after the client answered', { message: error instanceof Error ? error.message : String(error) })
  }
}
