/**
 * A räkenskapsår's årsredovisning and INK2 files as links an agent hands to
 * the user, never the bytes:
 *
 *   - rendered on the click, by the session routes the årsredovisning page
 *     downloads through (file-service.ts behind them): the PDF of the live
 *     draft, the PDF and the iXBRL of a version, and the INK2 SRU files
 *     (GET /api/reports/ink2?format=sru). app_url only: there is no stored
 *     copy to sign a link to.
 *   - stored copies in the documents bucket: the signed PDF a completed
 *     BankID signing request sealed for a version (lib/signing/seal.ts), and
 *     the exact XHTML Bolagsverket received (arsredovisning_submissions,
 *     archived before the upload). app_url is the document's own session
 *     route; download_url is a one-hour signed link for a client that
 *     fetches the bytes itself. On a deployment that knows its origin the
 *     link is the storage proxy's and its token travels in download_headers
 *     (CASA 2.1.1). A self-host without NEXT_PUBLIC_APP_URL has no origin to
 *     proxy through, so there download_url is Supabase's own signed URL with
 *     the token in it and no headers, as every MCP file link answers there
 *     (extensions/general/mcp-server/file-links.ts).
 *
 * The BankID evidence package (bevispaket) is not listed: it carries every
 * signer's full personnummer, and the company keeps it in its archive.
 *
 * arsredovisning_submissions is core schema, written by the bolagsverket
 * extension: it is read whether or not the extension is loaded. Read-only;
 * signing a storage link writes nothing.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { EntityType } from '@/types'
import { appLink, documentAppLink } from '@/lib/api/app-link'
import { preparesArsredovisning, resolveCompanyEntityType, usesInk2 } from '@/lib/company/entity-type'
import { signDocumentObject } from '@/lib/core/documents/storage-key'
import { toSameOriginStorageRequest } from '@/lib/core/documents/storage-proxy'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { AnnualReportVersionSummary } from './compliance-types'
import { SIGNING_STATUSES } from './signature-pages'

export const ARSREDOVISNING_FILE_KINDS = [
  'pdf_draft',
  'pdf_version',
  'ixbrl_version',
  'signed_pdf',
  'filed_ixbrl',
  'ink2_sru',
] as const
export type ArsredovisningFileKind = (typeof ARSREDOVISNING_FILE_KINDS)[number]

export interface ArsredovisningFileLink {
  kind: ArsredovisningFileKind
  label: string
  annual_report_version_id: string | null
  version_number: number | null
  /** The stored copy's name; null for a file rendered on the click (the route names it). */
  file_name: string | null
  content_type: string
  app_url: string
  /** The stored copy (document_attachments.id); null for a rendered file. */
  document_id: string | null
  download_url: string | null
  download_headers: Record<string, string>
  expires_at: string | null
}

export interface ArsredovisningFiles {
  fiscal_period_id: string
  period: { start: string; end: string }
  files: ArsredovisningFileLink[]
  download_note: string | null
}

type VersionStatus = AnnualReportVersionSummary['status']

interface VersionRow {
  id: string
  version_number: number
  status: VersionStatus
  /** Set exactly when the version holds an iXBRL document (version-service.ts). */
  entry_point: string | null
}

interface SignedCopyRow {
  annual_report_version_id: string
  signed_document_id: string
}

interface FiledCopyRow {
  annual_report_version_id: string | null
  handling_typ: string | null
  environment: string
  uploaded_at: string
  dokument_id: string
}

interface StoredDocument {
  id: string
  storage_path: string
  file_name: string
  mime_type: string | null
}

/** One hour, as gnubok_audit_package and the rot/rut file: long enough to save the file. */
const SIGNED_URL_TTL_SECONDS = 3600

const STATUS_WORDS: Record<VersionStatus, string> = {
  draft: 'saved draft',
  ready_for_signature: 'locked for signing',
  signed: 'signed',
  filed: 'filed',
  registered: 'registered',
  superseded: 'superseded',
}

const HANDLING_WORDS: Record<string, string> = {
  arsredovisning_komplett: 'Årsredovisning',
  arsredovisning_kompletteras: 'Årsredovisning (revisionsberättelse to follow)',
  revisionsberattelse: 'Revisionsberättelse',
}

const DOWNLOAD_NOTE =
  'Give the user app_url: it opens or downloads the file in their browser when they are signed in to Accounted with this company active. ' +
  'download_url with download_headers is for a client that fetches the bytes itself, until expires_at; it does not open as a link in a browser.'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

function periodRoute(fiscalPeriodId: string, file: 'pdf' | 'ixbrl', query: Record<string, string>): string {
  const search = new URLSearchParams(query).toString()
  return `/api/bookkeeping/fiscal-periods/${encodeURIComponent(fiscalPeriodId)}/arsredovisning/${file}${search ? `?${search}` : ''}`
}

