/**
 * Who stages the inbox's ready proposals: the system, as for every proposal
 * Accounted makes on its own, labelled so the approval view says where it came
 * from and not an agent or a person. Two kinds: the inbox's reading of a
 * document (lib/operations/inbox-supplier-invoice-proposal.ts), and a mailed
 * SIE file (lib/import/sie-mail-proposal.ts).
 *
 * Pure: the approval page imports it.
 */

/** pending_operations.actor_label of a proposal the inbox staged from its reading. */
export const INBOX_PROPOSAL_ACTOR_LABEL = 'Inkorgens läsning'

/** Whether a staged operation is one the inbox proposed from its reading. */
export function isInboxProposal(op: { actor_type?: string | null; actor_label?: string | null }): boolean {
  return op.actor_type === 'system' && op.actor_label === INBOX_PROPOSAL_ACTOR_LABEL
}

/**
 * params.on_existing_year of an import_sie staged from a mailed SIE file: top
 * up the year when it holds an import, else import the file as its first,
 * decided at approval. Only a mail stages it, so it also says that a person
 * approves the import in the app (risk-tiers.ts requiresWebApproval).
 */
export const APPEND_IF_IMPORTED = 'append_if_imported'

/** pending_operations.actor_label of a proposal staged from a file mailed to the inbox address. */
export const INBOX_MAIL_ACTOR_LABEL = 'Mejl till Inkorgen'

/** Whether a staged operation is one a mail to the inbox address became. */
export function isInboxMailProposal(op: { actor_type?: string | null; actor_label?: string | null }): boolean {
  return op.actor_type === 'system' && op.actor_label === INBOX_MAIL_ACTOR_LABEL
}
