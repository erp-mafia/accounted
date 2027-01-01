/**
 * Supplier auto-matching for extracted documents (inbox items, uploads, MCP).
 *
 * Every extraction path used to inline the same two lookups: exact org_number,
 * then case-insensitive full name. That works for Swedish suppliers and fails
 * for every foreign one, because the extractor deliberately leaves orgNumber
 * null unless the document carries a real Swedish organisationsnummer (see
 * lib/documents/inbox-extraction/extract-invoice-fields.ts). A supplier
 * like "ADOBE SYSTEMS SOFTWARE IRELAND LTD" only ever prints a
 * momsregistreringsnummer (IE6364992H), which the suppliers table stores in
 * vat_number and which nothing looked at, so an exact name match was the sole
 * remaining key and any rename or OCR variant broke the link.
 *
 * This module is the single implementation: org_number, then vat_number, then
 * name, on the active cards only. Matching is best-effort and never throws: a
 * failed lookup leaves the item unmatched for the user to link by hand, it
 * does not fail the upload.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { partyOrgKey, sameOrgNumber } from '@/lib/invariants/org-number'

export type SupplierIdentity = {
  orgNumber?: string | null
  vatNumber?: string | null
  name?: string | null
}

/** Same shape with every key present: what supplierIdentityFrom() guarantees. */
export type ResolvedSupplierIdentity = Required<{
  [K in keyof SupplierIdentity]: string | null
}>

/** How a match was found. Callers log this; it is not persisted. */
export type SupplierMatchKey = 'org_number' | 'vat_number' | 'name'

export type SupplierMatch = {
  supplierId: string
  matchedOn: SupplierMatchKey
}

/** Shorter is junk in the column ("N/A", "VAT", "0"), not a number that two cards can share. */
const SHORTEST_NUMBER = 6

/**
 * Canonical key for a VAT registration number. Registration numbers are
 * printed with spaces, dots and hyphens in every combination ("SE 556012-5790
 * 01", "IE6364992H"), none of which carry identity, so the key is the
 * uppercased alphanumerics. Returns null for values too short to be an
 * identifier at all ("SE", "VAT", "-"), which keeps junk in the column from
 * matching other junk.
 */
export function vatNumberKey(raw: string | null | undefined): string | null {
  if (!raw) return null
  const key = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return key.length >= SHORTEST_NUMBER ? key : null
}

/** Whether an org number is long enough to be compared with a card's. */
function isComparableOrgNumber(orgNumber: string | null | undefined): boolean {
  return (partyOrgKey(orgNumber)?.length ?? 0) >= SHORTEST_NUMBER
}

/** The ISO country code an EU VAT number leads with, when present. */
const COUNTRY_PREFIX = /^[A-Z]{2}(?=[0-9])/

function withoutCountryPrefix(key: string): string | null {
  return COUNTRY_PREFIX.test(key) ? key.slice(2) : null
}

/**
 * True when two VAT numbers denote the same registration.
 *
 * Beyond canonical equality this accepts the prefix-vs-no-prefix pair
 * ("SE556012579001" vs "556012579001"): suppliers are often typed in from a
 * Swedish invoice without the country code while the extractor is instructed
 * to always include it. The relaxation only fires when exactly ONE side
 * carries a prefix, so IE6364992H and SE6364992H stay distinct.
 */
export function vatNumbersMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const keyA = vatNumberKey(a)
  const keyB = vatNumberKey(b)
  if (!keyA || !keyB) return false
  if (keyA === keyB) return true
  const bareA = withoutCountryPrefix(keyA)
  const bareB = withoutCountryPrefix(keyB)
  if (bareA && !bareB) return bareA === keyB
  if (bareB && !bareA) return bareB === keyA
  return false
}

/**
 * Escape the LIKE metacharacters before a name goes into .ilike(). A supplier
 * named "100 % Solutions" or "Foo_Bar" would otherwise be a wildcard pattern
 * and match the wrong row.
 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * The active card that holds an org number, null when none does: the
 * strongest key of the match below, and what stops a door from making a
 * second card for one supplier (create-supplier.ts).
 *
 * The register was written by hand in the form's XXXXXX-XXXX shape, by the
 * v1 API and MCP in whatever the caller sent, and the extractor emits bare
 * digits: comparing raw strings missed every hyphenated row (#2391). New
 * writes store the canonical key, but the comparison stays key-based so
 * rows written before the backfill, and self-hosted instances that have
 * not run it, match too. Normalising in SQL is not possible through
 * PostgREST, so the scan happens here over the suppliers that have an
 * org_number at all: a small set even for companies with thousands of
 * suppliers, and the same shape as the vat_number scan below. An archived
 * card never answers: its live replacement may hold the same number. When two
 * active cards do, the first by id answers, at every door.
 *
 * Throws when the register cannot be read: unread is not "none".
 */
