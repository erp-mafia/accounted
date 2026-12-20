import type { SupabaseClient } from '@supabase/supabase-js'
import { readUnderlagFacts, type TransactionUnderlag } from './underlag-read'

/**
 * The underlag a bank row has, from either door: the document pinned to the
 * row (transactions.document_id) or the inbox item the matcher paired with
 * it (invoice_inbox_items.matched_transaction_id), with the facts read off
 * it and the row itself. Null when the company has no such row. Read by the
 * booking review (GET /api/transactions/[id]/underlag) and by the byrå's
 * Aktivitet, which shows a client's proposal without entering the client.
 */
export async function loadTransactionUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
): Promise<TransactionUnderlag | null> {
  const { data: tx, error: txError } = await supabase
    .from('transactions')
    .select('id, document_id, date, description, merchant_name, amount, currency')
    .eq('company_id', companyId)
    .eq('id', transactionId)
    .maybeSingle()
  if (txError) throw txError
  if (!tx) return null

  const { data: item, error: itemError } = await supabase
    .from('invoice_inbox_items')
    .select('id, document_id, extracted_data, kind_hint')
    .eq('company_id', companyId)
    .eq('matched_transaction_id', transactionId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (itemError) throw itemError

  const documentId: string | null = tx.document_id ?? item?.document_id ?? null
  const source: TransactionUnderlag['source'] = tx.document_id ? 'pinned' : item?.document_id ? 'matched' : null

  let document: TransactionUnderlag['document'] = null
  let documentExtraction: unknown = null
  if (documentId) {
    const { data: doc, error: docError } = await supabase
      .from('document_attachments')
      .select('id, file_name, mime_type, extracted_data')
      .eq('company_id', companyId)
      .eq('id', documentId)
      .maybeSingle()
    if (docError) throw docError
    if (doc) {
      const { extracted_data: extracted, ...shown } = doc
      document = shown
      documentExtraction = extracted
    }
  }

  const facts = readUnderlagFacts(item?.extracted_data ?? documentExtraction)
  if (facts && !facts.kind && item?.kind_hint) facts.kind = item.kind_hint

  return {
    source,
    document,
    inbox_item_id: item?.id ?? null,
    facts,
    row: {
      date: tx.date ?? null,
      // The text the proposals name a bank row by (the counterparty, else the title).
      text: tx.merchant_name || tx.description || null,
      amount: typeof tx.amount === 'number' ? tx.amount : null,
      // NULL is the legacy spelling of the column default.
      currency: tx.currency ?? 'SEK',
    },
  }
}
