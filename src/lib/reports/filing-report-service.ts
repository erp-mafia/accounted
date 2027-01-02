/**
 * Filing and year-end reports, one implementation behind every door: the
 * v1 report operations (lib/operations/filing-reports.ts), their MCP read
 * tools, the v1 file routes (SRU, CSV, eSKD) and, for the file builders, the
 * dashboard routes under /api/reports.
 *
 * Every function here READS. The generators are the dashboard's own
 * (lib/reports/ink2, ne-bilaga, ink3, periodisk-sammanstallning, vat-declaration,
 * kassaflodesanalys, bokslutsbilagor, behandlingshistorik, dimension-pnl);
 * nothing here recomputes a figure. What this layer adds is what the machine
 * doors need and a thrown Error cannot give: a 404 for a period that is not
 * the company's, a stable code for the wrong legal form, and the refusals
 * the dashboard answers before it builds a file.
 */
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { FilingIdentityError, orgNumberKey } from '@/lib/invariants/org-number'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import {
  generateSRUSubmission as generateInk2SruSubmission,
  getZipFilename as getInk2ZipFilename,
  Ink2SruBlockedError,
} from '@/lib/reports/ink2/sru-generator'
import type { INK2Declaration } from '@/lib/reports/ink2/types'
import { generateNEDeclaration } from '@/lib/reports/ne-bilaga/ne-engine'
import {
  generateNESRUSubmission,
  getZipFilename as getNeZipFilename,
  NESruBlockedError,
} from '@/lib/reports/ne-bilaga/sru-generator'
import type { NEDeclaration } from '@/lib/reports/ne-bilaga/types'
import { generateInk3Underlag } from '@/lib/reports/ink3/ink3-engine'
import { Ink3PeriodNotSupportedError } from '@/lib/reports/ink3/field-table'
import type { Ink3Underlag } from '@/lib/reports/ink3/types'
import { encodeISO88591 } from '@/lib/reports/sru-encoding'
import {
  generatePeriodiskSammanstallning,
  reconcilePsAgainstVatDeclaration,
  type PeriodiskSammanstallningReport,
  type PsPeriodType,
} from '@/lib/reports/periodisk-sammanstallning'
import { buildPeriodiskSammanstallningCsv, PsCsvBuildError, psFilerProblem } from '@/lib/reports/periodisk-sammanstallning-csv'
import { calculateVatDeclaration } from '@/lib/reports/vat-declaration'
import { companyVatNumber } from '@/lib/vat/vat-number'
import { buildESkdFile } from '@/lib/reports/vat-eskd-file'
import { generateKassaflodesanalysWithStatement, type KassaflodesanalysFullReport } from '@/lib/reports/kassaflodesanalys'
import { generateBokslutsbilagor } from '@/lib/reports/bokslutsbilagor'
import {
  generateBehandlingshistorik,
  resolveUserLabelsFromProfiles,
  type BehandlingshistorikCategory,
  type BehandlingshistorikReport,
} from '@/lib/reports/behandlingshistorik'
import { currentAppVersion } from '@/lib/reports/app-version'
import { generateDimensionPnl } from '@/lib/reports/dimension-pnl'
import {
  DimensionCrossNotReadyError,
  dimensionCrossAxesError,
  fetchDimensionCrossLines,
  generateDimensionCross,
} from '@/lib/reports/dimension-cross'
import { parseReportDateRange } from '@/lib/reports/date-range'
import { filesIncomeReturn, resolveCompanyEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import type { StructuredErrorRemediation } from '@/lib/errors/structured-errors'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { DimensionCrossLinesPage, DimensionCrossReport, DimensionPnlReport, VatPeriodType } from '@/types'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** A file a v1 file route streams as is. */
export interface ReportFile {
  filename: string
  contentType: string
  bytes: Uint8Array
}

export interface ReportPeriodRow {
  id: string
  name: string
  period_start: string
  period_end: string
  is_closed: boolean
}

/**
 * The fiscal period, scoped to the company. Service-role doors skip RLS, so
 * a period id from another company must answer 404 here, before any
 * generator reads with it.
 */
export async function loadReportPeriod(
  ctx: OperationContext,
  periodId: string,
): Promise<{ ok: true; period: ReportPeriodRow } | Failure> {
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed')
    .eq('id', periodId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) {
    ctx.log.error('report period lookup failed', error, { periodId })
    return { ok: false, code: 'REPORT_GENERATION_FAILED' }
  }
  if (!data) return { ok: false, code: 'FISCAL_PERIOD_NOT_FOUND', details: { period_id: periodId } }
  return { ok: true, period: data as ReportPeriodRow }
}

/** The company's legal form, read the way the INK2 and NE engines read it. */
async function companyEntityType(ctx: OperationContext) {
  const { data: settings } = await ctx.supabase
    .from('company_settings')
    .select('entity_type')
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  return resolveCompanyEntityType(ctx.supabase, ctx.companyId, settings?.entity_type)
}

/** True when the company's org number is the owner's personnummer (enskild firma). */
export async function companyUsesPersonnummer(ctx: OperationContext): Promise<boolean> {
  try {
    return usesPersonnummerAsOrgNumber(await companyEntityType(ctx))
  } catch {
    // Unknown form: mask, the conservative answer for an identifier.
    return true
  }
}

function declarationFailure(ctx: OperationContext, err: unknown, report: string): Failure {
  if (err instanceof FilingIdentityError) return { ok: false, code: err.code }
  ctx.log.error(`${report} declaration generation failed`, err as Error)
  return {
    ok: false,
    code: 'TAX_DECL_GENERATION_FAILED',
    details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
  }
}

/**
 * The two SRU files Skatteverket takes, zipped exactly as the dashboard's
 * format=sru download: INFO.SRU and BLANKETTER.SRU, ISO 8859-1 (UTF-8
 * mojibakes å/ä/ö and is rejected at upload).
 */
export async function buildSruZip(submission: { infoSru: string | null; blanketterSru: string }): Promise<Uint8Array> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  // Null only for the NE without an address (its import reads BLANKETTER.SRU alone).
  if (submission.infoSru !== null) zip.file('INFO.SRU', encodeISO88591(submission.infoSru))
  zip.file('BLANKETTER.SRU', encodeISO88591(submission.blanketterSru))
  return new Uint8Array(await zip.generateAsync({ type: 'arraybuffer' }))
}

