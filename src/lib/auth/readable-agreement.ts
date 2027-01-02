/**
 * Who reads an employment agreement: it says what an employee is paid.
 *
 * A key reads and changes one with payroll:read, as it reads the employees
 * and the payroll runs. Every other agreement is the company's own business
 * and takes the scope of the door alone.
 *
 * In the archive (documents:read) an agreement is what a document says, and
 * whoever reads the archive reads that document: there only one registered by
 * hand, with no document behind it, takes payroll:read.
 *
 * The kind can be changed. What was recorded about an agreement while it was
 * an employment agreement is about somebody's pay after that too, so a fact
 * goes by what the agreement is and by what it was.
 *
 * No key scopes means a person in the app, or the app's own chat, which runs
 * as the person: nothing is cut.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ManualAgreementKind } from '@/lib/commitments/types'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readsPayroll } from './scope-catalog'

type KeyScopes = readonly string[] | null | undefined

/** The kind of agreement that is about somebody's pay. */
export const EMPLOYMENT = 'employment' satisfies ManualAgreementKind

/** May a caller with these scopes read or change an agreement of this kind? */
export function readsAgreement(keyScopes: KeyScopes, kind: unknown): boolean {
  return kind !== EMPLOYMENT || readsPayroll(keyScopes)
}

/** May a caller with these scopes read this agreement in the archive? */
export function readsArchivedAgreement(keyScopes: KeyScopes, agreement: { kind: unknown; source_document_id: unknown }): boolean {
  return Boolean(agreement.source_document_id) || readsAgreement(keyScopes, agreement.kind)
}

/** readsArchivedAgreement for a caller without payroll:read, as the filter of a read that takes the first few. */
export const ARCHIVED_WITHOUT_PAYROLL = `kind.neq.${EMPLOYMENT},source_document_id.not.is.null`

/**
 * The agreements registered by hand that were employment agreements until
 * somebody changed their kind or removed them, by the log of their changes;
 * among `ids` when they are given.
 */
export async function formerEmploymentAgreements(supabase: SupabaseClient, companyId: string, ids?: readonly string[]): Promise<Set<string>> {
  const changes = await fetchAllRows<{ record_id: string }>(({ from, to }) => {
    const logged = supabase.from('audit_log').select('id, record_id').eq('company_id', companyId).eq('table_name', 'agreements').eq('old_state->>kind', EMPLOYMENT)
    return (ids ? logged.in('record_id', [...ids]) : logged).order('created_at').order('id').range(from, to)
  })
  return new Set(changes.map((change) => change.record_id))
}

/** What decides who reads the facts recorded about these agreements: one that was an employment agreement counts as one. */
export async function agreementsOnRecord(
  supabase: SupabaseClient,
  companyId: string,
  ids: readonly string[],
): Promise<Map<string, { kind: string | null; source_document_id: string | null }>> {
  const [{ data, error }, former] = await Promise.all([
    supabase.from('agreements').select('id, kind, source_document_id').eq('company_id', companyId).in('id', [...ids]),
    formerEmploymentAgreements(supabase, companyId, ids),
  ])
  if (error) throw dbError(error)
  const rows = new Map(((data ?? []) as Array<{ id: string; kind: string; source_document_id: string | null }>).map((row) => [row.id, row]))
  return new Map(
    ids.map((id) => [id, { kind: former.has(id) ? EMPLOYMENT : (rows.get(id)?.kind ?? null), source_document_id: rows.get(id)?.source_document_id ?? null }]),
  )
}

/** Those of these agreements whose facts a caller with these scopes does not read in the archive. */
export async function withheldInArchive(supabase: SupabaseClient, companyId: string, keyScopes: KeyScopes, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0 || readsPayroll(keyScopes)) return new Set()
  const recorded = await agreementsOnRecord(supabase, companyId, ids)
  return new Set(ids.filter((id) => !readsArchivedAgreement(keyScopes, recorded.get(id)!)))
}

/** The refusal of a call about an employment agreement, at every door. */
export const AGREEMENT_TAKES_PAYROLL_READ = {
  ok: false as const,
  code: 'INSUFFICIENT_SCOPE',
  details: { required_scope: 'payroll:read' },
  messageSv: 'Ett anställningsavtal säger vad en anställd får betalt: nyckeln behöver payroll:read för att läsa eller ändra det.',
  messageEn: 'An employment agreement says what an employee is paid: the key needs payroll:read to read or change it.',
}