function rendered(
  kind: ArsredovisningFileKind,
  label: string,
  contentType: string,
  path: string,
  version: VersionRow | null,
): ArsredovisningFileLink {
  return {
    kind,
    label,
    annual_report_version_id: version?.id ?? null,
    version_number: version?.version_number ?? null,
    file_name: null,
    content_type: contentType,
    app_url: appLink(path),
    document_id: null,
    download_url: null,
    download_headers: {},
    expires_at: null,
  }
}

async function loadPeriod(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string) {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', companyId)
    .eq('id', fiscalPeriodId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load fiscal period: ${error.message}`)
  return (data as { period_start: string; period_end: string } | null) ?? null
}

async function loadVersions(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string): Promise<VersionRow[]> {
  const { data, error } = await supabase
    .from('annual_report_versions')
    .select('id, version_number, status, entry_point')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .order('version_number', { ascending: false })
  if (error) throw new Error(`Failed to list annual report versions: ${error.message}`)
  return (data ?? []) as VersionRow[]
}

async function loadSignedCopies(supabase: SupabaseClient, companyId: string, versionIds: string[]): Promise<SignedCopyRow[]> {
  if (versionIds.length === 0) return []
  // Only a completed request holds a signed copy: the table's CHECK keeps
  // signed_document_id NULL in every other status (migration 20261025200000).
  const { data, error } = await supabase
    .from('signing_requests')
    .select('annual_report_version_id, signed_document_id')
    .eq('company_id', companyId)
    .in('annual_report_version_id', versionIds)
    .not('signed_document_id', 'is', null)
    .order('completed_at', { ascending: false })
  if (error) throw new Error(`Failed to load signing requests: ${error.message}`)
  return (data ?? []) as SignedCopyRow[]
}

/**
 * The filings Bolagsverket received: the file archived, uploaded and given
 * an idnummer, the rule a version's filed status is held to (migration
 * 20260721160000). The file is archived before the upload, so an attempt
 * whose upload failed or whose outcome is unknown keeps a stored copy that
 * never reached Bolagsverket: it is not listed.
 */
async function loadFiledCopies(supabase: SupabaseClient, companyId: string, fiscalPeriodId: string): Promise<FiledCopyRow[]> {
  const { data, error } = await supabase
    .from('arsredovisning_submissions')
    .select('annual_report_version_id, handling_typ, environment, uploaded_at, dokument_id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('archive_status', 'stored')
    .not('dokument_id', 'is', null)
    .not('uploaded_at', 'is', null)
    .not('idnummer', 'is', null)
    .order('created_at', { ascending: false })
  if (error) throw new Error(`Failed to load Bolagsverket submissions: ${error.message}`)
  return (data ?? []) as FiledCopyRow[]
}

async function loadDocuments(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<Map<string, StoredDocument>> {
  if (ids.length === 0) return new Map()
  const { data, error } = await supabase
    .from('document_attachments')
    .select('id, storage_path, file_name, mime_type')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw new Error(`Failed to load documents: ${error.message}`)
  return new Map(((data ?? []) as StoredDocument[]).map((doc) => [doc.id, doc]))
}

/**
 * The company's legal form, read as the INK2 SRU download reads it
 * (filing-report-service.ts): whether it prepares an årsredovisning (the
 * draft PDF) and files INK2 (the SRU files).
 */
async function loadLegalForm(supabase: SupabaseClient, companyId: string): Promise<EntityType> {
  const { data: settings, error } = await supabase
    .from('company_settings')
    .select('entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load company settings: ${error.message}`)
  return resolveCompanyEntityType(supabase, companyId, (settings as { entity_type?: unknown } | null)?.entity_type)
}

/**
 * A stored copy with its links. A link that cannot be signed leaves the entry
 * with app_url alone: the user still opens it in the app.
 */
async function stored(
  ctx: Pick<OperationContext, 'supabase' | 'companyId' | 'log'>,
  kind: ArsredovisningFileKind,
  label: string,
  fallbackContentType: string,
  doc: StoredDocument,
  version: VersionRow | null,
): Promise<ArsredovisningFileLink> {
  const { data: signed, error } = await signDocumentObject(ctx.supabase, doc.storage_path, ctx.companyId, SIGNED_URL_TTL_SECONDS)
  if (error || !signed) ctx.log.warn('arsredovisning file link: could not sign the stored copy', { documentId: doc.id, error: error?.message })
  const file = signed && !error ? toSameOriginStorageRequest(signed.signedUrl) : null
  return {
    kind,
    label,
    annual_report_version_id: version?.id ?? null,
    version_number: version?.version_number ?? null,
    file_name: doc.file_name,
    content_type: doc.mime_type || fallbackContentType,
    app_url: documentAppLink(doc.id),
    document_id: doc.id,
    download_url: file?.url ?? null,
    download_headers: file?.headers ?? {},
    expires_at: file ? new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString() : null,
  }
}

function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

