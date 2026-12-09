import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingRpcSignature } from '@/lib/bookkeeping/actor-rpc'

export interface SignatureRequest {
  id: string
  user_id: string | null
  company_id: string
  fiscal_period_id: string
  role: string
  signer_name: string
  status: 'pending' | 'signed' | 'declined'
  signed_at: string | null
  created_at: string
  updated_at: string
  annual_report_version_id: string | null
  signing_method: 'paper_original' | 'advanced_e_signature' | 'bankid' | 'bolagsverket' | null
  evidence_reference: string | null
  evidence_recorded_at: string | null
}

export interface CreateSignatureRequestInput {
  role: string
  signer_name: string
}

/**
 * The signer roster of a fiscal period's årsredovisning, as every door shows
 * it and as the next lock binds it: the unbound pending slots when there are
 * any, otherwise the slots of the version with the highest version number
 * among those that have slots, the one the database copies
 * (annual_report_signer_roster_version). The first change to the roster
 * after a lock starts from that locked roster (the database copies it into
 * unbound slots, migration 20261208205500), so the unbound slots are the
 * whole roster, not only the people added since the lock.
 */
export async function listSignatureRequests(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<SignatureRequest[]> {
  const { data, error } = await supabase
    .from('arsredovisning_signature_requests')
    .select('id, user_id, company_id, fiscal_period_id, role, signer_name, status, signed_at, created_at, updated_at, annual_report_version_id, signing_method, evidence_reference, evidence_recorded_at, bound_version:annual_report_versions!annual_report_version_id(version_number)')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .order('created_at', { ascending: true })
  if (error) throw new Error(`Failed to list signature requests: ${error.message}`)
  // The bound version's number orders the versions; the slots go out without it.
  const versionNumbers = new Map<string, number>()
  const rows = ((data ?? []) as Array<SignatureRequest & { bound_version?: { version_number?: unknown } | null }>).map(
    ({ bound_version: boundVersion, ...request }) => {
      const versionNumber = boundVersion?.version_number
      if (request.annual_report_version_id !== null && typeof versionNumber === 'number') {
        versionNumbers.set(request.annual_report_version_id, versionNumber)
      }
      return request
    },
  )
  const unbound = rows.filter(
    (request) => request.annual_report_version_id === null && request.status === 'pending',
  )
  if (unbound.length > 0) return unbound
  const latestBound = rows
    .filter((request) => request.annual_report_version_id !== null)
    .sort(
      (left, right) =>
        (versionNumbers.get(right.annual_report_version_id ?? '') ?? 0) -
          (versionNumbers.get(left.annual_report_version_id ?? '') ?? 0) ||
        right.created_at.localeCompare(left.created_at),
    )[0]
  return latestBound
    ? rows.filter(
        (request) => request.annual_report_version_id === latestBound.annual_report_version_id,
      )
    : rows
}

/**
 * One person on a roster, as the lock and the unbound roster's unique index
 * tell people apart: role and name, trimmed, in any case (lower(trim()) in
 * the database). The one definition for every door and screen.
 */
export function signerKey(signer: { role: string; signer_name: string }): string {
  return JSON.stringify([signer.role.trim().toLowerCase(), signer.signer_name.trim().toLowerCase()])
}

export function sameSigner(
  left: { role: string; signer_name: string },
  right: { role: string; signer_name: string },
): boolean {
  return signerKey(left) === signerKey(right)
}

/**
 * The slots of a listed roster that hold a signer the next lock binds. Every
 * slot a version has bound counts, a declined one too: a lock copies the
 * locked roster whatever each slot's status. An unbound slot that was
 * declined is on no roster: only pending unbound slots are bound.
 */
export function slotsOnRoster<S extends Pick<SignatureRequest, 'status' | 'annual_report_version_id'>>(
  roster: readonly S[],
): S[] {
  return roster.filter((slot) => slot.annual_report_version_id !== null || slot.status !== 'declined')
}

/**
 * Create one signature request per styrelseledamot / VD. The BankID call
 * itself isn't wired here: that ships in a follow-up that uses
 * lib/auth/bankid helpers to sign and write the result back via
 * markSignatureSigned(). For now this just records who is supposed to sign.
 * Null when the roster already holds that role and name: the unbound
 * roster's unique index refused the row (two adds at once).
 */
export async function createSignatureRequest(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  input: CreateSignatureRequestInput,
): Promise<SignatureRequest | null> {
  const { data, error } = await supabase
    .from('arsredovisning_signature_requests')
    .insert({
      user_id: userId,
      company_id: companyId,
      fiscal_period_id: fiscalPeriodId,
      role: input.role,
      signer_name: input.signer_name,
      status: 'pending',
    })
    .select('*')
    .single()
  if (error?.code === '23505') return null
  if (error || !data) {
    throw new Error(`Failed to create signature request: ${error?.message ?? 'unknown'}`)
  }
  return data as SignatureRequest
}

/**
 * Take a signer off the roster the next lock binds, by the slot the roster
 * shows: an unbound pending slot, or a slot the version locked last has
 * bound. The database decides and does it (remove_annual_report_signer): for
 * a bound slot it first copies the locked roster into unbound slots when the
 * period has none, then deletes that person's copy, and it never changes a
 * slot a version has bound. A dry run asks the read-only preview and writes
 * nothing. Null when nothing can be removed: the slot is not on the roster,
 * the person is on a version filed or registered at Bolagsverket, or the
 * person is the last signer on the roster and the locked version has them
 * (an empty roster reads as the locked one, so they would still be on it:
 * the one who signs instead is added first).
 */
export async function removeSignerFromRoster(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  signatureId: string,
  { dryRun }: { dryRun: boolean },
): Promise<{ role: string; signer_name: string } | null> {
  const scope = { p_company_id: companyId, p_fiscal_period_id: fiscalPeriodId, p_signature_id: signatureId }
  const { data, error } = dryRun
    ? await supabase.rpc('remove_annual_report_signer_preview', scope)
    : await supabase.rpc('remove_annual_report_signer', { ...scope, p_user_id: userId })
  // Code deployed before its migration (Vercel can ship first) meets no such
  // function: the removal is then what it was before, an unbound pending slot
  // deleted and any other slot refused.
  if (isMissingRpcSignature(error)) {
    return removeUnboundSlot(supabase, companyId, fiscalPeriodId, signatureId, { dryRun })
  }
  if (error) throw new Error(`Failed to remove annual report signer: ${error.message}`)
  const row = (Array.isArray(data) ? data[0] : data) as { role?: unknown; signer_name?: unknown } | null | undefined
  return row && typeof row.role === 'string' && typeof row.signer_name === 'string'
    ? { role: row.role, signer_name: row.signer_name }
    : null
}

/** The removal before migration 20261208205500: an unbound pending slot only. */
async function removeUnboundSlot(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  signatureId: string,
  { dryRun }: { dryRun: boolean },
): Promise<{ role: string; signer_name: string } | null> {
  const table = supabase.from('arsredovisning_signature_requests')
  const { data, error } = dryRun
    ? await table
        .select('role, signer_name')
        .eq('id', signatureId)
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .eq('status', 'pending')
        .is('annual_report_version_id', null)
        .maybeSingle()
    : await table
        .delete()
        .eq('id', signatureId)
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .eq('status', 'pending')
        .is('annual_report_version_id', null)
        .select('role, signer_name')
        .maybeSingle()
  if (error) throw new Error(`Failed to remove annual report signer: ${error.message}`)
  const row = data as { role: string; signer_name: string } | null
  return row ? { role: row.role, signer_name: row.signer_name } : null
}

/**
 * Mark a request as signed. Used by the (future) BankID completion handler.
 * The DB trigger blocks further edits once signed, so this is a one-way
 * transition. Only a slot the version has bound: an unbound slot belongs to
 * the roster of the next lock, and a signature never moves it to a version.
 */
export async function markSignatureSigned(
  supabase: SupabaseClient,
  companyId: string,
  requestId: string,
  options: {
    fiscalPeriodId: string
    annualReportVersionId: string
    signingMethod: SignatureRequest['signing_method']
    evidenceReference: string
    evidenceRecordedBy: string
    signedAt?: string
    bankidSignatureData?: Record<string, unknown>
    /**
     * The revisor's påteckning: the revisionsberättelse's opinion and the
     * revisionsbolag, frozen on the slot as it is signed (workflow-service
     * pateckningGate). Board slots carry none.
     */
    pateckning?: { opinion: string; firmName: string | null }
  },
): Promise<SignatureRequest> {
  const { data, error } = await supabase
    .from('arsredovisning_signature_requests')
    .update({
      status: 'signed',
      signed_at: options.signedAt ?? new Date().toISOString(),
      annual_report_version_id: options.annualReportVersionId,
      signing_method: options.signingMethod,
      evidence_reference: options.evidenceReference,
      evidence_recorded_by: options.evidenceRecordedBy,
      evidence_recorded_at: new Date().toISOString(),
      bankid_signature_data: options.bankidSignatureData ?? null,
      ...(options.pateckning
        ? { pateckning_opinion: options.pateckning.opinion, pateckning_firm_name: options.pateckning.firmName }
        : {}),
    })
    .eq('id', requestId)
    .eq('company_id', companyId)
    .eq('fiscal_period_id', options.fiscalPeriodId)
    .eq('status', 'pending')
    .eq('annual_report_version_id', options.annualReportVersionId)
    .select('*')
    .single()
  if (error || !data) {
    throw new Error(`Failed to mark signature signed: ${error?.message ?? 'unknown'}`)
  }
  return data as SignatureRequest
}
