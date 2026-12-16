import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { sellerCountry } from '@/lib/vat/seller-country'
import type { ExtractedMerchantCategory } from '@/types'

/**
 * Gather the underlag (receipt / invoice text) matched to a transaction and
 * render it as compact text for the account selector.
 *
 * This is the highest-leverage input for the cold-start majority: without it
 * the model sees only the bank line (merchant + amount); with it, it sees the
 * supplier name, where the seller is, the VAT per rate and the line items off
 * the actual receipt. Same sources the transaction.categorization intent
 * reads - receipts.matched_transaction_id,
 * invoice_inbox_items.matched_transaction_id, and the transaction's own
 * attached document - but produced as a bounded string, not a tool loop.
 *
 * Company-scoped and best-effort: any failing query is skipped, never fatal.
 * Returns '' when there is no underlag (the selector then works off the bank
 * line + candidates as before).
 *
 * The facts of every document come first and the line texts last, so the
 * length cap only ever cuts line texts.
 *
 * Of the seller, the text carries its name, what kind of seller it is and the
 * country it is in. The reading's address, org number, VAT number and IBAN are
 * read to find the country and are not written. The name and the line texts
 * are written as the document has them.
 */

const MAX_UNDERLAG_CHARS = 2500
const MAX_LINE_ITEMS = 8
const MAX_VAT_RATES = 5

/** What the reading says the seller is, in the words the prompt uses. 'other' says nothing. */
const SELLER_KIND_SV = new Map<unknown, string>([
  ['restaurant', 'restaurang'],
  ['cafe', 'kafé'],
  ['taxi', 'taxi'],
  ['parking', 'parkering'],
  ['fuel', 'drivmedel'],
  ['grocery', 'livsmedel'],
  ['hotel', 'hotell'],
] satisfies Array<[ExtractedMerchantCategory, string]>)

function fmt(amount: number | null | undefined, currency: string | null | undefined): string | null {
  if (amount === null || amount === undefined) return null
  return `${roundOre(Number(amount))} ${currency ?? 'SEK'}`
}

function lineItemDescriptions(ex: Record<string, unknown>): string[] {
  const items = ex.lineItems
  if (!Array.isArray(items)) return []
  const out: string[] = []
  for (const it of items.slice(0, MAX_LINE_ITEMS)) {
    const d = (it as { description?: unknown }).description
    if (typeof d === 'string' && d.trim()) out.push(d.trim())
  }
  return out
}

/**
 * Where the seller is, by the one rule that reads it off a document
 * (lib/vat/seller-country.ts), in the words the VAT question is asked in.
 * Null when the rule answers nothing, as for a Swedish VAT number beside an
 * address abroad. An EU number (the one-stop shop's, for sellers outside the
 * EU) has a region and no country.
 */
function sellerPlace(supplier: Record<string, unknown> | null): string | null {
  const text = (value: unknown) => (typeof value === 'string' ? value : null)
  const { country, region } = sellerCountry({
    vatNumber: text(supplier?.vatNumber),
    iban: text(supplier?.iban),
    orgNumber: text(supplier?.orgNumber),
    address: text(supplier?.address),
  })
  if (!country || !region) return null
  if (region === 'se') return 'säljaren finns i Sverige'
  const code = country === 'EU' ? '' : ` (${country})`
  return region === 'eu' ? `säljaren finns i ett annat EU-land${code}` : `säljaren finns utanför EU${code}`
}

/** The VAT per rate as printed: "moms 12 %: 24 SEK på 200 SEK". */
function vatPerRate(breakdown: unknown, currency: string | null | undefined): string[] {
  if (!Array.isArray(breakdown)) return []
  return breakdown.slice(0, MAX_VAT_RATES).flatMap((entry) => {
    const { rate, base, amount } = (entry ?? {}) as { rate?: unknown; base?: unknown; amount?: unknown }
    if (![rate, base, amount].every((n) => typeof n === 'number' && Number.isFinite(n))) return []
    return [`moms ${rate} %: ${fmt(amount as number, currency)} på ${fmt(base as number, currency)}`]
  })
}

