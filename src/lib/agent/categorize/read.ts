import type { SupabaseClient } from '@supabase/supabase-js'
import { gatherCandidates } from './candidates'
import { gatherUnderlag } from './underlag'
import { selectAccount, type AccountCandidate, type AccountSelection } from './select-account'
import { getAccountName } from '@/lib/bookkeeping/client-account-names'
import { accountProposal, categoryForAccount, withUnknownVat, type BookingProposal } from '@/lib/bookkeeping/proposal'
export { categoryForAccount }
import type { EntityType, Transaction } from '@/types'
import { firstSentence, readLeavesMomsUnknown, type AssistantRead } from './read-shape'
import { underlagKeyFor } from '@/lib/transactions/underlag-key'

/**
 * The assistant's read of one transaction, done before anyone opens it.
 *
 * `readTransaction` is the categorize cascade end to end (underlag, the
 * deterministic candidates, the model's pick) minus the write; `storeRead`
 * keeps the result in transaction_assistant_reads, one row per transaction,
 * so the list and the review open with it instead of fetching it while the
 * person waits. A read is fresh while the transaction's document_id is the
 * one it was made with; a receipt matched later makes it stale.
 */

export type { AssistantRead } from './read-shape'
export { readIsFresh, firstSentence } from './read-shape'

export interface ReadOptions {
  entityType: EntityType
  vatRegistered: boolean
  /** Extracted receipt/invoice text when the caller already has it. */
  underlag?: string
  /**
   * A document the caller attached for this read ahead of the row's own
   * document_id: the underlag uploaded in the review dialog is not linked
   * to the transaction until the booking exists, so without this the read
   * never sees it. Keys the read on that document.
   */
  documentId?: string | null
  samples?: number
}

export async function readTransaction(
  supabase: SupabaseClient,
  companyId: string,
  tx: Transaction,
  opts: ReadOptions,
): Promise<{ selection: AccountSelection; candidates: AccountCandidate[]; read: AssistantRead }> {
  const underlag =
    opts.underlag ?? (await gatherUnderlag(supabase, companyId, tx.id, opts.documentId ?? tx.document_id))
  const candidates = await gatherCandidates(supabase, companyId, tx)
  const selection = await selectAccount({
    companyId,
    transaction: {
      merchantName: tx.merchant_name,
      description: tx.description,
      amount: tx.amount,
      date: tx.date,
      currency: tx.currency,
    },
    underlag,
    candidates,
    entityType: opts.entityType,
    vatRegistered: opts.vatRegistered,
    samples: opts.samples,
  })
  const read: AssistantRead = {
    transaction_id: tx.id,
    underlag_key: opts.documentId ?? underlagKeyFor(tx),
    has_underlag: underlag.trim().length > 0,
    account: selection.account,
    category: selection.category,
    vat_treatment: selection.vatTreatment,
    reverse_charge: selection.reverseCharge,
    reverse_charge_kind: selection.reverseChargeKind,
    confidence: selection.confidence,
    model_confidence: selection.modelConfidence,
    agreement: selection.agreement,
    from_candidate: selection.fromCandidate,
    reasoning: selection.reasoning,
    candidates,
    model: selection.model,
    prompt_sha256: selection.promptSha256,
  }
  return { selection, candidates, read }
}

export async function storeRead(supabase: SupabaseClient, companyId: string, read: AssistantRead): Promise<void> {
  const row = {
    company_id: companyId,
    transaction_id: read.transaction_id,
    underlag_key: read.underlag_key,
    has_underlag: read.has_underlag,
    account: read.account,
    category: read.category,
    vat_treatment: read.vat_treatment,
    reverse_charge: read.reverse_charge,
    confidence: read.confidence,
    model_confidence: read.model_confidence,
    agreement: read.agreement,
    from_candidate: read.from_candidate,
    reasoning: read.reasoning,
    candidates: read.candidates,
    model: read.model,
    prompt_sha256: read.prompt_sha256 ?? null,
  }
  const store = (values: Record<string, unknown>) =>
    supabase.from('transaction_assistant_reads').upsert(values, { onConflict: 'transaction_id' })
  let { error } = await store({ ...row, reverse_charge_kind: read.reverse_charge_kind ?? null })
  // The code can reach production before the reverse_charge_kind column
  // does (the migration job queues behind other pipelines). PostgREST then
  // refuses the whole row (PGRST204): the read is kept without its box,
  // which books as an EU service, rather than lost.
  if (error?.code === 'PGRST204') ({ error } = await store(row))
  if (error) throw new Error(error.message)
}

/** The stored reads for these transactions, keyed by transaction id. */
export async function loadReads(
  supabase: SupabaseClient,
  companyId: string,
  transactionIds: string[],
): Promise<Map<string, AssistantRead>> {
  const out = new Map<string, AssistantRead>()
  if (transactionIds.length === 0) return out
  // Every column: naming reverse_charge_kind would fail the whole read, and
  // empty every row of its suggestion, while the code is live ahead of the
  // column (see storeRead).
  const { data } = await supabase
    .from('transaction_assistant_reads')
    .select('*')
    .eq('company_id', companyId)
    .in('transaction_id', transactionIds)
  for (const row of (data ?? []) as unknown as AssistantRead[]) {
    out.set(row.transaction_id, { ...row, confidence: Number(row.confidence), candidates: row.candidates ?? [] })
  }
  return out
}

/**
 * The read as a row proposal: the account with its name, booked as one
 * account with an explicit VAT, the first sentence of the reasoning as
 * the description. Null when the assistant found nothing that fits.
 */
export function assistantSuggestionFromRead(
  read: AssistantRead,
  tx: Pick<Transaction, 'id' | 'amount'>,
  entityType?: EntityType,
): BookingProposal | null {
  if (!read.account) return null
  const account = read.account
  const candidate = read.candidates.find((c) => c.account === account)
  const label = candidate?.label ?? getAccountName(account)
  const category = categoryForAccount(account, entityType, read.category)
  // A pick of a candidate whose moms is unknown: the review states the
  // underlag's moms. Passed on as null it was read as 'exempt' below.
  const vatUnknown = readLeavesMomsUnknown(read)
  const proposal = accountProposal({
    id: `assistant:${tx.id}`,
    source: 'assistant',
    account,
    label,
    category,
    // The read's moms is already resolved (selectAccount takes it from the
    // candidate, the template or the category): null there means the account
    // books none. Passed on as null, accountProposal took the category's
    // default and offered 1630 with 25 % moms (crm#1275).
    vat_treatment: read.vat_treatment ?? 'exempt',
    reverse_charge_kind: read.reverse_charge_kind,
    amount: tx.amount,
    confidence: read.confidence,
    description: firstSentence(read.reasoning),
    has_underlag: read.has_underlag,
  })
  return vatUnknown ? withUnknownVat(proposal) : proposal
}
