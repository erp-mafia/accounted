/**
 * Verifikationsserie för kvitton, and the order every door resolves a
 * voucher's series in. The one statement of that order:
 *
 *   1. the series the person or caller picked explicitly (the booking
 *      dialog's picker, the API's or the agent's voucher_series)
 *   2. the bank account's own series (cash_accounts.voucher_series,
 *      cash-account-voucher-series.ts), when the voucher books a bank row
 *   3. the receipts series (company_settings.receipt_voucher_series), when
 *      the company has set one and the voucher's underlag is a receipt
 *   4. the store's series for the payment method (the voucher_series of the
 *      method's row in webshop_store_settings.payment_method_account_map,
 *      resolvePaymentAccount in webshop-orders/booking-lines.ts), when the
 *      voucher books a webshop order or refund, or is the cash verifikat of a
 *      kontantfaktura made from one. An order a storno released books again
 *      in the reversed verifikat's series instead (placeOrderBooking)
 *   5. the per-type map (company_settings.default_voucher_series_per_source_type,
 *      resolveDefaultSeriesForSource, read by the engine)
 *   6. 'A'
 *
 * firstVoucherSeries takes steps 1 to 3 for a door and returns undefined when
 * none applies, so the door passes nothing and the engine takes steps 5 and 6.
 * The webshop doors take step 4 themselves (placeOrderBooking,
 * paidAtIssueOrderSeries); an order booked against a named bank row
 * (webshop-orders.book with transaction_id) skips step 2, as the
 * systemdokumentation's exceptions say (VOUCHER_SERIES_RULES).
 *
 * A receipt is what the underlag is typed as, never a guess from amounts or
 * text: an inbox item whose kind (resolveInboxKind, lib/documents/inbox-kind.ts)
 * is 'receipt', or a document whose type (document_attachments.doc_type) is
 * 'receipt'. A document that came through the inbox takes its item's kind
 * first, as the Inkorg shows it; an untyped document is no receipt. A voucher
 * is a receipt voucher when it has underlag and every piece of it is a
 * receipt: a receipt beside a supplier invoice or an unread file follows its
 * type.
 *
 * The setting is blank by default and blank changes nothing: no company moves
 * to another series until it fills the row in itself under Inställningar >
 * Bokföring, where the save records who changed the behandlingsregel and when
 * (BFNAR 2013:2 p. 9.16). BFL 5 kap. 7 § asks for an unbroken numbering within
 * each series, and commit_journal_entry numbers each letter on its own, so a
 * receipts series is one more series like the others.
 *
 * Every read here fails open: a lookup that fails leaves the voucher on its
 * type's series, exactly as before the setting existed, and the log says why.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveInboxKind, type InboxKindSource } from '@/lib/documents/inbox-kind'
import { createLogger } from '@/lib/logger'

const log = createLogger('receipt-voucher-series')
const SERIES_LETTER_RE = /^[A-Z]$/
/** Ids per read: a voucher's underlag is a handful of documents. */
const MAX_UNDERLAG_IDS = 50

/** The series a door's override came from: what decided it. */
export type VoucherSeriesBasis = 'explicit' | 'bank_account' | 'receipt'

export interface VoucherSeriesChoice {
  series: string
  basis: VoucherSeriesBasis
}

function seriesLetter(value: unknown): string | undefined {
  return typeof value === 'string' && SERIES_LETTER_RE.test(value) ? value : undefined
}

/**
 * Steps 1 to 3, lazily: a source is read only when every step before it gave
 * nothing, so an explicit pick reads no bank account and a bank account with
 * its own series reads no underlag. undefined: the engine resolves the
 * per-type series (steps 5 and 6).
 *
 * An explicit series is the caller's own word, checked at its door, and is
 * passed on as given; an empty one is no pick.
 */
export async function firstVoucherSeries(sources: {
  explicit?: string | null
  bankAccount?: () => Promise<string | null | undefined>
  receipt?: () => Promise<string | null | undefined>
}): Promise<VoucherSeriesChoice | undefined> {
  if (typeof sources.explicit === 'string' && sources.explicit !== '') {
    return { series: sources.explicit, basis: 'explicit' }
  }
  const bankAccount = sources.bankAccount ? seriesLetter(await sources.bankAccount()) : undefined
  if (bankAccount) return { series: bankAccount, basis: 'bank_account' }
  const receipt = sources.receipt ? seriesLetter(await sources.receipt()) : undefined
  if (receipt) return { series: receipt, basis: 'receipt' }
  return undefined
}

/** Pure: the receipts series stored on a settings row, or undefined when blank. */
export function receiptSeriesSetting(
  settings: { receipt_voucher_series?: string | null } | null | undefined,
): string | undefined {
  return seriesLetter(settings?.receipt_voucher_series)
}

/**
 * Pure: the kind of one piece of underlag. An inbox item's kind first (the
 * declared hint, then the reading), else its document's own type; a bare
 * document's type; null when nothing says what it is.
 */
export function underlagKind(
  inboxItem: InboxKindSource | null | undefined,
  documentType: string | null | undefined,
): string | null {
  const itemKind = inboxItem ? resolveInboxKind(inboxItem) : null
  if (itemKind) return itemKind
  return typeof documentType === 'string' && documentType !== '' ? documentType : null
}

/** Pure: a voucher is booked from a receipt when it has underlag and every piece is a receipt. */
export function isReceiptUnderlag(kinds: ReadonlyArray<string | null>): boolean {
  return kinds.length > 0 && kinds.every((kind) => kind === 'receipt')
}

