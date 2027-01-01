/**
 * WHO a decision record names: the person's own act, or the credential that
 * acted for them ("<agent> åt <person>", lib/attribution/format-actor.ts).
 *
 * A record written beside a booking (a duplicate warning answered with force,
 * a warning acknowledged, a period unlocked) is written by code that only
 * knows the user id, which for an agent is the person it acts for. The scope
 * of the request says which it was (./actor-context.ts), the same scope the
 * verifikat's own committed_actor_* comes from, so the two always agree.
 * Outside a scope the act is the person's, as at the commit doors.
 *
 * A person is named by id alone: their label on the approval door is an e-mail.
 */
import { getActor, type CommitActor, type ProposalStager } from '@/lib/bookkeeping/actor-context'
import { stringContainsPii } from '@/lib/processing-history/pii'
import type { ProcessingHistoryActor, ProcessingHistoryActorType } from '@/types'

/** The actor columns of an audit_log row, for the person `userId`. */
export function actingAuditActor(userId: string): {
  user_id: string
  actor_type: CommitActor['type']
  actor_label?: string
} {
  const actor = getActor()
  if (!actor || actor.type === 'user') return { user_id: userId, actor_type: 'user' }
  return { user_id: userId, actor_type: actor.type, ...(actor.label ? { actor_label: actor.label } : {}) }
}

/**
 * Who asked for a duplicate warning to be skipped, for the record of the skip:
 * the agent or key that staged the proposal, when the word to skip came with
 * it. Empty when whoever acts chose it themselves. A label the history
 * refuses is left out, as in actingHistoryActor.
 */
export function skipRequestRecord(): { requested_by?: ProposalStager } {
  const asked = getActor()?.skipRequestedBy
  if (!asked) return {}
  const label = asked.actor_label && !stringContainsPii(asked.actor_label) ? asked.actor_label : null
  return { requested_by: { ...asked, actor_label: label } }
}

/** The history's word for each kind of actor: a key signed in with OAuth is a key there too. */
const HISTORY_TYPE: Record<CommitActor['type'], ProcessingHistoryActorType> = {
  user: 'user',
  api_key: 'api_key',
  mcp_oauth: 'api_key',
  service_account: 'service_account',
  agent_chat: 'llm',
  cron: 'cron',
  system: 'system',
}

/**
 * The actor of a processing_history event. `id` stays the person the act was
 * made for. A label the history refuses (a key named after a personnummer) is
 * left out rather than losing the record.
 */
export function actingHistoryActor(userId: string): ProcessingHistoryActor {
  const actor = getActor()
  if (!actor || actor.type === 'user') return { type: 'user', id: userId }
  const label = actor.label && !stringContainsPii(actor.label) ? actor.label : null
  return { type: HISTORY_TYPE[actor.type], id: userId, ...(label ? { label } : {}) }
}
