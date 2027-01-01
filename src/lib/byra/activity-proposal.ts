/**
 * One waiting line of the byrå's Aktivitet, opened: the proposal as it was
 * staged, with the underlag it rests on and the client's account names, so
 * the byrå reads what it would book without entering the client. Read only:
 * it is approved in the client's Att godkänna.
 *
 * Read on the person's session, so RLS decides, and only for a live client
 * of the person's byrå team. The underlag is found as Att godkänna finds it
 * (underlagOf): the proposal's own file, the supplier invoice's, or the one
 * on the bank row it books.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { stagedPostingLines, underlagOf } from '@/components/pending-operations/review-model'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import { ACCOUNT_FIELDS } from '@/lib/salary/employee-terms'
import { loadTransactionUnderlag } from '@/lib/transactions/transaction-underlag'
import type { PendingOperation } from '@/types'
import { accountNamesOf, isLiveClient, signedDocuments, type ActivityDocument } from './activity-documents'

export interface ActivityProposalDetail {
  op: PendingOperation
  documents: ActivityDocument[]
  /** The proposal acts on something an underlag belongs to: the drawer says so when there is none. */
  expectsUnderlag: boolean
  /** The client's own account names, by number. */
  accountNames: Record<string, string>
}

const PROPOSAL_SELECT =
  'id, user_id, company_id, operation_type, status, title, title_i18n, params, preview_data, result_data, actor_type, actor_id, actor_label, risk_level, agent_metadata, rejection_category, rejection_reason, agent_reason, operation_number, created_at, resolved_at, updated_at'

/**
 * A proposal's params as the drawer may read them: only the ids the preview
 * and its underlag are found by. The rest (a whole SIE file, payee accounts)
 * is the approval's own and is not sent.
 */
const SHOWN_PARAMS = ['document_id', 'transaction_id', 'tx_ids', 'supplier_invoice_id', 'journal_entry_id', 'notes'] as const

function shownParams(params: Record<string, unknown> | null): Record<string, unknown> {
  return Object.fromEntries(SHOWN_PARAMS.flatMap((key) => (params && key in params ? [[key, params[key]]] : [])))
}

/**
 * Its preview, without the account a changed employee's salary is paid to:
 * that one is the approval's own too. bank_details_changed says it changes.
 */
function shownPreview({ operation_type, preview_data }: PendingOperation): Record<string, unknown> {
  if (operation_type !== 'update_employee' || !Array.isArray(preview_data.changes)) return preview_data
  const account: readonly string[] = ACCOUNT_FIELDS
  return { ...preview_data, changes: (preview_data.changes as Array<{ field: string }>).filter(({ field }) => !account.includes(field)) }
}

/** The ids of the files the proposal rests on. */
async function underlagIds(supabase: SupabaseClient, companyId: string, underlag: ReturnType<typeof underlagOf>): Promise<string[]> {
  if (!underlag) return []
  const { document, transactionId } = underlag
  if (document?.kind === 'document') return [document.documentId]
  if (document?.kind === 'supplier_invoice') {
    const { data, error } = await supabase.from('supplier_invoices').select('document_id').eq('company_id', companyId).eq('id', document.supplierInvoiceId).maybeSingle()
    if (error) throw error
    const id = (data as { document_id: string | null } | null)?.document_id
    return id ? [id] : []
  }
  if (!transactionId) return []
  const ofRow = await loadTransactionUnderlag(supabase, companyId, transactionId)
  return ofRow?.document ? [ofRow.document.id] : []
}

/**
 * The proposal as the drawer shows it; null when the company is not a live
 * client of the team, the person cannot read the proposal, or it no longer
 * waits. Throws when a read fails.
 */
export async function loadActivityProposal(
  supabase: SupabaseClient,
  service: SupabaseClient,
  input: { teamId: string; companyId: string; operationId: string; userId: string },
): Promise<ActivityProposalDetail | null> {
  const { teamId, companyId, operationId, userId } = input
  if (!(await isLiveClient(supabase, teamId, companyId))) return null

  const { data, error } = await supabase
    .from('pending_operations')
    .select(PROPOSAL_SELECT)
    .eq('company_id', companyId)
    .eq('id', operationId)
    .eq('status', 'pending')
    .maybeSingle()
  if (error) throw error
  const op = data as unknown as PendingOperation | null
  if (!op) return null

  const underlag = underlagOf(op)
  const lines = voucherLineViews(stagedPostingLines(op.preview_data))
  const [documents, accountNames] = await Promise.all([
    underlagIds(supabase, companyId, underlag).then((ids) => signedDocuments(supabase, service, { companyId, userId, ids })),
    accountNamesOf(
      supabase,
      companyId,
      lines.map((line) => line.account_number),
    ),
  ])
  return { op: { ...op, params: shownParams(op.params), preview_data: shownPreview(op) }, documents, expectsUnderlag: underlag !== null, accountNames }
}