export async function getArsredovisningFileLinks(
  ctx: Pick<OperationContext, 'supabase' | 'companyId' | 'log'>,
  fiscalPeriodId: string,
  annualReportVersionId?: string,
): Promise<OperationOutcome<ArsredovisningFiles>> {
  const { supabase, companyId } = ctx
  try {
    const period = await loadPeriod(supabase, companyId, fiscalPeriodId)
    if (!period) return { ok: false, code: 'PERIOD_NOT_FOUND' }

    // The legal form decides the period-wide files only; a version exists
    // only where the form prepares an årsredovisning.
    const [versions, filed, form] = await Promise.all([
      loadVersions(supabase, companyId, fiscalPeriodId),
      loadFiledCopies(supabase, companyId, fiscalPeriodId),
      annualReportVersionId ? Promise.resolve(null) : loadLegalForm(supabase, companyId),
    ])

    let selected: VersionRow[]
    if (annualReportVersionId) {
      const version = versions.find((row) => row.id === annualReportVersionId)
      if (!version) return { ok: false, code: 'NOT_FOUND', details: { annual_report_version_id: annualReportVersionId } }
      selected = [version]
    } else {
      // Without an id: the versions locked for signing and after. A saved
      // draft or a superseded version only when asked for by id.
      selected = versions.filter((row) => SIGNING_STATUSES.has(row.status))
    }
    // Every version, so a filing names its version after a later one
    // superseded it.
    const byId = new Map(versions.map((row) => [row.id, row]))

    const signedCopies = await loadSignedCopies(supabase, companyId, selected.map((row) => row.id))
    // A request for a version names only that version's filings; the
    // revisionsberättelse, filed on its own, comes with the whole period.
    const filedCopies = filed.filter((row) =>
      annualReportVersionId ? row.annual_report_version_id === annualReportVersionId : true,
    )
    const documents = await loadDocuments(supabase, companyId, [
      ...signedCopies.map((row) => row.signed_document_id),
      ...filedCopies.map((row) => row.dokument_id),
    ])

    const files: ArsredovisningFileLink[] = []
    if (form && preparesArsredovisning(form)) {
      files.push(rendered('pdf_draft', 'Årsredovisning, draft from the books as they are now (PDF)', 'application/pdf', periodRoute(fiscalPeriodId, 'pdf', {}), null))
    }
    for (const version of selected) {
      const name = `Årsredovisning version ${version.version_number} (${STATUS_WORDS[version.status]})`
      files.push(
        rendered('pdf_version', `${name}, PDF`, 'application/pdf', periodRoute(fiscalPeriodId, 'pdf', { version: version.id }), version),
      )
      if (version.entry_point) {
        files.push(
          rendered(
            'ixbrl_version',
            `${name}, iXBRL (XHTML) as generated for digital filing`,
            'application/xhtml+xml',
            periodRoute(fiscalPeriodId, 'ixbrl', { version: version.id, download: '1' }),
            version,
          ),
        )
      }
      for (const copy of signedCopies.filter((row) => row.annual_report_version_id === version.id)) {
        const doc = documents.get(copy.signed_document_id)
        if (!doc) continue
        files.push(
          await stored(ctx, 'signed_pdf', `${name}, signed with BankID: the signed PDF with its signature page`, 'application/pdf', doc, version),
        )
      }
    }
    for (const copy of filedCopies) {
      const doc = documents.get(copy.dokument_id)
      if (!doc) continue
      const what = HANDLING_WORDS[copy.handling_typ ?? ''] ?? 'Årsredovisning'
      const where = copy.environment === 'prod' ? 'Bolagsverket' : `Bolagsverket's ${copy.environment} environment`
      // The Swedish calendar day: 00:30 in Stockholm is still the day before in UTC.
      const when = todayIsoStockholm(new Date(copy.uploaded_at))
      const version = copy.annual_report_version_id ? (byId.get(copy.annual_report_version_id) ?? null) : null
      files.push(await stored(ctx, 'filed_ixbrl', `${what} as uploaded to ${where} on ${when}: the exact file`, 'application/xhtml+xml', doc, version))
    }
    if (form && usesInk2(form)) {
      files.push(
        rendered(
          'ink2_sru',
          'INK2 SRU files (INFO.SRU and BLANKETTER.SRU, zipped) for upload in Skatteverket\'s filöverföring',
          'application/zip',
          `/api/reports/ink2?${new URLSearchParams({ period_id: fiscalPeriodId, format: 'sru' }).toString()}`,
          null,
        ),
      )
    }

    const needsHeaders = files.some((file) => Object.keys(file.download_headers).length > 0)
    return {
      ok: true,
      data: {
        fiscal_period_id: fiscalPeriodId,
        period: { start: period.period_start, end: period.period_end },
        files,
        download_note: needsHeaders ? DOWNLOAD_NOTE : null,
      },
    }
  } catch (error) {
    return failed(error)
  }
}
