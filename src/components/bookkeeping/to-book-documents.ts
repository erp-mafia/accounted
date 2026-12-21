import { arrivedAt, itemHeadline, queueFor, type InkorgItem } from '@/lib/inkorg/items'
import { resolveInboxKind } from '@/lib/documents/inbox-kind'
import { pairsOnBankRow } from '@/lib/documents/inbox-bank-match'
import type { ToBookDocument } from '@/lib/bookkeeping/to-book'

/**
 * The documents Att bokföra lists: one read and one filter for the list
 * (use-to-book-rows.ts) and Hem's Börja step (StepItems.tsx), so the two
 * hold the same documents.
 */

/**
 * The inbox rows, as Inkommande reads them (components/inkorg/use-inkorg-data.ts):
 * scope=inbox reads every item and answers the ones still in the inbox, so an
 * old open document is never cut off behind newer booked ones.
 */
const INBOX_ITEMS_URL = '/api/extensions/ext/invoice-inbox/items?scope=inbox'

/**
 * The inbox's items as Inkommande reads them. A company without the inbox
 * (no extension, no capability) has none: the list then holds the bank rows
 * only.
 */
export async function readInboxItems(): Promise<InkorgItem[]> {
  const res = await fetch(INBOX_ITEMS_URL)
  if (res.status === 402 || res.status === 403 || res.status === 404) return []
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { data?: { items?: InkorgItem[] } }
  return json.data?.items ?? []
}

/** The documents Inkommande asks a person about, in its Behöver dig queue. */
export function toBookDocuments(items: readonly InkorgItem[]): ToBookDocument[] {
  // Only items with a file: one that arrived without one (a failed intake)
  // has nothing to book, and is removed or read again in Inkommande. The same
  // documents Hem's Att bokföra row counts (countInboxDocuments).
  return queueFor(items, { kind: 'need' })
    .filter((item) => !item.matched_transaction_id && item.document_id !== null)
    .map((item) => {
      const head = itemHeadline(item)
      return {
        id: item.id,
        name: head.name ?? item.email_from?.trim() ?? '',
        // No date read off it: when the mail came (a mailbox read months back), else when it was filed.
        date: head.documentDate ?? arrivedAt(item).slice(0, 10),
        amount: head.amount,
        currency: head.amount == null ? null : head.currency,
        // A proposal on the amount alone (mojlig) is never held on its bank
        // row, where Bokför takes the document along: the document keeps a
        // row of its own and is confirmed in Inkommande (pairsOnBankRow).
        bankMatchTransactionId: item.bank_match && pairsOnBankRow(item.bank_match.evidence_level) ? item.bank_match.transaction_id : null,
        kind: resolveInboxKind({ kind_hint: item.kind_hint ?? null, extracted_data: item.extracted_data }),
      }
    })
}