// ─────────────────────────────────────────────────────────────────
// INK2 (aktiebolag)
// ─────────────────────────────────────────────────────────────────

export async function getInk2Declaration(
  ctx: OperationContext,
  periodId: string,
): Promise<OperationOutcome<INK2Declaration>> {
  const period = await loadReportPeriod(ctx, periodId)
  if (!period.ok) return period
  try {
    if (filesIncomeReturn(await companyEntityType(ctx)) !== 'INK2') return { ok: false, code: 'TAX_DECL_INK2_WRONG_LEGAL_FORM' }
    return { ok: true, data: await generateINK2Declaration(ctx.supabase, ctx.companyId, periodId) }
  } catch (err) {
    return declarationFailure(ctx, err, 'ink2')
  }
}

export async function getInk2SruFile(ctx: OperationContext, periodId: string): Promise<OperationOutcome<ReportFile>> {
  const declaration = await getInk2Declaration(ctx, periodId)
  if (!declaration.ok || declaration.dryRun) return declaration as Failure
  try {
    const bytes = await buildSruZip(generateInk2SruSubmission(declaration.data))
    return {
      ok: true,
      data: { filename: getInk2ZipFilename(declaration.data), contentType: 'application/zip', bytes },
    }
  } catch (err) {
    if (err instanceof Ink2SruBlockedError) {
      return { ok: false, code: 'TAX_DECL_INK2_SRU_BLOCKED', details: { reason: getUserErrorMessage(err) } }
    }
    return declarationFailure(ctx, err, 'ink2 sru')
  }
}

// ─────────────────────────────────────────────────────────────────
// NE-bilaga (enskild firma)
// ─────────────────────────────────────────────────────────────────

