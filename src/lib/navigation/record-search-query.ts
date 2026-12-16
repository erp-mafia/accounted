/**
 * The command palette's record search (GET /api/search/records): the record
 * kinds it lists, what a typed needle is read as, which hits it keeps and
 * where each one leads. Pure and client-safe: the palette reads the kinds and
 * the hit shape, the route's reads (lib/navigation/record-search.ts) read the
 * needle.
 *
 * The readings reuse the ledger's and the blocks' own: a voucher label is
 * parseVoucher's, an amount readVerifikatSearch's (the verifikat list's), an
 * org number orgNumberKey's and an OCR reference names the invoices
 * invoiceReferenceKeys says it names. A bare number is also read as a voucher
 * number in any series ("413" is A413), which the list does not do: the
 * palette offers a handful of hits, and the voucher a number names is the one
 * people look for.
 */
import { parseVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { readVerifikatSearch } from '@/lib/bookkeeping/verifikat-search'
import { voucherPageHref } from '@/lib/bookkeeping/voucher-peek'
import { invoiceReferenceKeys, MIN_REFERENCE_KEY_DIGITS } from '@/lib/invoices/ocr-keys'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { normalizeOcrReference } from '@/lib/invariants/reference-number'
import { INKORG_HREF, LEGACY_INBOX_HREF } from '@/lib/inkorg/flag'
import { documentPageHref, type UnderlagPlaceKind } from '@/lib/inkorg/underlag-place'
import { escapeLikePattern } from '@/lib/supabase/like-pattern'

/** The record kinds, in the order the palette lists their groups. */
export const RECORD_SEARCH_KINDS = ['voucher', 'invoice', 'supplier_invoice', 'customer', 'supplier', 'document'] as const
export type RecordSearchKind = (typeof RECORD_SEARCH_KINDS)[number]

/** The palette's groups: customers and suppliers share one. */
export const RECORD_SEARCH_GROUPS = ['vouchers', 'invoices', 'supplier_invoices', 'parties', 'documents'] as const
export type RecordSearchGroup = (typeof RECORD_SEARCH_GROUPS)[number]

const GROUP_OF: Record<RecordSearchKind, RecordSearchGroup> = {
  voucher: 'vouchers',
  invoice: 'invoices',
  supplier_invoice: 'supplier_invoices',
  customer: 'parties',
  supplier: 'parties',
  document: 'documents',
}

export function recordSearchGroup(kind: RecordSearchKind): RecordSearchGroup {
  return GROUP_OF[kind]
}

/**
 * The list page each kind's records open from: the palette offers a kind only
 * while it offers that page, so a gated package or role gates its records too.
 * A document is offered while either page that holds documents is: the
 * company's inbox (the new Inkorg or the workspace) or Dokument.
 */
export const RECORD_KIND_LIST_HREF: Record<RecordSearchKind, string | readonly string[]> = {
  voucher: '/bookkeeping',
  invoice: '/invoices',
  supplier_invoice: '/supplier-invoices',
  customer: '/customers',
  supplier: '/suppliers',
  document: [INKORG_HREF, LEGACY_INBOX_HREF, '/arkiv'],
}

/** The kinds whose list page is among `pageHrefs`, in list order. */
export function recordKindsForPages(pageHrefs: ReadonlySet<string>): RecordSearchKind[] {
  return RECORD_SEARCH_KINDS.filter((kind) => [RECORD_KIND_LIST_HREF[kind]].flat().some((href) => pageHrefs.has(href)))
}

/** Shortest and longest needle the search reads, after trimming. */
export const RECORD_SEARCH_MIN_LENGTH = 2
export const RECORD_SEARCH_MAX_LENGTH = 80

/** Hits per group, and in all. */
export const RECORD_HITS_PER_GROUP = 3
export const RECORD_HITS_TOTAL = 8

/** One record the palette lists. `title` and `subtitle` are display text, built from locale-independent formatters. */
export interface RecordHit {
  kind: RecordSearchKind
  id: string
  title: string
  subtitle: string | null
  href: string
  /**
   * A document's: what it became, where `href` opens it (a verifikat, the
   * Inkorg, Dokument), for the palette to word in the reader's language.
   */
  place?: { kind: UnderlagPlaceKind; voucher: string | null }
}

/**
 * The shortest typed word a document is looked for by: its file name, seller
 * and invoice number are matched on three-letter pieces (pg_trgm), and a
 * shorter word has none, so it would read every document of the company.
 * An amount is looked for at any length.
 */
export const DOCUMENT_WORD_MIN_LENGTH = 3

/** The record's own page. */
export function recordHref(kind: RecordSearchKind, id: string): string {
  switch (kind) {
    case 'voucher':
      return voucherPageHref(id)
    case 'invoice':
      return `/invoices/${id}`
    case 'supplier_invoice':
      return `/supplier-invoices/${id}`
    case 'customer':
      return `/customers/${id}`
    case 'supplier':
      return `/suppliers/${id}`
    case 'document':
      // A document hit opens where the document is now (lib/inkorg/underlag-place.ts); this is its own page.
      return documentPageHref(id)
  }
}

/** voucher_number is an integer column: a longer number is no voucher. */
const MAX_VOUCHER_NUMBER = 2_147_483_647

/** A term a person types for a number: digits, grouped by spaces or dashes. */
const DIGITS_ONLY_TERM = /^[\d\s-]+$/

export interface RecordSearchNeedle {
  /** The needle as typed, trimmed. */
  text: string
  /** The ILIKE pattern of a text match: the needle anywhere, wildcards escaped. */
  pattern: string
  /** It holds a letter: names and descriptions are worth a text match. */
  hasLetter: boolean
  /** It holds a digit: invoice numbers and references are worth a number match. */
  hasDigit: boolean
  /** Only digits, spaces and dashes: its digits. Null otherwise. */
  digits: string | null
  /** A voucher number: "A413", "a 413", "A-413" in that series, a bare "413" in any. */
  voucher: { series: string | null; number: number } | null
  /** An amount above zero, as the verifikat list reads one ("12 500", "12 500,50 kr"). */
  amount: number | null
  /** A Swedish org number as its 10-digit key. */
  orgKey: string | null
  /**
   * The invoice numbers' digits a typed OCR reference names: the digits
   * before the check digit, or before the length and check digits. Empty when
   * the needle is no such reference.
   */
  ocrInvoiceDigits: string[]
}

function readVoucher(text: string): RecordSearchNeedle['voucher'] {
  const labelled = parseVoucher(text)
  if (labelled) return labelled.number <= MAX_VOUCHER_NUMBER ? labelled : null
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return number > 0 && number <= MAX_VOUCHER_NUMBER ? { series: null, number } : null
}

/**
 * The invoice numbers (as their digits) whose printed OCR reference is
 * `digits`: the forms invoiceReferenceKeys derives, read backwards and checked
 * forwards, so a check or length digit that does not fit names nothing.
 */
function ocrInvoiceDigits(digits: string): string[] {
  if (digits.length < MIN_REFERENCE_KEY_DIGITS) return []
  const candidates: string[] = []
  for (const [cut, form] of [[1, 'ocr'], [2, 'ocr_length']] as const) {
    const candidate = digits.slice(0, -cut)
    if (invoiceReferenceKeys(candidate).some((key) => key.form === form && key.key === digits)) {
      candidates.push(candidate)
    }
  }
  return candidates
}

export function readRecordSearch(raw: string): RecordSearchNeedle {
  const text = raw.trim()
  const digits = DIGITS_ONLY_TERM.test(text) ? normalizeOcrReference(text) || null : null
  return {
    text,
    pattern: `%${escapeLikePattern(text)}%`,
    hasLetter: /\p{L}/u.test(text),
    hasDigit: /\d/.test(text),
    digits,
    voucher: readVoucher(text),
    amount: readVerifikatSearch(text).amount,
    orgKey: orgNumberKey(text),
    ocrInvoiceDigits: digits ? ocrInvoiceDigits(digits) : [],
  }
}

/**
 * Whether an invoice number is what the needle names: the number holds the
 * typed text, or the typed digits are its OCR reference. The reads match a
 * typed OCR by the end of the number (a series prefix is not in the
 * reference), which also finds numbers that only end the same way; this
 * keeps the ones the reference really names.
 */
export function invoiceNumberMatches(invoiceNumber: string | null | undefined, needle: RecordSearchNeedle): boolean {
  if (!invoiceNumber) return false
  if (invoiceNumber.toLowerCase().includes(needle.text.toLowerCase())) return true
  if (needle.digits && invoiceNumber.includes(needle.digits)) return true
  if (needle.ocrInvoiceDigits.length === 0) return false
  return invoiceReferenceKeys(invoiceNumber).some((key) => key.form !== 'invoice_number' && key.key === needle.digits)
}

/**
 * The stored spellings of the org number `key` (10 digits): bare and with
 * the hyphen, each also with the century in front ("16" for an organisation,
 * "18", "19", "20" for the personnummer an enskild firma uses), the forms
 * orgNumberKey reads back to `key`. A customer's number is stored as typed.
 */
export function orgNumberSpellings(key: string): string[] {
  const hyphenated = `${key.slice(0, 6)}-${key.slice(6)}`
  return ['', '16', '18', '19', '20'].flatMap((century) => [`${century}${key}`, `${century}${hyphenated}`])
}

/**
 * Names that start with the needle first, then the rest, each in the order
 * given (the reads order by name).
 */
export function rankByName<T>(rows: readonly T[], text: string, nameOf: (row: T) => string | null): T[] {
  const needle = text.toLowerCase()
  const starts = (row: T) => (nameOf(row) ?? '').toLowerCase().startsWith(needle)
  return [...rows.filter(starts), ...rows.filter((row) => !starts(row))]
}

/** Each record once, the first time it appears. */
export function uniqueById<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (seen.has(row.id)) return false
    seen.add(row.id)
    return true
  })
}

/**
 * The hits the palette shows: at most RECORD_HITS_PER_GROUP per group and
 * RECORD_HITS_TOTAL in all, the slots handed out one per group per round so
 * every group with a hit keeps one. Hits come ranked within their group; they
 * leave in group order.
 */
export function capRecordHits(hits: readonly RecordHit[]): RecordHit[] {
  const groups = RECORD_SEARCH_GROUPS.map((group) =>
    hits.filter((hit) => recordSearchGroup(hit.kind) === group).slice(0, RECORD_HITS_PER_GROUP),
  )
  const taken = groups.map(() => 0)
  let total = 0
  for (let round = 0; round < RECORD_HITS_PER_GROUP; round++) {
    groups.forEach((group, i) => {
      if (total < RECORD_HITS_TOTAL && taken[i] < group.length) {
        taken[i]++
        total++
      }
    })
  }
  return groups.flatMap((group, i) => group.slice(0, taken[i]))
}

/** Display parts joined with a middle dot; empty parts left out. */
export function joinParts(parts: readonly (string | null | undefined)[]): string {
  return parts.filter((part): part is string => !!part && part.trim() !== '').join(' · ')
}