/** What a voucher is booked with, as far as the door knows it before the number is drawn. */
export interface VoucherUnderlag {
  /** Documents the voucher is booked with (document_attachments ids). */
  documentIds?: ReadonlyArray<string | null | undefined>
  /** Inbox items the voucher is booked from. */
  inboxItemIds?: ReadonlyArray<string | null | undefined>
  /** The bank row the voucher books: its pinned document and the open inbox items matched to it. */
  transactionId?: string | null
}

interface ItemRow extends InboxKindSource {
  id: string
  document_id: string | null
}

const ITEM_COLUMNS = 'id, document_id, kind_hint, extracted_data'

function ids(values: ReadonlyArray<string | null | undefined> | undefined): string[] {
  return [...new Set((values ?? []).filter((v): v is string => typeof v === 'string' && v !== ''))].slice(0, MAX_UNDERLAG_IDS)
}

class UnderlagReadError extends Error {}

function rows<T>(result: { data: unknown; error: { message: string } | null }, what: string): T[] {
  if (result.error) throw new UnderlagReadError(`${what}: ${result.error.message}`)
  return (result.data ?? []) as T[]
}

/**
 * Whether the voucher's underlag is a receipt (every piece of it). Reads the
 * bank row's pinned document and open matched items, the named items, and
 * the named documents with the items that carry them. false on any failed
 * read.
 */
export async function isReceiptVoucherUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  underlag: VoucherUnderlag,
): Promise<boolean> {
  try {
    const items = new Map<string, ItemRow>()
    const documentIds = new Set(ids(underlag.documentIds))

    if (underlag.transactionId) {
      const pin = await supabase
        .from('transactions')
        .select('document_id')
        .eq('company_id', companyId)
        .eq('id', underlag.transactionId)
        .maybeSingle()
      if (pin.error) throw new UnderlagReadError(`transactions: ${pin.error.message}`)
      const pinned = (pin.data as { document_id?: string | null } | null)?.document_id
      if (pinned) documentIds.add(pinned)
      const matched = await supabase
        .from('invoice_inbox_items')
        .select(ITEM_COLUMNS)
        .eq('company_id', companyId)
        .eq('matched_transaction_id', underlag.transactionId)
        .is('created_journal_entry_id', null)
        .is('created_supplier_invoice_id', null)
      for (const item of rows<ItemRow>(matched, 'matched inbox items')) items.set(item.id, item)
    }

    const itemIds = ids(underlag.inboxItemIds).filter((id) => !items.has(id))
    if (itemIds.length > 0) {
      const named = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('company_id', companyId).in('id', itemIds)
      for (const item of rows<ItemRow>(named, 'inbox items')) items.set(item.id, item)
    }

    for (const item of items.values()) if (item.document_id) documentIds.add(item.document_id)
    const docIds = [...documentIds].slice(0, MAX_UNDERLAG_IDS)
    const docType = new Map<string, string | null>()
    if (docIds.length > 0) {
      const docs = await supabase.from('document_attachments').select('id, doc_type').eq('company_id', companyId).in('id', docIds)
      for (const doc of rows<{ id: string; doc_type: string | null }>(docs, 'documents')) docType.set(doc.id, doc.doc_type)
      // A named document that came through the inbox takes its item's kind.
      const carried = new Set([...items.values()].map((item) => item.document_id))
      const bare = docIds.filter((id) => !carried.has(id))
      if (bare.length > 0) {
        const carriers = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('company_id', companyId).in('document_id', bare)
        for (const item of rows<ItemRow>(carriers, 'inbox items of documents')) items.set(item.id, item)
      }
    }

    const carried = new Set([...items.values()].map((item) => item.document_id))
    const kinds = [
      ...[...items.values()].map((item) => underlagKind(item, item.document_id ? docType.get(item.document_id) : null)),
      ...docIds.filter((id) => !carried.has(id)).map((id) => underlagKind(null, docType.get(id))),
    ]
    return isReceiptUnderlag(kinds)
  } catch (err) {
    log.warn('underlag type lookup failed; the voucher follows its type', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * The company's receipts series, or undefined when blank. A failed read (the
 * column not yet migrated included) is undefined too.
 */
export async function readReceiptVoucherSeries(
  supabase: SupabaseClient,
  companyId: string,
): Promise<string | undefined> {
  try {
    const { data, error } = await supabase
      .from('company_settings')
      .select('receipt_voucher_series')
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) {
      log.warn('receipt_voucher_series lookup failed; vouchers follow their type', { companyId, error: error.message })
      return undefined
    }
    return receiptSeriesSetting(data as { receipt_voucher_series?: string | null } | null)
  } catch (err) {
    log.warn('receipt_voucher_series lookup threw; vouchers follow their type', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/**
 * Step 3: the receipts series for a voucher booked with this underlag, or
 * undefined (no underlag, no receipts series set, the underlag is not a
 * receipt, or a read failed). A voucher with no underlag reads nothing; the
 * setting is read next, so a company without one reads no underlag.
 */
export async function resolveReceiptVoucherSeries(
  supabase: SupabaseClient,
  companyId: string,
  underlag: VoucherUnderlag,
): Promise<string | undefined> {
  if (!underlag.transactionId && ids(underlag.documentIds).length === 0 && ids(underlag.inboxItemIds).length === 0) {
    return undefined
  }
  const series = await readReceiptVoucherSeries(supabase, companyId)
  if (!series) return undefined
  return (await isReceiptVoucherUnderlag(supabase, companyId, underlag)) ? series : undefined
}