/**
 * A step a door adds to the NE declaration before it is answered or filed:
 * the year-end block's confirmed sida 2 figures (lib/bokslut/enskild-firma/
 * ne-sida2-confirmed.ts, neSida2Step). Passed in, so this kernel module never
 * imports the block (lib/modules/README.md).
 */
export type NeDeclarationStep = (ctx: OperationContext, periodId: string, declaration: NEDeclaration) => Promise<NEDeclaration>

export async function getNeDeclaration(
  ctx: OperationContext,
  periodId: string,
  step?: NeDeclarationStep,
): Promise<OperationOutcome<NEDeclaration>> {
  const period = await loadReportPeriod(ctx, periodId)
  if (!period.ok) return period
  try {
    if (filesIncomeReturn(await companyEntityType(ctx)) !== 'NE') return { ok: false, code: 'TAX_DECL_NE_WRONG_LEGAL_FORM' }
    const declaration = await generateNEDeclaration(ctx.supabase, ctx.companyId, periodId)
    return { ok: true, data: step ? await step(ctx, periodId, declaration) : declaration }
  } catch (err) {
    return declarationFailure(ctx, err, 'ne-bilaga')
  }
}

/** The NE SRU zip. Built from the UNMASKED declaration: the file is the filing. */
export async function getNeSruFile(
  ctx: OperationContext,
  periodId: string,
  step?: NeDeclarationStep,
): Promise<OperationOutcome<ReportFile>> {
  const declaration = await getNeDeclaration(ctx, periodId, step)
  if (!declaration.ok || declaration.dryRun) return declaration as Failure
  try {
    const bytes = await buildSruZip(generateNESRUSubmission(declaration.data))
    return {
      ok: true,
      data: { filename: getNeZipFilename(declaration.data), contentType: 'application/zip', bytes },
    }
  } catch (err) {
    if (err instanceof NESruBlockedError) {
      return { ok: false, code: 'TAX_DECL_NE_SRU_BLOCKED', details: { reason: getUserErrorMessage(err) } }
    }
    return declarationFailure(ctx, err, 'ne-bilaga sru')
  }
}

// ─────────────────────────────────────────────────────────────────
// INK3 underlag (ideell förening)
// ─────────────────────────────────────────────────────────────────

/**
 * The INK3 underlag the dashboard shows. No file: the user types the figures
 * into Skatteverket's e-tjänst (product decision on #47, path (a)).
 */
export async function getInk3Underlag(
  ctx: OperationContext,
  periodId: string,
): Promise<OperationOutcome<Ink3Underlag>> {
  const period = await loadReportPeriod(ctx, periodId)
  if (!period.ok) return period
  try {
    if (filesIncomeReturn(await companyEntityType(ctx)) !== 'INK3') return { ok: false, code: 'TAX_DECL_INK3_WRONG_LEGAL_FORM' }
    return { ok: true, data: await generateInk3Underlag(ctx.supabase, ctx.companyId, periodId) }
  } catch (err) {
    if (err instanceof Ink3PeriodNotSupportedError) {
      return {
        ok: false,
        code: 'TAX_DECL_INK3_PERIOD_NOT_SUPPORTED',
        messageSv: err.message,
        details: { beskattningsperiod: err.beskattningsperiod, supported: err.supported },
      }
    }
    return declarationFailure(ctx, err, 'ink3')
  }
}

// ─────────────────────────────────────────────────────────────────
// Periodisk sammanställning (EU sales list)
// ─────────────────────────────────────────────────────────────────

export interface PsPeriodInput {
  period_type: PsPeriodType
  year: number
  period: number
}

type ReconciledPs = Awaited<ReturnType<typeof reconcilePsAgainstVatDeclaration>>

/**
 * The report reconciled against the momsdeklaration rutor for the same
 * dates, exactly what GET /api/reports/periodisk-sammanstallning answers.
 */
