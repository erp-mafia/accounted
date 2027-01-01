import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  AnnualReportVersionValidationSnapshot,
  AnnualReportVersionSummary,
  CanonicalAnnualReport,
} from './compliance-types'
import { getEntryPoint } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import type { IxbrlArsredovisningInput } from '@/lib/bokslut/ixbrl/types'
import { dbError, type DatabaseError } from '@/lib/errors/db-error'
import { splitPersonName } from '@/lib/invariants/person-name'
import { validateStatementIntegrity } from './completeness'

export function hasStatementIntegrityErrors(model: CanonicalAnnualReport): boolean {
  return validateStatementIntegrity(model.report, model.ixbrl).length > 0
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stableValue(child)]),
    )
  }
  return value
}

export function annualReportContentHash(model: CanonicalAnnualReport): string {
  const reportForSigning = {
    ...model.report,
    signatures: model.report.signatures.map((signature) => ({
      role: signature.role,
      name: signature.name,
      signed_at: null,
    })),
  }
  const ixbrlForSigning = model.ixbrl
    ? {
        ...model.ixbrl,
        underskrifter: {
          ...model.ixbrl.underskrifter,
          dateringsdatum: null,
          signers: model.ixbrl.underskrifter.signers.map((signer) => ({
            ...signer,
            signedDate: null,
          })),
        },
        faststallelseintyg: {
          ...model.ixbrl.faststallelseintyg,
          genereratDatum: null,
        },
      }
    : null
  const content = {
    schema_version: model.schema_version,
    company_id: model.company_id,
    fiscal_period_id: model.fiscal_period_id,
    entity_type: model.entity_type,
    report: reportForSigning,
    profile: model.profile,
    disclosures: model.disclosures,
    ixbrl: ixbrlForSigning,
  }
  return createHash('sha256').update(JSON.stringify(stableValue(content))).digest('hex')
}

/**
 * The fastställelseintyg's signer as a version froze it. Versions locked
 * before splitPersonName read the company register's order took the last word
 * as the surname: "Lindqvist, Karl Erik" froze as "Lindqvist, Karl" and
 * "Erik". The intyg is given after the board has signed (version-ixbrl.ts),
 * so the name is put right when it is read and no new version has to be
 * signed; the stored version and its content hash stay as they are. Names
 * frozen without a comma are left alone.
 */
export function certificateSignerName(
  intyg: Pick<IxbrlArsredovisningInput['faststallelseintyg'], 'signerFirstName' | 'signerLastName'>,
): { signerFirstName: string; signerLastName: string } {
  const { signerFirstName, signerLastName } = intyg
  // "Berg Holm,Karl" froze as "Berg" and "Holm,Karl": the comma can be in either field.
  if (!signerFirstName.includes(',') && !signerLastName.includes(',')) return { signerFirstName, signerLastName }
  // A name without a space filled both fields.
  const frozen = signerFirstName === signerLastName ? signerFirstName : `${signerFirstName} ${signerLastName}`
  const { first, last } = splitPersonName(frozen)
  return { signerFirstName: first, signerLastName: last }
}

