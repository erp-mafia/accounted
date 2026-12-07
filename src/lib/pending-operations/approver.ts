/**
 * Who approved a staged operation, as the commit records it on the operation
 * itself: result_data.approver, written by commitPendingOperation in the
 * update that marks the operation committed. A committed row is immutable
 * after that (enforce_pending_operations_immutability), so the record stays
 * as written. An operation approved before the record existed has none, and
 * its resolved state names nobody, as before.
 *
 *   - actor_type: 'user' when a person approved in Accounted; otherwise the
 *     credential the approval came through (api_key, mcp_oauth,
 *     service_account), the same value stamped on every verifikat it posted
 *     (journal_entries.committed_actor_type) and on audit_log.
 *   - actor_label: that credential's label (a key's or service account's
 *     name, a connector's label). Never stored for a person.
 *   - user_id: the person. Who clicked, or the one the credential acts for
 *     (the key's owner, a service account's sponsor), as committed_by and
 *     audit_log.user_id name them.
 *   - door: where a key's approval came from (mcp_chat, mcp_view), as the
 *     decision receipt records it (lib/suggestion-log/approval-door.ts).
 *
 * Read back by approvalOf. An agent's approval is named as the agent acting
 * for that person ("Claude åt Jonas Ek", lib/attribution), the way a proposal
 * names who staged it, and never as the person's own: the server sees the
 * agent's call, not the chat that led to it. A click on Godkänn in the
 * approval view inside the AI client (door mcp_view) is the person's,
 * attested by that client. A commit under a company grant was decided by
 * the rule, not by the credential that carried it.
 *
 * Pure and client-safe.
 */
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import {
  agentDisplayName,
  formatActorAttribution,
  SV_ATTRIBUTION_WORDS,
  type AttributionOptions,
  type AttributionWords,
} from '@/lib/attribution/format-actor'
import { APPROVAL_DOORS, type ApprovalDoor } from '@/lib/suggestion-log/approval-door'

/** The result_data key the commit writes the approver under. */
export const APPROVER_KEY = 'approver'

/** Who may approve: a person, or a credential acting for one. A scheduled run and the system never approve (commit.ts refuses them). */
const APPROVER_ACTOR_TYPES = ['user', 'api_key', 'mcp_oauth', 'service_account', 'agent_chat'] as const
type ApproverActorType = (typeof APPROVER_ACTOR_TYPES)[number]

export interface ApproverRecord {
  actor_type: ApproverActorType
  actor_label: string | null
  user_id: string
  door?: ApprovalDoor
}

function isApproverActorType(value: unknown): value is ApproverActorType {
  return typeof value === 'string' && (APPROVER_ACTOR_TYPES as readonly string[]).includes(value)
}

/**
 * The record of an approval: the commit's actor (opts.actor) and the person
 * the commit ran for (its userId). Without an actor the approval is the
 * person's. A person's label (the app passes their e-mail) is not kept.
 */
export function approverRecord(
  actor: Pick<CommitActor, 'type' | 'label'> | undefined,
  userId: string,
  door?: ApprovalDoor | null,
): ApproverRecord {
  const actorType: ApproverActorType = actor && isApproverActorType(actor.type) ? actor.type : 'user'
  if (actorType === 'user') return { actor_type: 'user', actor_label: null, user_id: userId }
  const label = actor?.label?.trim() || null
  return { actor_type: actorType, actor_label: label, user_id: userId, ...(door ? { door } : {}) }
}

/** The approver an operation's result_data records, or null when it records none (or one this code cannot read). */
export function readApprover(resultData: unknown): ApproverRecord | null {
  if (!resultData || typeof resultData !== 'object') return null
  const raw = (resultData as Record<string, unknown>)[APPROVER_KEY]
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!isApproverActorType(r.actor_type) || typeof r.user_id !== 'string' || r.user_id.length === 0) return null
  const label = typeof r.actor_label === 'string' && r.actor_label.trim() ? r.actor_label.trim() : null
  const door = typeof r.door === 'string' && (APPROVAL_DOORS as readonly string[]).includes(r.door) ? (r.door as ApprovalDoor) : null
  return {
    actor_type: r.actor_type,
    actor_label: r.actor_type === 'user' ? null : label,
    user_id: r.user_id,
    ...(door && r.actor_type !== 'user' ? { door } : {}),
  }
}

