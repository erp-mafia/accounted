/**
 * Who stages the inbox's ready proposals (lib/operations/inbox-supplier-invoice-proposal.ts):
 * the system, as for every proposal Accounted makes on its own, labelled so
 * the approval view says the proposal came from the inbox's reading of the
 * document and not from an agent or a person.
 *
 * Pure: the approval page imports it.
 */

/** pending_operations.actor_label of a proposal the inbox staged from its reading. */
export const INBOX_PROPOSAL_ACTOR_LABEL = 'Inkorgens läsning'

/** Whether a staged operation is one the inbox proposed from its reading. */
export function isInboxProposal(op: { actor_type?: string | null; actor_label?: string | null }): boolean {
  return op.actor_type === 'system' && op.actor_label === INBOX_PROPOSAL_ACTOR_LABEL
}