export async function gatherUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
  documentId?: string | null,
): Promise<string> {
  const [receiptsRes, inboxRes, docRes] = await Promise.all([
    supabase
      .from('receipts')
      .select('merchant_name, receipt_date, total_amount, vat_amount, currency, is_restaurant, is_systembolaget')
      .eq('company_id', companyId)
      .eq('matched_transaction_id', transactionId),
    supabase
      .from('invoice_inbox_items')
      .select('extracted_data')
      .eq('company_id', companyId)
      .eq('matched_transaction_id', transactionId),
    documentId
      ? supabase
          .from('document_attachments')
          .select('extracted_data')
          .eq('id', documentId)
          .eq('company_id', companyId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]).catch(() => [{ data: null }, { data: null }, { data: null }] as const)

  const lines: string[] = []
  // The line texts, after every document's facts. The inbox item and the
  // row's own document are often one and the same reading: listed once.
  const rows = new Set<string>()
  const addExtraction = (ex: Record<string, unknown>, label: string) => {
    lines.push(`${label}: ${extractionFacts(ex)}.`)
    const items = lineItemDescriptions(ex)
    if (items.length > 0) rows.add(`Rader: ${items.map((d) => `"${d}"`).join('; ')}.`)
  }

  // Receipts (receipt-scan extracted fields).
  for (const r of ((receiptsRes as { data: unknown }).data ?? []) as {
    merchant_name: string | null
    receipt_date: string | null
    total_amount: number | null
    vat_amount: number | null
    currency: string | null
    is_restaurant: boolean | null
    is_systembolaget: boolean | null
  }[]) {
    const parts: string[] = []
    if (r.merchant_name) parts.push(r.merchant_name)
    if (r.receipt_date) parts.push(r.receipt_date)
    const total = fmt(r.total_amount, r.currency)
    if (total) parts.push(`totalt ${total}`)
    const vat = fmt(r.vat_amount, r.currency)
    if (vat) parts.push(`moms ${vat}`)
    if (r.is_restaurant) parts.push('restaurang/representation')
    if (r.is_systembolaget) parts.push('Systembolaget')
    if (parts.length) lines.push(`Kvitto: ${parts.join(', ')}.`)
  }

  // Invoice inbox items (structured extraction of an invoice/receipt).
  for (const it of ((inboxRes as { data: unknown }).data ?? []) as {
    extracted_data: Record<string, unknown> | null
  }[]) {
    const ex = it.extracted_data
    if (!ex) continue
    addExtraction(ex, 'Faktura/kvitto (inkorg)')
  }

  // The transaction's own attached document.
  const doc = (docRes as { data: { extracted_data?: Record<string, unknown> | null } | null }).data
  if (doc?.extracted_data) addExtraction(doc.extracted_data, 'Bifogat underlag')

  return [...lines, ...rows].join('\n').slice(0, MAX_UNDERLAG_CHARS).trim()
}

function extractionFacts(ex: Record<string, unknown>): string {
  const supplier = (ex.supplier as ({ name?: string | null } & Record<string, unknown>) | undefined) ?? null
  const invoice = (ex.invoice as { invoiceDate?: string | null; currency?: string | null } | undefined) ?? null
  const totals = (ex.totals as { total?: number | null; vatAmount?: number | null } | undefined) ?? null

  const parts: string[] = []
  if (supplier?.name) parts.push(`leverantör ${supplier.name}`)
  const sellerKind = SELLER_KIND_SV.get(ex.merchantCategory)
  if (sellerKind) parts.push(`typ av säljare ${sellerKind}`)
  const place = sellerPlace(supplier)
  if (place) parts.push(place)
  if (invoice?.invoiceDate) parts.push(invoice.invoiceDate)
  const total = fmt(totals?.total, invoice?.currency)
  if (total) parts.push(`totalt ${total}`)
  const vat = fmt(totals?.vatAmount, invoice?.currency)
  if (vat) parts.push(`moms ${vat}`)
  parts.push(...vatPerRate(ex.vatBreakdown, invoice?.currency))
  return parts.join(', ') || 'utläst underlag'
}