export async function getPeriodiskSammanstallning(
  ctx: OperationContext,
  input: PsPeriodInput,
): Promise<OperationOutcome<ReconciledPs>> {
  try {
    const report = await generatePeriodiskSammanstallning(
      ctx.supabase, ctx.companyId, input.period_type, input.year, input.period,
    )
    return { ok: true, data: await reconcilePsAgainstVatDeclaration(ctx.supabase, ctx.companyId, report) }
  } catch (err) {
    ctx.log.error('periodisk sammanställning calculation failed', err as Error, { ...input })
    return {
      ok: false,
      code: 'PS_REPORT_GENERATION_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }
}

/**
 * The SKV 574008 CSV for upload to Skatteverket. Refused before the report is
 * built while line 2 would make the e-tjänst turn the file away (no
 * momsregistreringsnummer, a tax contact missing or outside Skatteverket's
 * limits), and refused while the report has blocking warnings, as the
 * dashboard download is.
 */
export async function getPeriodiskSammanstallningCsv(
  ctx: OperationContext,
  input: PsPeriodInput,
): Promise<OperationOutcome<ReportFile>> {
  const { data: settings } = await ctx.supabase
    .from('company_settings')
    .select('vat_number, tax_contact_name, tax_contact_phone, tax_contact_email')
    .eq('company_id', ctx.companyId)
    .single()

  let report: PeriodiskSammanstallningReport
  try {
    // Line 2 opens with the company's 12-digit momsregistreringsnummer: the
    // one on the settings, else the one its organisationsnummer gives.
    const filer = {
      vatNumber: companyVatNumber(settings?.vat_number, await readCompanyOrgNumber(ctx.supabase, ctx.companyId)) ?? '',
      contactName: settings?.tax_contact_name ?? '',
      contactPhone: settings?.tax_contact_phone ?? '',
      contactEmail: settings?.tax_contact_email ?? null,
    }
    const problem = psFilerProblem(filer)
    if (problem) {
      const code = problem.field === 'vat_number'
        ? 'PS_REPORT_MISSING_VAT_NUMBER'
        : problem.reason === 'INVALID_FILER_INFO' ? 'PS_REPORT_INVALID_FILER_INFO' : 'PS_REPORT_MISSING_FILER_INFO'
      return { ok: false, code, details: { field: problem.field }, messageSv: problem.sv, messageEn: problem.en }
    }

    report = await generatePeriodiskSammanstallning(
      ctx.supabase, ctx.companyId, input.period_type, input.year, input.period,
    )
    const csv = buildPeriodiskSammanstallningCsv(report, filer)
    return {
      ok: true,
      data: { filename: csv.filename, contentType: csv.mimeType, bytes: new Uint8Array(csv.content) },
    }
  } catch (err) {
    if (err instanceof PsCsvBuildError && err.reason === 'BLOCKING_WARNINGS') {
      // Each finding is the report's own, so the caller sees which customer
      // or verifikat to correct without reading the report as well.
      return { ok: false, code: 'PS_REPORT_CSV_BLOCKED_BY_ERRORS', details: { message: getUserErrorMessage(err), errors: err.findings } }
    }
    ctx.log.error('periodisk sammanställning CSV failed', err as Error, { ...input })
    return {
      ok: false,
      code: 'PS_REPORT_GENERATION_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }
}

// ─────────────────────────────────────────────────────────────────
// Momsdeklaration eSKD file
// ─────────────────────────────────────────────────────────────────

export interface VatPeriodInput {
  period_type: VatPeriodType
  year: number
  period: number
  /** Yearly (helårsmoms) only: the räkenskapsår whose bounds the period takes. */
  fiscal_period_id?: string
}

/**
 * The failure for a yearly `year` no recorded räkenskapsår ends in, as
 * resolvePeriodDates (lib/reports/vat-declaration.ts) refuses it: there is no
 * helårsmoms period to file or settle, so it is the caller's to change, under
 * its own code (404) with the sentence naming the räkenskapsår that exist,
 * never a failed generation. Null for any other error.
 */
export function noHelarsmomsPeriodFailure(err: unknown): Failure | null {
  const refusal = err as { code?: unknown; remediation?: StructuredErrorRemediation } | null
  if (!(err instanceof Error) || refusal?.code !== 'VAT_REPORT_FISCAL_YEAR_NOT_FOUND') return null
  return {
    ok: false,
    code: 'VAT_REPORT_FISCAL_YEAR_NOT_FOUND',
    messageSv: getUserErrorMessage(err),
    messageEn: err.message,
    ...(refusal.remediation ? { remediation: refusal.remediation } : {}),
  }
}

/**
 * The eSKDUpload (v6.0) XML the user uploads at skatteverket.se ("Deklarera
 * via fil"), computed purely from the bookkeeping. Refused without a valid
 * 10- or 12-digit org number: the header would be an "avvisande fel".
 */
export async function getVatEskdFile(
  ctx: OperationContext,
  input: VatPeriodInput,
): Promise<OperationOutcome<ReportFile>> {
  const { data: settingsRow } = await ctx.supabase
    .from('company_settings')
    .select('company_id')
    .eq('company_id', ctx.companyId)
    .single()
  if (!settingsRow) return { ok: false, code: 'VAT_ESKD_SETTINGS_MISSING' }

  // The same reading the builder writes the header with, so this door refuses
  // exactly what the builder would throw on.
  const orgNumber = await readCompanyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber || !orgNumberKey(orgNumber)) return { ok: false, code: 'VAT_ESKD_ORG_NUMBER_INVALID' }

  if (input.fiscal_period_id) {
    const period = await loadReportPeriod(ctx, input.fiscal_period_id)
    if (!period.ok) return period
  }

  try {
    const declaration = await calculateVatDeclaration(
      ctx.supabase, ctx.companyId, input.period_type, input.year, input.period,
      { fiscalPeriodId: input.fiscal_period_id },
    )
    const xml = buildESkdFile(declaration.rutor, {
      orgNumber,
      periodEnd: declaration.period.end,
    })
    return {
      ok: true,
      data: {
        filename: `momsdeklaration-${declaration.period.start}--${declaration.period.end}.xml`,
        contentType: 'application/xml; charset=ISO-8859-1',
        bytes: new Uint8Array(Buffer.from(xml, 'latin1')),
      },
    }
  } catch (err) {
    const noPeriod = noHelarsmomsPeriodFailure(err)
    if (noPeriod) return noPeriod
    ctx.log.error('eSKD file generation failed', err as Error, { ...input })
    return {
      ok: false,
      code: 'VAT_REPORT_GENERATION_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }
}

// ─────────────────────────────────────────────────────────────────
// Kassaflödesanalys, bokslutsbilagor, behandlingshistorik
// ─────────────────────────────────────────────────────────────────

export async function getKassaflodesanalys(
  ctx: OperationContext,
  periodId: string,
): Promise<OperationOutcome<KassaflodesanalysFullReport>> {
  const period = await loadReportPeriod(ctx, periodId)
  if (!period.ok) return period
  try {
    return {
      ok: true,
      data: await generateKassaflodesanalysWithStatement(ctx.supabase, ctx.companyId, periodId, { includePreviousYear: true }),
    }
  } catch (err) {
    // The tax bridge refuses a year whose tax postings it cannot split: a
    // stable code the caller can act on, not a server fault.
    if ((err as { code?: unknown })?.code === 'CASH_FLOW_TAX_ALLOCATION_REQUIRED') {
      return { ok: false, code: 'CASH_FLOW_TAX_ALLOCATION_REQUIRED' }
    }
    ctx.log.error('kassaflödesanalys generation failed', err as Error, { periodId })
    return { ok: false, code: 'REPORT_GENERATION_FAILED' }
  }
}

type BokslutsbilagorReport = NonNullable<Awaited<ReturnType<typeof generateBokslutsbilagor>>>

/**
 * The bokslutsbilagor pärm. Signer and uploader labels resolve through the
 * service-role profiles lookup restricted to the ids in the result, like the
 * dashboard; on the machine doors ctx.supabase already is that client.
 */
export async function getBokslutsbilagor(
  ctx: OperationContext,
  periodId: string,
): Promise<OperationOutcome<BokslutsbilagorReport>> {
  try {
    const report = await generateBokslutsbilagor(ctx.supabase, ctx.companyId, periodId, {
      userId: ctx.userId,
      resolveUserLabels: (ids) => resolveUserLabelsFromProfiles(ctx.supabase, ids, ctx.companyId),
      appVersion: currentAppVersion(),
    })
    if (!report) return { ok: false, code: 'FISCAL_PERIOD_NOT_FOUND', details: { period_id: periodId } }
    return { ok: true, data: report }
  } catch (err) {
    ctx.log.error('bokslutsbilagor generation failed', err as Error, { periodId })
    return { ok: false, code: 'REPORT_GENERATION_FAILED' }
  }
}

export interface BehandlingshistorikInput {
  period_id: string
  from_date?: string
  to_date?: string
  category?: BehandlingshistorikCategory
}

/**
 * Behandlingshistorik (BFL 5 kap. 11 §, BFNAR 2013:2 p. 9.16) for one fiscal
 * period, optionally narrowed to a sub-range inside it and to one category:
 * the same filters as GET /api/reports/behandlingshistorik.
 */
export async function getBehandlingshistorik(
  ctx: OperationContext,
  input: BehandlingshistorikInput,
): Promise<OperationOutcome<BehandlingshistorikReport>> {
  const period = await loadReportPeriod(ctx, input.period_id)
  if (!period.ok) return period
  if (input.from_date || input.to_date) {
    const params = new URLSearchParams()
    if (input.from_date) params.set('from_date', input.from_date)
    if (input.to_date) params.set('to_date', input.to_date)
    const parsed = parseReportDateRange(params, period.period)
    if (!parsed.ok) return { ok: false, code: 'VALIDATION_ERROR', messageSv: parsed.error }
  }
  try {
    const report = await generateBehandlingshistorik(
      ctx.supabase,
      ctx.companyId,
      {
        periodId: input.period_id,
        fromDate: input.from_date,
        toDate: input.to_date,
        categories: input.category ? [input.category] : undefined,
      },
      {
        resolveUserLabels: (ids) => resolveUserLabelsFromProfiles(ctx.supabase, ids, ctx.companyId),
        appVersion: currentAppVersion(),
        globalClient: ctx.supabase,
        keyScopes: ctx.keyScopes,
      },
    )
    if (!report) return { ok: false, code: 'FISCAL_PERIOD_NOT_FOUND', details: { period_id: input.period_id } }
    return { ok: true, data: report }
  } catch (err) {
    // Raw message stays server-side: it can carry table names / SQL.
    ctx.log.error('behandlingshistorik generation failed', err as Error, { periodId: input.period_id })
    return { ok: false, code: 'REPORT_GENERATION_FAILED' }
  }
}

// ─────────────────────────────────────────────────────────────────
// Resultat per dimension
// ─────────────────────────────────────────────────────────────────

export interface DimensionPnlInput {
  period_id: string
  /** SIE dimension number, as a string: '6' projekt (default), '1' kostnadsställe. */
  dim_no: string
  /** The resultatrapport's window inside the period; each bound defaults to the period's. */
  from_date?: string
  to_date?: string
}

export async function getDimensionPnl(
  ctx: OperationContext,
  input: DimensionPnlInput,
): Promise<OperationOutcome<DimensionPnlReport>> {
  const period = await loadReportPeriod(ctx, input.period_id)
  if (!period.ok) return period
  // The dashboard route's rules: inside the period, from not after to.
  const range = new URLSearchParams()
  if (input.from_date) range.set('from_date', input.from_date)
  if (input.to_date) range.set('to_date', input.to_date)
  const parsed = parseReportDateRange(range, period.period)
  if (!parsed.ok) return { ok: false, code: 'VALIDATION_ERROR', messageSv: parsed.error }
  try {
    const data = await generateDimensionPnl(ctx.supabase, ctx.companyId, input.period_id, input.dim_no, {
      fromDate: parsed.range.fromDate,
      toDate: parsed.range.toDate,
    })
    return { ok: true, data }
  } catch (err) {
    ctx.log.error('dimension pnl generation failed', err as Error, { ...input })
    return {
      ok: false,
      code: 'REPORT_GENERATION_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }
}

// ─────────────────────────────────────────────────────────────────
// Resultat across two dimensions (accounted#133)
// ─────────────────────────────────────────────────────────────────

export interface DimensionCrossInput {
  period_id: string
  /** The row dimension and the column dimension, SIE numbers as strings. */
  dim_a: string
  dim_b: string
  /** The measure's accounts inside 3000-8999, both or neither; default the whole result. */
  account_from?: string
  account_to?: string
  from_date?: string
  to_date?: string
}

/** The period, its window and the axes, checked as the dashboard routes check them. */
async function dimensionCrossScope(ctx: OperationContext, input: DimensionCrossInput) {
  const invalid = dimensionCrossAxesError({
    dimA: input.dim_a,
    dimB: input.dim_b,
    accountFrom: input.account_from,
    accountTo: input.account_to,
  })
  if (invalid) return { ok: false as const, failure: { ok: false as const, code: 'VALIDATION_ERROR', messageSv: invalid } }
  const period = await loadReportPeriod(ctx, input.period_id)
  if (!period.ok) return { ok: false as const, failure: period }
  const range = new URLSearchParams()
  if (input.from_date) range.set('from_date', input.from_date)
  if (input.to_date) range.set('to_date', input.to_date)
  const parsed = parseReportDateRange(range, period.period)
  if (!parsed.ok) return { ok: false as const, failure: { ok: false as const, code: 'VALIDATION_ERROR', messageSv: parsed.error } }
  return {
    ok: true as const,
    options: {
      dimA: input.dim_a,
      dimB: input.dim_b,
      accountFrom: input.account_from,
      accountTo: input.account_to,
      fromDate: parsed.range.fromDate,
      toDate: parsed.range.toDate,
    },
  }
}

function dimensionCrossFailed(ctx: OperationContext, err: unknown, input: object): Failure {
  if (err instanceof DimensionCrossNotReadyError) return { ok: false, code: 'REPORT_NOT_READY' }
  ctx.log.error('dimension cross generation failed', err as Error, { ...input })
  return {
    ok: false,
    code: 'REPORT_GENERATION_FAILED',
    details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
  }
}

export async function getDimensionCross(
  ctx: OperationContext,
  input: DimensionCrossInput,
): Promise<OperationOutcome<DimensionCrossReport>> {
  const scope = await dimensionCrossScope(ctx, input)
  if (!scope.ok) return scope.failure
  try {
    return { ok: true, data: await generateDimensionCross(ctx.supabase, ctx.companyId, input.period_id, scope.options) }
  } catch (err) {
    return dimensionCrossFailed(ctx, err, input)
  }
}

export interface DimensionCrossLinesInput extends DimensionCrossInput {
  /** The cell: a value of dim_a and of dim_b; omitted is the "(Utan dimension)" row or column. */
  code_a?: string
  code_b?: string
  after_date?: string
  after_voucher?: number
  after_line?: string
  limit?: number
}

export async function getDimensionCrossLines(
  ctx: OperationContext,
  input: DimensionCrossLinesInput,
): Promise<OperationOutcome<DimensionCrossLinesPage>> {
  const scope = await dimensionCrossScope(ctx, input)
  if (!scope.ok) return scope.failure
  const cursor = [input.after_date, input.after_voucher, input.after_line]
  if (cursor.some((v) => v !== undefined) && cursor.some((v) => v === undefined)) {
    return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'after_date, after_voucher och after_line anges tillsammans.' }
  }
  try {
    const data = await fetchDimensionCrossLines(ctx.supabase, ctx.companyId, input.period_id, {
      ...scope.options,
      codeA: input.code_a ?? null,
      codeB: input.code_b ?? null,
      after:
        input.after_date !== undefined && input.after_voucher !== undefined && input.after_line !== undefined
          ? { date: input.after_date, voucher_number: input.after_voucher, line_id: input.after_line }
          : undefined,
      limit: input.limit,
    })
    return { ok: true, data }
  } catch (err) {
    return dimensionCrossFailed(ctx, err, input)
  }
}
