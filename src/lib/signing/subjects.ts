/**
 * What a signing request is about, beyond its PDF. A plain request signs the
 * document and nothing else. A request over a locked årsredovisning version
 * (annual_report_version_id) also binds the version's content hash, says in
 * the BankID app what the board member signs (the fiscal year and their
 * role), requires the signer's BankID name to match the slot, and needs the
 * version to still wait for signatures: record_signing_signature re-checks
 * that under lock, this is the early answer.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { splitPersonName } from '@/lib/invariants/person-name'
import type { SigningRequestRow, SigningSignerRow } from './types'

export interface SigningSubject {
  /** The årsredovisning version's content hash, carried in userNonVisibleData. */
  contentHash?: string
  /** The fiscal year an årsredovisning covers, for the BankID statement. */
  periodStart?: string
  periodEnd?: string
}

export type SubjectResult = { ok: true; subject: SigningSubject } | { ok: false; code: 'SIGNING_SUBJECT_CHANGED' }

/** The årsredovisning version a later lock made the one to sign. */
export interface LaterLockedVersion {
  id: string
  version_number: number
}

/**
 * The version that replaced a locked årsredovisning version, if one did:
 * another version of the same company and fiscal period, locked after it,
 * that is out for signature, signed, filed or registered. Nobody signs the
 * replaced one any more. A lock supersedes every earlier version still out
 * for signature or signed (migration 20261209124713), so only a period
 * locked before that can hold one: a draft saved between two locks left the
 * earlier version open. Null for a version that was never locked.
 */
export async function laterLockedAnnualReportVersion(
  supabase: SupabaseClient,
  version: { id: string; company_id: string; fiscal_period_id: string; finalized_at?: string | null },
): Promise<LaterLockedVersion | null> {
  if (!version.finalized_at) return null
  const { data, error } = await supabase
    .from('annual_report_versions')
    .select('id, version_number')
    .eq('company_id', version.company_id)
    .eq('fiscal_period_id', version.fiscal_period_id)
    .neq('id', version.id)
    .in('status', ['ready_for_signature', 'signed', 'filed', 'registered'])
    .gt('finalized_at', version.finalized_at)
    .order('finalized_at', { ascending: false })
    .limit(1)
  if (error) throw new Error(`Failed to read later annual report versions: ${error.message}`)
  const later = Array.isArray(data) ? (data[0] as LaterLockedVersion | undefined) : undefined
  return later ?? null
}

export async function subjectForSigning(service: SupabaseClient, request: SigningRequestRow): Promise<SubjectResult> {
  if (!request.annual_report_version_id) return { ok: true, subject: {} }
  const { data, error } = await service
    .from('annual_report_versions')
    .select('status, content_hash, fiscal_period_id, finalized_at')
    .eq('company_id', request.company_id)
    .eq('id', request.annual_report_version_id)
    .maybeSingle()
  if (error) throw error
  const version = data as { status: string; content_hash: string; fiscal_period_id: string; finalized_at?: string | null } | null
  if (!version || version.status !== 'ready_for_signature') return { ok: false, code: 'SIGNING_SUBJECT_CHANGED' }
  // A request sent before a later lock replaced its version was never
  // cancelled in a period locked before every lock superseded the one before.
  const later = await laterLockedAnnualReportVersion(service, {
    id: request.annual_report_version_id,
    company_id: request.company_id,
    fiscal_period_id: version.fiscal_period_id,
    finalized_at: version.finalized_at,
  })
  if (later) return { ok: false, code: 'SIGNING_SUBJECT_CHANGED' }
  const { data: period } = await service
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', request.company_id)
    .eq('id', version.fiscal_period_id)
    .maybeSingle()
  const p = period as { period_start: string; period_end: string } | null
  return {
    ok: true,
    subject: { contentHash: version.content_hash, ...(p ? { periodStart: p.period_start, periodEnd: p.period_end } : {}) },
  }
}

/** The BankID statement of a board member signing the årsredovisning, or undefined for a plain request. */
export function subjectStatement(subject: SigningSubject, signer: Pick<SigningSignerRow, 'role_label'>, companyName: string): string | undefined {
  if (!subject.contentHash) return undefined
  const year = subject.periodStart && subject.periodEnd ? ` för räkenskapsåret ${subject.periodStart} till ${subject.periodEnd}` : ''
  const role = signer.role_label ? ` som ${signer.role_label.toLocaleLowerCase('sv-SE')}` : ''
  return `Jag skriver under årsredovisningen för ${companyName}${year}${role}.`
}

function tokens(value: string): string[] {
  return value
    .normalize('NFC')
    .toLocaleLowerCase('sv-SE')
    .replace(/-/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * Whether the BankID name is the slot's name, split the way the iXBRL splits
 * it (splitPersonName): every word of the slot's surname is one of the BankID
 * surnames (of a hyphenated word, its last part) and its first given name one
 * of the BankID given names, case-insensitive. Bolagsverket checks the names
 * against the register (kontrollkod 1171), so a slot that does not match the
 * signer's BankID would fail at filing.
 */
export function bankIdNameMatchesSlot(slotName: string, givenName: string, surname: string): boolean {
  const slot = splitPersonName(slotName)
  const slotGiven = tokens(slot.first)[0]
  const slotSurnames = slot.last.split(' ').flatMap((word) => tokens(word).slice(-1))
  if (!slotGiven || slotSurnames.length === 0) return false
  const sur = new Set(tokens(surname))
  return slotSurnames.every((word) => sur.has(word)) && new Set(tokens(givenName)).has(slotGiven)
}
