import type { ActorRef } from '@/lib/attribution/use-attribution'
import type { AttributionOptions } from '@/lib/attribution/format-actor'
import { isInboxMailProposal, isInboxProposal } from '@/lib/pending-operations/inbox-proposal-actor'
import type { PendingOperation } from '@/types'

/**
 * Human origin line for a staged operation. Many reviewers never used the AI
 * chat themselves (a colleague or consultant did), so the raw actor_label is
 * not enough context: name the agent and the person it worked for ("Claude
 * åt Jonas Ek", lib/attribution), never the credential it came through.
 * A connector arrives as actor_type='mcp_oauth' (api_key on rows staged before
 * 2026-11-01) with its client's label; op.user_id is the person (a service
 * account's sponsor, whoever chatted).
 */
export function originLabel(
  op: PendingOperation,
  t: (key: string, values?: Record<string, string>) => string,
  attribute: (actor: ActorRef, options?: AttributionOptions) => string,
): string | null {
  switch (op.actor_type) {
    case 'agent_chat':
    case 'mcp_oauth':
    case 'api_key':
    case 'service_account':
      return t('origin_agent', {
        who: attribute({ actorType: op.actor_type, actorLabel: op.actor_label, userId: op.user_id }, { inline: true }),
      })
    case 'cron':
      return t('origin_cron')
    // A suggestion a detector staged on its own (lib/suggestions), or the
    // inbox's ready proposal from its reading of the document or from a mailed
    // SIE file.
    case 'system':
      if (isInboxMailProposal(op)) return t('origin_inbox_mail')
      return isInboxProposal(op) ? t('origin_inbox_reading') : t('origin_system')
    default:
      return null
  }
}