/**
 * How an approval reads:
 *   - rule: a company grant let it through, no one approved it;
 *   - person: a person approved it in Accounted;
 *   - person_in_client: a person clicked Godkänn in the approval view inside
 *     the AI client (`client` names the connection it came through);
 *   - agent: the agent approved it, acting for the person (the key's owner,
 *     a service account's sponsor).
 */
export type Approval =
  | { kind: 'rule' }
  | { kind: 'person'; userId: string }
  | { kind: 'person_in_client'; userId: string; client: { actorType: string; actorLabel: string | null } }
  | { kind: 'agent'; actorType: string; actorLabel: string | null; userId: string }

/** How a committed operation's approval reads, from its result_data; null when it records neither a rule nor an approver. */
export function approvalOf(resultData: unknown): Approval | null {
  if (resultData && typeof resultData === 'object') {
    const grant = (resultData as Record<string, unknown>).grant
    if (grant && typeof grant === 'object') return { kind: 'rule' }
  }
  const approver = readApprover(resultData)
  if (!approver) return null
  if (approver.actor_type === 'user') return { kind: 'person', userId: approver.user_id }
  if (approver.door === 'mcp_view') {
    return { kind: 'person_in_client', userId: approver.user_id, client: { actorType: approver.actor_type, actorLabel: approver.actor_label } }
  }
  return { kind: 'agent', actorType: approver.actor_type, actorLabel: approver.actor_label, userId: approver.user_id }
}

/**
 * Who approved, in words: the person alone for their own click ("Jonas Ek"),
 * the agent and the person it acted for otherwise ("Claude åt Jonas Ek",
 * "AI-anslutning åt Jonas Ek"). Null for a rule, which no one approved.
 * `personName` is the approver's name, resolved by the caller.
 */
export function approverAttribution(
  approval: Approval,
  personName: string | null | undefined,
  words: AttributionWords = SV_ATTRIBUTION_WORDS,
  options: AttributionOptions = {},
): string | null {
  switch (approval.kind) {
    case 'rule':
      return null
    case 'person':
    case 'person_in_client':
      return formatActorAttribution({ actorType: 'user', personName }, words, options)
    case 'agent':
      return formatActorAttribution({ actorType: approval.actorType, actorLabel: approval.actorLabel, personName }, words, options)
  }
}

/**
 * The resolved state's approval line, as message parts: "Godkänd" when the
 * operation records no approver, "Godkänd automatiskt enligt regel", "Godkänd
 * av {who}" (the person, or the agent åt the person), "Godkänd av {who} med
 * ett klick i {client}". `who` and `client` are inline words.
 */
export type ApprovalLine =
  | { key: 'approved' }
  | { key: 'approved_by_rule' }
  | { key: 'approved_by'; who: string }
  | { key: 'approved_in_view'; who: string; client: string }

export function approvalLine(
  approval: Approval | null,
  personName: (userId: string) => string | null | undefined,
  words: AttributionWords = SV_ATTRIBUTION_WORDS,
): ApprovalLine {
  if (!approval) return { key: 'approved' }
  if (approval.kind === 'rule') return { key: 'approved_by_rule' }
  const who = approverAttribution(approval, personName(approval.userId), words, { inline: true }) ?? words.unknownPerson
  if (approval.kind === 'person_in_client') {
    return { key: 'approved_in_view', who, client: agentDisplayName(approval.client.actorType, approval.client.actorLabel, words, { inline: true }) }
  }
  return { key: 'approved_by', who }
}

/** The user id an approval names, for the caller to resolve to a name; null for a rule. */
export function approvalUserId(approval: Approval | null): string | null {
  return approval && approval.kind !== 'rule' ? approval.userId : null
}

/** result_data without the approver record, for outputs that name people in words and never by id. */
export function withoutApprover<T extends Record<string, unknown> | null | undefined>(resultData: T): T {
  if (!resultData || typeof resultData !== 'object' || !(APPROVER_KEY in resultData)) return resultData
  const { [APPROVER_KEY]: _approver, ...rest } = resultData as Record<string, unknown>
  return rest as T
}