export async function listAnnualReportVersions(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<AnnualReportVersionSummary[]> {
  const { data, error } = await supabase
    .from('annual_report_versions')
    .select(
      'id, version_number, status, framework, content_hash, taxonomy_version, entry_point, finalized_at, created_at, ixbrl_data, validation_summary',
    )
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .order('version_number', { ascending: false })
  if (error) throw new Error(`Failed to list annual report versions: ${error.message}`)
  return (data ?? []).map((row) => {
    const version = row as AnnualReportVersionSummary & {
      ixbrl_data?: CanonicalAnnualReport['ixbrl']
      validation_summary?: AnnualReportVersionValidationSnapshot
    }
    const signer = version.ixbrl_data?.faststallelseintyg
    const signerName = signer ? certificateSignerName(signer) : null
    return {
      id: version.id,
      version_number: version.version_number,
      status: version.status,
      framework: version.framework,
      content_hash: version.content_hash,
      taxonomy_version: version.taxonomy_version,
      entry_point: version.entry_point,
      finalized_at: version.finalized_at,
      created_at: version.created_at,
      digital_filing_eligible:
        version.validation_summary?.digital_filing_eligible === true,
      certificate_signer: signer && signerName
        ? {
            first_name: signerName.signerFirstName,
            last_name: signerName.signerLastName,
            role: signer.signerRole,
          }
        : null,
    }
  })
}

export async function getAnnualReportVersion(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  versionId: string,
): Promise<{
  summary: AnnualReportVersionSummary
  report_data: CanonicalAnnualReport['report']
  ixbrl_data: CanonicalAnnualReport['ixbrl']
  validation_summary: AnnualReportVersionValidationSnapshot
} | null> {
  const { data, error } = await supabase
    .from('annual_report_versions')
    .select(
      'id, version_number, status, framework, content_hash, taxonomy_version, entry_point, finalized_at, created_at, report_data, ixbrl_data, validation_summary',
    )
    .eq('id', versionId)
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load annual report version: ${error.message}`)
  if (!data) return null
  const row = data as AnnualReportVersionSummary & {
    report_data: CanonicalAnnualReport['report']
    ixbrl_data: CanonicalAnnualReport['ixbrl']
    validation_summary: AnnualReportVersionValidationSnapshot
  }
  return {
    summary: row,
    report_data: row.report_data,
    ixbrl_data: row.ixbrl_data,
    validation_summary: row.validation_summary,
  }
}

/**
 * What the lock's refusals mean, as the codes every door already answers.
 * The refusals are the RAISEs of create_annual_report_version_with_signatures
 * and the functions it runs (create_annual_report_version,
 * prepare_annual_report_signature_slots: migrations 20260721160000 and
 * 20261019182200), matched on their own words. The checks before the call
 * (completeness at the signing stage, a confirmed roster with a signer) see
 * each of these first; the database still refuses when the roster changes
 * between that read and the lock, and the person then reads why instead of a
 * plain "Något gick fel". A server validation snapshot the database finds
 * incomplete is the server's own payload, not the person's report: its 23514
 * reads as INTERNAL_ERROR below, not as blocking checks with none listed.
 */
const LOCK_REFUSALS: ReadonlyArray<{ pattern: RegExp; code: string }> = [
  { pattern: /^Annual report signer roster must be confirmed against the current company representatives$/, code: 'ARSREDOVISNING_INCOMPLETE' },
  { pattern: /^Annual report version requires at least one signer slot$/, code: 'ARSREDOVISNING_INCOMPLETE' },
  { pattern: /^Annual report version is not ready for signatures$/, code: 'ARSREDOVISNING_VERSION_NOT_SIGNABLE' },
]

/**
 * The lock's other refusals by SQLSTATE. The server builds every argument, so
 * a 42501 (the trusted service role, or the acting user) is its own
 * misconfiguration and a 23514 a payload of its own that does not hold: never
 * the caller's input (VALIDATION_ERROR) or permission (FORBIDDEN). Any other
 * SQLSTATE stays on the error, so a timeout still reads as transient.
 */
const LOCK_REFUSAL_BY_SQLSTATE: ReadonlyMap<string, string> = new Map([
  ['42501', 'DB_PERMISSION_DENIED'],
  ['23514', 'INTERNAL_ERROR'],
])

function versionWriteError(error: { message?: string | null; code?: string | null } | null): DatabaseError {
  if (!error) return new Error('Failed to create annual report version: unknown')
  const wrapped = dbError(error, 'Failed to create annual report version')
  const message = error.message?.trim() ?? ''
  const code =
    LOCK_REFUSALS.find(({ pattern }) => pattern.test(message))?.code ??
    (error.code ? LOCK_REFUSAL_BY_SQLSTATE.get(error.code) : undefined)
  if (code) wrapped.code = code
  return wrapped
}

export async function createAnnualReportVersion(
  supabase: SupabaseClient,
  userId: string,
  model: CanonicalAnnualReport,
  finalize: boolean,
): Promise<AnnualReportVersionSummary> {
  if (hasStatementIntegrityErrors(model)) {
    throw new Error('Annual report has inconsistent financial statements and cannot be versioned')
  }
  if (finalize && !model.validation.ok) {
    throw new Error('Annual report has blocking validation errors and cannot be finalized')
  }
  const hash = annualReportContentHash(model)
  const entryPoint = model.ixbrl?.entryPointId ?? null
  const taxonomyVersion = entryPoint ? getEntryPoint(entryPoint).taxonomyVersion : null
  const rpcName = finalize
    ? 'create_annual_report_version_with_signatures'
    : 'create_annual_report_version'
  const { data, error } = await supabase.rpc(rpcName, {
    p_company_id: model.company_id,
    p_fiscal_period_id: model.fiscal_period_id,
    p_schema_version: model.schema_version,
    p_framework: model.report.accounting_framework,
    p_status: finalize ? 'ready_for_signature' : 'draft',
    p_report_data: model.report,
    p_ixbrl_data: model.ixbrl,
    p_content_hash: hash,
    p_taxonomy_version: taxonomyVersion,
    p_entry_point: entryPoint,
    p_validation_summary: {
      ...model.validation,
      digital_filing_eligible: model.eligibility.digital_filing_eligible,
      digital_issues: model.eligibility.digital_issues,
      profile: model.profile,
      disclosures: model.disclosures,
      eligibility: model.eligibility,
    } satisfies AnnualReportVersionValidationSnapshot,
    p_user_id: userId,
  })
  if (error || !data) throw versionWriteError(error)
  const row = Array.isArray(data) ? data[0] : data
  const version = row as AnnualReportVersionSummary
  return version
}
