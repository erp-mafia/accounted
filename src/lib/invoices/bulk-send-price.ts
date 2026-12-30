/**
 * What a bulk send of invoice drafts (bulk_send_invoices) issues in SEK, as
 * an API key's unattended ceiling prices it (lib/pending-operations/unattended-limit.ts).
 *
 * Fail closed. A draft whose amount in kronor no stored figure states (a
 * foreign-currency draft whose rate lookup failed when it was written:
 * total_sek NULL or the column's default 0, and no exchange_rate) makes the
 * batch's amount unknown, and an unknown amount is over any ceiling. Such a
 * batch waits for a person; it is never priced at its foreign total, nor at
 * nothing.
 *
 * Server-only: the approvals page imports ./bulk-send.ts, never this file.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { invoiceAmountSek } from '@/lib/invoices/duplicate-guard-currency'
import { bulkSendIds } from '@/lib/invoices/bulk-send'
import { refreshDraftRate, type DraftRateFields } from '@/lib/invoices/refresh-draft-rate'
import { sumOre } from '@/lib/money'

export interface PricedDraft {
  total: number | string | null
  total_sek?: number | string | null
  currency?: string | null
  exchange_rate?: number | string | null
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** The SEK amount one draft issues, or null when no stored figure states it. */
export function draftAmountSek(invoice: PricedDraft): number | null {
  const total = numberOrNull(invoice.total)
  if (total === null) return null
  return invoiceAmountSek({
    amount: total,
    currency: isLedgerCurrency(invoice.currency) ? 'SEK' : String(invoice.currency),
    total,
    totalSek: numberOrNull(invoice.total_sek),
    exchangeRate: numberOrNull(invoice.exchange_rate),
  })
}

/** The batch's SEK amount, or null when any draft's is unknown. */
export function bulkSendAmountSek(drafts: readonly PricedDraft[]): number | null {
  const amounts = drafts.map(draftAmountSek)
  return amounts.every((amount): amount is number => amount !== null) ? sumOre(amounts) : null
}

export interface BulkSendDispatchPrice {
  /** What the batch issues now, never below its staged price; null when either is unknown. */
  totalSek: number | null
  /** Each staged draft's SEK amount now: the most its send may issue. */
  perDraft: ReadonlyMap<string, number>
}

/**
 * A staged bulk send priced at dispatch, for a key's ceiling. Each draft is
 * sent by id at its total when it goes out, and an edit after staging can
 * raise that total, so the drafts are read again: the price is the higher of
 * their sum now and the staged one, never less strict than at staging. Its
 * send reads a foreign draft's rate again, so the draft is priced at that rate.
 * A read that fails, like a draft without a SEK amount, leaves it unknown.
 */
export async function bulkSendPriceAtDispatch(
  supabase: SupabaseClient,
  companyId: string,
  params: Record<string, unknown> | null | undefined,
  preview: Record<string, unknown> | null | undefined,
): Promise<BulkSendDispatchPrice> {
  const staged = numberOrNull(preview?.total_sek)
  const ids = bulkSendIds(params?.invoice_ids)
  if (ids.length === 0) return { totalSek: staged, perDraft: new Map() }

  const { data, error } = await supabase
    .from('invoices')
    .select('id, status, document_type, credited_invoice_id, currency, invoice_date, delivery_date, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, exchange_rate, exchange_rate_date')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) return { totalSek: null, perDraft: new Map() }

  const rows = (data ?? []) as DraftRateFields[]
  const perDraft = new Map<string, number>()
  for (const row of rows) {
    await refreshDraftRate(supabase, companyId, row, { persist: false })
    const amount = draftAmountSek(row)
    if (amount !== null) perDraft.set(row.id, amount)
  }
  const now = bulkSendAmountSek(rows)
  return { totalSek: staged === null || now === null ? null : Math.max(staged, now), perDraft }
}