export async function activeSupplierWithOrgNumber(
  supabase: SupabaseClient,
  companyId: string,
  orgNumber: string | null | undefined,
): Promise<{ id: string; name: string } | null> {
  if (!isComparableOrgNumber(orgNumber)) return null
  const cards = await fetchAllRows<{ id: string; name: string; org_number: string | null }>(
    ({ from, to }) =>
      supabase
        .from('suppliers')
        .select('id, name, org_number')
        .eq('company_id', companyId)
        .not('org_number', 'is', null)
        .is('archived_at', null)
        .order('id', { ascending: true })
        .range(from, to),
  )
  const holder = cards.find((card) => sameOrgNumber(card.org_number, orgNumber))
  return holder ? { id: holder.id, name: holder.name } : null
}

/**
 * Resolve an extracted supplier identity to an active supplier in this company.
 *
 * Order is strongest-key-first: org_number and vat_number are exact once
 * normalised, name is a heuristic that legal-form suffixes and OCR
 * casing routinely break. Returns null when nothing matches.
 */
export async function matchSupplierByIdentity(
  supabase: SupabaseClient,
  companyId: string,
  identity: SupplierIdentity,
): Promise<SupplierMatch | null> {
  try {
    const holder = await activeSupplierWithOrgNumber(supabase, companyId, identity.orgNumber)
    if (holder) return { supplierId: holder.id, matchedOn: 'org_number' }
  } catch (error) {
    console.error('[match-supplier] org_number lookup failed:', error)
  }

  // Same shape as the org_number scan: compare canonical keys in memory.
  if (vatNumberKey(identity.vatNumber)) {
    try {
      const rows = await fetchAllRows<{ id: string; vat_number: string | null }>(
        ({ from, to }) =>
          supabase
            .from('suppliers')
            .select('id, vat_number')
            .eq('company_id', companyId)
            .not('vat_number', 'is', null)
            .is('archived_at', null)
            .order('id', { ascending: true })
            .range(from, to),
      )
      const hit = rows.find((row) => vatNumbersMatch(row.vat_number, identity.vatNumber))
      if (hit) return { supplierId: hit.id, matchedOn: 'vat_number' }
    } catch (error) {
      // Best-effort: fall through to the name lookup rather than fail the
      // extraction that called us.
      console.error('[match-supplier] vat_number lookup failed:', error)
    }
  }

  if (identity.name) {
    const { data } = await supabase
      .from('suppliers')
      .select('id')
      .eq('company_id', companyId)
      .is('archived_at', null)
      .ilike('name', escapeLikePattern(identity.name))
      .limit(1)
      .maybeSingle()
    if (data) return { supplierId: data.id as string, matchedOn: 'name' }
  }

  return null
}

/**
 * matchSupplierByIdentity over active cards already read, for a screen that
 * holds the register: a document is matched when it is read, so one read
 * before its supplier had a card has no match to show until it is asked again.
 */
export function findSupplierByIdentity<
  Card extends { id: string; name: string; org_number?: string | null; vat_number?: string | null },
>(activeCards: readonly Card[], identity: SupplierIdentity): Card | undefined {
  const cards = [...activeCards].sort((a, b) => (a.id < b.id ? -1 : 1))
  const orgNumber = isComparableOrgNumber(identity.orgNumber) ? identity.orgNumber : null
  const name = identity.name?.trim().toLowerCase()
  return (
    cards.find((card) => sameOrgNumber(card.org_number, orgNumber)) ??
    cards.find((card) => vatNumbersMatch(card.vat_number, identity.vatNumber)) ??
    (name ? cards.find((card) => card.name.trim().toLowerCase() === name) : undefined)
  )
}

/**
 * Read a supplier identity out of a loosely-typed `extracted_data.supplier`
 * blob (MCP callers hold it as Record<string, unknown>, not the Zod type).
 *
 * `organizationNumber` is accepted alongside the schema's `orgNumber` because
 * the MCP inbox resolver has always read that spelling, and agent-supplied
 * extracted_data may still use it.
 */
export function supplierIdentityFrom(raw: unknown): ResolvedSupplierIdentity {
  const supplier = (raw ?? {}) as Record<string, unknown>
  const str = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() !== '' ? value : null
  return {
    orgNumber: str(supplier.orgNumber) ?? str(supplier.organizationNumber),
    vatNumber: str(supplier.vatNumber),
    name: str(supplier.name),
  }
}

/** Convenience wrapper for the call sites that only persist the id. */
export async function matchSupplierId(
  supabase: SupabaseClient,
  companyId: string,
  identity: SupplierIdentity,
): Promise<string | null> {
  const match = await matchSupplierByIdentity(supabase, companyId, identity)
  return match?.supplierId ?? null
}
