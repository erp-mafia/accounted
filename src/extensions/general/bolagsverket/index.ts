import { NextResponse } from 'next/server'
import { z } from 'zod'
import { validatePersonnummer } from '@/lib/salary/personnummer-format'
import type { Extension, ExtensionContext } from '@/lib/extensions/types'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { filingReleaseEnabled } from '@/lib/env/bolagsverket-filing-release'
import { dbError } from '@/lib/errors/db-error'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import {
  BolagsverketClient,
  BolagsverketApiError,
  configFromEnv,
  isBolagsverketEnvironment,
  isFirewallRejection,
  bolagsverketErrorDetail,
} from './lib/client'
import { BolagsverketSubmissionError, MAX_HANDLING_BYTES } from './lib/submission-error'
import type { SubmitResult } from './lib/submission-service'
import { ACTIVE_SUBMISSION_STATUSES } from '@/lib/bokslut/arsredovisning/bolagsverket-submissions'
import type { BolagsverketEnvironment, HandelseMeddelande } from './types'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { isSandboxCompanyOrThrow } from '@/lib/sandbox/guard'
import type {
  ArsredovisningFilingFailure,
  BolagsverketFilingServices,
} from '@/lib/bokslut/arsredovisning/bolagsverket-filing-types'

/**
 * Bolagsverket integration: digital inlämning av årsredovisning.
 *
 * Generates iXBRL in core (lib/bokslut/ixbrl: works without this extension),
 * and adds the Bolagsverket leg: grunduppgifter prefill, kontrollera,
 * inlämning till eget utrymme, händelseprenumerationer + webhook receiver.
 *
 * Requires an avtal with Bolagsverket and an Expisoft/Steria
 * organisationscertifikat for acceptans/produktion (ANSLUTNINGSANVISNING
 * §5-6). The static test environment (BOLAGSVERKET_ENV=test) runs without a
 * certificate but needs a firewall opening (orgnr 1234567890/1234567891).
 *
 * Environment variables (certificate material is ENV-ONLY: see clientFor):
 * - BOLAGSVERKET_ENV          test | accept | prod (default test). Also acts
 *                             as the CEILING for the per-company `environment`
 *                             setting: members may select an environment at or
 *                             below it (test < accept < prod). Unset → ceiling
 *                             is 'test', so settings alone can never reach the
 *                             platform certificate's prod access.
 * - BOLAGSVERKET_CLIENT_CERT  PEM (or base64-PEM) organisationscertifikat
 * - BOLAGSVERKET_CLIENT_KEY   PEM (or base64-PEM) private key
 * - BOLAGSVERKET_CA           optional extra CA chain
 *
 * Self-hosted installs without a certificate can skip this extension entirely
 * and file manually with the downloaded .xhtml.
 */

// lib/init registers every extension for every route that emits an event or
// reads a registry (an MCP call among them), and the submission flow brings
// the iXBRL generator and its taxonomies: the largest part of what loading
// this extension would cost. Load it on the first call that needs it instead;
// concurrent callers share one import, a failed one is retried.
type SubmissionService = typeof import('./lib/submission-service')
let submissionServiceModule: Promise<SubmissionService> | null = null
function submissionService(): Promise<SubmissionService> {
  submissionServiceModule ??= import('./lib/submission-service').catch((err: unknown) => {
    submissionServiceModule = null
    throw err
  })
  return submissionServiceModule
}

/** Roles allowed to file/poll: the dispatcher itself only authenticates. */
const WRITE_ROLES = new Set(['owner', 'admin', 'member'])

const ENV_ORDER: Record<BolagsverketEnvironment, number> = { test: 0, accept: 1, prod: 2 }

/** Logger for the unauthenticated webhook path (no ExtensionContext there). */
const webhookLog = createLogger('ext:bolagsverket')

/** What a filing needs of the caller: the dashboard route's context or the MCP door's approval. */
type FilingContext = Pick<ExtensionContext, 'supabase' | 'companyId' | 'userId' | 'log'>

/**
 * Platform ceiling for the per-company environment setting. Operator-set
 * BOLAGSVERKET_ENV caps what tenants may select; unset/invalid → 'test'.
 */
function environmentCeiling(): BolagsverketEnvironment {
  const raw = process.env.BOLAGSVERKET_ENV
  return isBolagsverketEnvironment(raw) ? raw : 'test'
}

/**
 * Resolve the effective Bolagsverket environment for a company.
 *
 * The setting lives as ONE JSON blob in extension_data under extension_id
 * 'general/bolagsverket', key 'settings' (written by the generic extension
 * settings endpoint, since removed): not per-key rows under this extension's
 * dispatcher id: so read that row directly rather than via ctx.settings.
 *
 * Validation: the value must be one of test|accept|prod and must not exceed
 * the BOLAGSVERKET_ENV ceiling (a member with settings access must not be
 * able to point a hosted tenant at prod and ride the platform certificate).
 *
 * A sandbox company has none: its books are made up, so nothing is filed from
 * it and Bolagsverket is asked nothing about it.
 */
async function resolveEnvironment(ctx: Pick<ExtensionContext, 'supabase' | 'companyId'>): Promise<BolagsverketEnvironment> {
  if (await isSandboxCompanyOrThrow(ctx.supabase, ctx.companyId)) {
    throw new BolagsverketSubmissionError('SANDBOX_BLOCKED', 'A sandbox company has no Bolagsverket environment.')
  }
  const { data, error } = await ctx.supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', ctx.companyId)
    .eq('extension_id', 'general/bolagsverket')
    .eq('key', 'settings')
    .maybeSingle()
  if (error) {
    throw new Error(`Failed to resolve Bolagsverket environment: ${error.message}`)
  }
  const configured = (data?.value as { environment?: unknown } | null)?.environment
  const ceiling = environmentCeiling()
  if (configured === undefined || configured === null || configured === '') {
    return ceiling
  }
  if (!isBolagsverketEnvironment(configured)) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_INVALID_ENVIRONMENT',
      `Invalid environment setting '${String(configured)}'.`,
      { configured: String(configured), allowed: ['test', 'accept', 'prod'] },
    )
  }
  if (ENV_ORDER[configured] > ENV_ORDER[ceiling]) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_ENV_NOT_ALLOWED',
      `Environment setting '${configured}' exceeds the BOLAGSVERKET_ENV ceiling '${ceiling}'.`,
      { configured, ceiling },
    )
  }
  return configured
}

/**
 * Build a client for the company's resolved environment.
 *
 * SECURITY: certificate material is ENV-ONLY (BOLAGSVERKET_CLIENT_CERT/_KEY/
 * _CA). It must NEVER be read from extension settings: extension_data rows
 * are readable by every company member through the extension_data SELECT RLS
 * policy, which would hand the mTLS private key to any viewer.
 */
async function clientFor(ctx: Pick<ExtensionContext, 'supabase' | 'companyId'>): Promise<BolagsverketClient> {
  const environment = await resolveEnvironment(ctx)
  return new BolagsverketClient(configFromEnv({ environment }))
}

/**
 * Defense-in-depth RBAC for write endpoints. The extension dispatcher only
 * authenticates and resolves a company; it does NOT check the member's role.
 * Filing an årsredovisning is a write operation: viewer members are blocked.
 * Mirrors requireSkvWriteRole in the skatteverket extension.
 *
 * Returns null on success, a 403/500 NextResponse on failure.
 */
async function requireWriteRole(ctx: ExtensionContext): Promise<NextResponse | null> {
  const refusal = await writeRoleRefusal(ctx)
  if (!refusal) return null
  return errorResponseFromCode(refusal.code, ctx.log, {
    requestId: ctx.requestId,
    ...(refusal.reason ? { reason: refusal.reason } : {}),
  })
}

/** Why the member may not file or poll, as a registry code; null when they may. */
async function writeRoleRefusal(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId' | 'userId'>,
): Promise<{ code: 'INTERNAL_ERROR' | 'BOLAGSVERKET_FORBIDDEN'; reason?: string } | null> {
  const { data, error } = await ctx.supabase
    .from('company_members')
    .select('role')
    .eq('company_id', ctx.companyId)
    .eq('user_id', ctx.userId)
    .maybeSingle()
  if (error) {
    return { code: 'INTERNAL_ERROR', reason: `company_members role lookup failed: ${error.message}` }
  }
  if (!data?.role || !WRITE_ROLES.has(data.role as string)) {
    return { code: 'BOLAGSVERKET_FORBIDDEN' }
  }
  return null
}

/** A failure as a registry code with its reason, HTTP status and details: the route's envelope and the services' alike. */
function describeError(err: unknown): {
  code: string
  reason: string
  status?: number
  details?: Record<string, unknown>
} {
  if (err instanceof BolagsverketSubmissionError) {
    return { code: err.code, reason: err.message, details: err.details }
  }
  if (err instanceof BolagsverketApiError) {
    if (isFirewallRejection(err.body)) {
      return { code: 'BOLAGSVERKET_CALL_BLOCKED', reason: err.message }
    }
    return {
      code: 'BOLAGSVERKET_API_ERROR',
      reason: err.message,
      status: err.status >= 400 && err.status < 600 ? err.status : 502,
      details: { upstream_message: err.message, upstream_status: err.status },
    }
  }
  const message = err instanceof Error ? err.message : 'Okänt fel'
  return { code: 'INTERNAL_ERROR', reason: message, details: { message } }
}

function apiErrorResponse(err: unknown, ctx: ExtensionContext): NextResponse {
  // The envelope carries the message alone. What Bolagsverket answered, a
  // firewall page's support ID included, is only in the log.
  if (err instanceof BolagsverketApiError) {
    ctx.log.warn('a call to Bolagsverket failed', { companyId: ctx.companyId, ...bolagsverketErrorDetail(err) })
  }
  const { code, reason, status, details } = describeError(err)
  return errorResponseFromCode(code, ctx.log, {
    requestId: ctx.requestId,
    reason,
    ...(status !== undefined ? { status } : {}),
    details,
  })
}

const PersonnummerSchema = z
  .string()
  .regex(/^\d{12}$/, 'Personnummer ska normaliseras till 12 siffror')
  // validatePersonnummer allows birth years up to 2100; a signatory is born
  // no later than this year.
  .refine(
    (value) =>
      validatePersonnummer(value).valid && Number(value.slice(0, 4)) <= stockholmYearMonth().year,
    'Ogiltigt personnummer',
  )
  .refine((value) => {
    const year = Number(value.slice(0, 4))
    const month = Number(value.slice(4, 6))
    const day = Number(value.slice(6, 8))
    const date = new Date(Date.UTC(year, month - 1, day))
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    )
  }, 'Ogiltigt födelsedatum')

const SubmitSchema = z.object({
  fiscal_period_id: z.string().uuid(),
  annual_report_version_id: z.string().uuid(),
  avsandare_pnr: PersonnummerSchema,
  undertecknare: z.object({
    pnr: PersonnummerSchema,
    fornamn: z.string().min(1).max(100),
    efternamn: z.string().min(1).max(100),
    roll: z.string().min(1).max(100),
    epost: z.string().email(),
  }),
  kvittens_epost: z.array(z.string().email()).max(5).optional(),
  // notifieringEpostadresser (API 2.1): the revisor, told that a
  // revisionsberättelse is expected when the årsredovisning is kompletteras.
  notifiering_epost: z.array(z.string().email().min(6).max(250)).max(5).optional(),
  accepted_avtalstext_andrad: z.string().optional(),
  ignore_warnings: z.boolean().optional(),
})

/**
 * The revisionsberättelse as its own handling (API 2.1). `fil` is the
 * revisor's iXBRL file, base64 (the API's Handling.fil format); the revisor
 * is the undertecknare who signs it at Bolagsverket.
 */
const RevisionsberattelseSchema = z.object({
  fiscal_period_id: z.string().uuid(),
  avsandare_pnr: PersonnummerSchema,
  undertecknare: z.object({
    pnr: PersonnummerSchema,
    fornamn: z.string().min(1).max(100),
    efternamn: z.string().min(1).max(100),
    epost: z.string().email(),
  }),
  // base64 of at most MAX_HANDLING_BYTES bytes.
  fil: z
    .string()
    .min(1)
    .max(Math.ceil(MAX_HANDLING_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Filen ska vara base64-kodad'),
  kvittens_epost: z.array(z.string().email()).max(5).optional(),
  notifiering_epost: z.array(z.string().email().min(6).max(250)).max(5).optional(),
  accepted_avtalstext_andrad: z.string().optional(),
  ignore_warnings: z.boolean().optional(),
})

function validationResponse(err: unknown, ctx: ExtensionContext): NextResponse {
  const message =
    err instanceof z.ZodError ? err.issues.map((issue) => issue.message).join('; ') : 'Ogiltig begäran'
  return errorResponseFromCode('VALIDATION_ERROR', ctx.log, {
    requestId: ctx.requestId,
    reason: message,
    details: { message },
  })
}

function appUrlOrNull(): string | null {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? ''
  return /^https?:\/\//.test(appUrl) ? appUrl : null
}

type SubmitBody = z.infer<typeof SubmitSchema>

/**
 * Why a filing may not start, before its input is read: the release switch
 * and the member's write role. The route answers the same refusals.
 */
async function filingRefusal(ctx: FilingContext): Promise<{ code: string; reason?: string } | null> {
  if (!filingReleaseEnabled()) return { code: 'BOLAGSVERKET_NOT_RELEASED' }
  return writeRoleRefusal(ctx)
}

/**
 * File a validated submission with Bolagsverket: the POST /submissions route
 * and the MCP door's approval (services.fileArsredovisning) both come here,
 * so the install's URL, the environment ceiling and submitArsredovisning,
 * with every check it makes, are one filing path.
 */
async function submitParsedArsredovisning(ctx: FilingContext, parsed: SubmitBody): Promise<SubmitResult> {
  // The webhook subscription registers this URL with Bolagsverket: a
  // missing/relative base would register a broken endpoint externally.
  const appUrl = appUrlOrNull()
  if (!appUrl) {
    throw new BolagsverketSubmissionError(
      'BOLAGSVERKET_CONFIG_MISSING',
      'NEXT_PUBLIC_APP_URL is missing or not an absolute URL',
      { missing: 'NEXT_PUBLIC_APP_URL' },
    )
  }
  const client = await clientFor(ctx)
  const { submitArsredovisning } = await submissionService()
  return submitArsredovisning(
    { supabase: ctx.supabase, client, appUrl, log: ctx.log },
    {
      companyId: ctx.companyId,
      userId: ctx.userId,
      fiscalPeriodId: parsed.fiscal_period_id,
      annualReportVersionId: parsed.annual_report_version_id,
      avsandarePnr: parsed.avsandare_pnr,
      undertecknare: parsed.undertecknare,
      kvittensEpost: parsed.kvittens_epost,
      notifieringEpost: parsed.notifiering_epost,
      acceptedAvtalstextAndrad: parsed.accepted_avtalstext_andrad,
      ignoreWarnings: parsed.ignore_warnings,
    },
  )
}

/**
 * Bolagsverket marks idnummer as a technical correlation value that must not
 * be shown to end users: kept in the server-side filing record for webhook
 * matching, left out of every answer.
 */
function publicSubmitResult(result: SubmitResult) {
  if (result.outcome === 'uploaded' || result.outcome === 'state_unknown') {
    const { idnummer: _idnummer, ...publicResult } = result
    return publicResult
  }
  return result
}

/** Logger for the services: the MCP door's approval has no ExtensionContext. */
const servicesLog = createLogger('ext:bolagsverket')

function filingFailure(described: { code: string; reason?: string; status?: number; details?: Record<string, unknown> }): ArsredovisningFilingFailure {
  const entry = getErrorEntry(described.code)
  return {
    ok: false,
    code: described.code,
    http_status: described.status ?? entry?.httpStatus ?? 500,
    error: entry?.message_sv ?? described.reason ?? described.code,
    ...(described.details ? { details: described.details } : {}),
  }
}

/**
 * The filing door other than the dashboard's form: the MCP door stages a
 * filing (gnubok_file_arsredovisning, lib/bokslut/arsredovisning/
 * bolagsverket-filing.ts) and a person's approval files it. Core reaches
 * these through the registry; both run the route's own path.
 */
const filingServices: BolagsverketFilingServices = {
  // The staging dry run: every local check the filing makes, in the route's
  // order, and the environment it would go to. Nothing is sent. The checks
  // before filing run on the document as it would be sent, the årsstämma
  // recorded since the lock included, so a stämma recorded wrong is refused
  // here, not after Bolagsverket's token call at the approval.
  previewArsredovisningFiling: async (supabase, userId, companyId, input) => {
    const ctx: FilingContext = { supabase: supabase as FilingContext['supabase'], userId, companyId, log: servicesLog }
    try {
      const refusal = await filingRefusal(ctx)
      if (refusal) return filingFailure(refusal)
      if (!appUrlOrNull()) {
        return filingFailure({ code: 'BOLAGSVERKET_CONFIG_MISSING', details: { missing: 'NEXT_PUBLIC_APP_URL' } })
      }
      const environment = await resolveEnvironment(ctx)
      const params = {
        companyId,
        fiscalPeriodId: input.fiscal_period_id,
        annualReportVersionId: input.annual_report_version_id,
      }
      const { checkArsredovisningFilable, checkFilingPreflight, loadVersionSignatureEvidence } = await submissionService()
      const { versionRow } = await checkArsredovisningFilable(ctx.supabase, params)
      const signatures = await loadVersionSignatureEvidence(ctx.supabase, params)
      await checkFilingPreflight(ctx.supabase, params, versionRow, signatures)
      return { ok: true, data: { environment } }
    } catch (err) {
      return filingFailure(describeError(err))
    }
  },
  // The approval: the body the route takes, through the same gate and path.
  fileArsredovisning: async (supabase, userId, companyId, body) => {
    const ctx: FilingContext = { supabase: supabase as FilingContext['supabase'], userId, companyId, log: servicesLog }
    try {
      const refusal = await filingRefusal(ctx)
      if (refusal) return filingFailure(refusal)
      const parsed = SubmitSchema.safeParse(body)
      if (!parsed.success) {
        return filingFailure({
          code: 'VALIDATION_ERROR',
          details: { message: parsed.error.issues.map((issue) => issue.message).join('; ') },
        })
      }
      const result = await submitParsedArsredovisning(ctx, parsed.data)
      return { ok: true, data: publicSubmitResult(result) }
    } catch (err) {
      servicesLog.error('bolagsverket submission failed', err, { companyId, ...bolagsverketErrorDetail(err) })
      return filingFailure(describeError(err))
    }
  },
}

const PollSchema = z.object({
  fromtidpunkt: z.string().optional(),
})

/**
 * Fetch the händelser Bolagsverket kept for the company (~1 year, GUIDE
 * §5.4.4), in case webhook deliveries were missed, and apply them to its
 * filings. Bolagsverket keeps only the händelser a subscription asked for,
 * so while a filing of the company's is still open with it, a company without
 * one (its creation after the upload failed) gets it here first, through the
 * path the upload uses, and one that has run out is renewed. With nothing
 * open, Bolagsverket is asked for no subscription. Answers how many were
 * applied; throws when they could not be read.
 */
async function pollHandelser(
  ctx: ExtensionContext,
  client: BolagsverketClient,
  orgnr: string,
  fromtidpunkt: string | undefined,
): Promise<number> {
  const { data: sub, error: subError } = await ctx.supabase
    .from('bolagsverket_subscriptions')
    .select('url, expires_at')
    .eq('company_id', ctx.companyId)
    .eq('orgnr', orgnr)
    .eq('environment', client.environment)
    .maybeSingle()
  // Not "none": the refresh would say that it had asked Bolagsverket.
  if (subError) throw dbError(subError, 'Could not read the Bolagsverket subscription')
  // Bolagsverket drops a subscription after six months: while a filing
  // is open, one that has run out is renewed like a missing one.
  const subscription = sub as { url: string; expires_at: string | null } | null
  let subscriptionUrl =
    subscription && !(subscription.expires_at && Date.parse(subscription.expires_at) <= Date.now())
      ? subscription.url
      : null
  if (!subscriptionUrl) {
    const { data: openRows, error: openError } = await ctx.supabase
      .from('arsredovisning_submissions')
      .select('id')
      .eq('company_id', ctx.companyId)
      .eq('environment', client.environment)
      .in('status', [...ACTIVE_SUBMISSION_STATUSES])
      .limit(1)
    if (openError) {
      if (!subscription) throw dbError(openError, 'Could not tell whether a filing is open with Bolagsverket')
      ctx.log.warn('could not tell whether a filing is open with Bolagsverket: asking for no subscription', {
        companyId: ctx.companyId,
        dbError: openError.message,
      })
    }
    const open = !openError && ((openRows as Array<{ id: string }> | null) ?? []).length > 0
    if (open) {
      const appUrl = appUrlOrNull()
      if (!appUrl && !subscription) {
        throw new BolagsverketSubmissionError(
          'BOLAGSVERKET_CONFIG_MISSING',
          'NEXT_PUBLIC_APP_URL is missing or not an absolute URL',
          { missing: 'NEXT_PUBLIC_APP_URL' },
        )
      }
      if (appUrl) {
        try {
          const { ensureSubscription } = await submissionService()
          subscriptionUrl = (
            await ensureSubscription({ supabase: ctx.supabase, client, appUrl, log: ctx.log }, ctx.companyId, ctx.userId, orgnr)
          ).url
        } catch (err) {
          // A run-out subscription that could not be renewed is polled as it
          // stands; a missing one leaves nothing to poll with.
          if (!subscription) throw err
          ctx.log.warn('could not renew the Bolagsverket subscription: polling with the stored one', {
            companyId: ctx.companyId,
            ...bolagsverketErrorDetail(err),
          })
        }
      }
    }
    subscriptionUrl ??= subscription?.url ?? null
    // Nothing open and nothing subscribed: nothing for Bolagsverket to report.
    if (!subscriptionUrl) return 0
  }
  const svar = await client.hamtaHandelser({
    url: subscriptionUrl,
    orgnr: [orgnr],
    ...(fromtidpunkt ? { fromtidpunkt } : {}),
  })
  // In the order Bolagsverket numbered them (nr, per company), so a
  // registrerad listed before its inkommen still lands last.
  const meddelanden = [...(svar.meddelanden ?? [])].sort((a, b) => a.nr - b.nr)
  const { applyHandelse } = await submissionService()
  for (const message of meddelanden) {
    await applyHandelse(ctx.supabase, message, [ctx.companyId], ctx.log, [client.environment])
  }
  return meddelanden.length
}

export const bolagsverketExtension: Extension = {
  id: 'bolagsverket',
  name: 'Bolagsverket: digital årsredovisning',
  version: '1.0.0',
  services: { ...filingServices },
  apiRoutes: [
    {
      method: 'GET',
      path: '/status',
      handler: async (_request, ctx) => {
        try {
          const environment = await resolveEnvironment(ctx)
          const config = configFromEnv()
          return NextResponse.json({
            data: {
              environment,
              environment_ceiling: environmentCeiling(),
              // Certificate material is env-only; settings can never carry it.
              has_certificate: Boolean(config.clientCertPem && config.clientKeyPem),
              filing_enabled: filingReleaseEnabled(),
            },
          })
        } catch (err) {
          return apiErrorResponse(err, ctx)
        }
      },
    },
    {
      method: 'GET',
      path: '/grunduppgifter',
      handler: async (_request, ctx) => {
        try {
          const client = await clientFor(ctx)
          const { getOrgnr } = await submissionService()
          const orgnr = await getOrgnr(ctx.supabase, ctx.companyId)
          const data = await client.getGrunduppgifter(orgnr)
          return NextResponse.json({ data })
        } catch (err) {
          return apiErrorResponse(err, ctx)
        }
      },
    },
    {
      method: 'GET',
      path: '/arendestatus',
      handler: async (_request, ctx) => {
        try {
          const client = await clientFor(ctx)
          const { getOrgnr } = await submissionService()
          const orgnr = await getOrgnr(ctx.supabase, ctx.companyId)
          const data = await client.getArendestatus(orgnr)
          return NextResponse.json({ data })
        } catch (err) {
          return apiErrorResponse(err, ctx)
        }
      },
    },
    {
      method: 'GET',
      path: '/submissions',
      handler: async (request, ctx) => {
        const url = new URL(request.url)
        const fiscalPeriodId = url.searchParams.get('fiscal_period_id')
        // A sending whose request was cut off reads as unknown, never as a
        // filing still on its way.
        const { settleStaleSending } = await submissionService()
        await settleStaleSending(ctx.supabase, ctx.companyId, ctx.log)
        let query = ctx.supabase
          .from('arsredovisning_submissions')
          .select(
            'id, fiscal_period_id, annual_report_version_id, handling_typ, taxonomy_version, entry_point, environment, status, archive_status, undertecknare_namn, undertecknare_epost, sha256_checksumma, kontrollsumma, bolagsverket_url, kontrollera_utfall, error_message, uploaded_at, registered_at, created_at, updated_at',
          )
          .eq('company_id', ctx.companyId)
          .order('created_at', { ascending: false })
          .limit(50)
        if (fiscalPeriodId) query = query.eq('fiscal_period_id', fiscalPeriodId)
        const { data, error } = await query
        if (error) {
          return errorResponseFromCode('INTERNAL_ERROR', ctx.log, {
            requestId: ctx.requestId,
            reason: `submissions list failed: ${error.message}`,
          })
        }
        return NextResponse.json({ data })
      },
    },
    {
      method: 'POST',
      path: '/submissions',
      handler: async (request, ctx) => {
        if (!filingReleaseEnabled()) {
          return errorResponseFromCode('BOLAGSVERKET_NOT_RELEASED', ctx.log, {
            requestId: ctx.requestId,
          })
        }
        const forbidden = await requireWriteRole(ctx)
        if (forbidden) return forbidden
        let parsed: SubmitBody
        try {
          parsed = SubmitSchema.parse(await request.json())
        } catch (err) {
          const message =
            err instanceof z.ZodError ? err.issues.map((issue) => issue.message).join('; ') : 'Ogiltig begäran'
          return errorResponseFromCode('VALIDATION_ERROR', ctx.log, {
            requestId: ctx.requestId,
            reason: message,
            details: { message },
          })
        }
        try {
          const result = await submitParsedArsredovisning(ctx, parsed)
          return NextResponse.json({ data: publicSubmitResult(result) })
        } catch (err) {
          ctx.log.error('bolagsverket submission failed', err)
          return apiErrorResponse(err, ctx)
        }
      },
    },
    {
      // The revisionsberättelse after an årsredovisning filed kompletteras.
      method: 'POST',
      path: '/revisionsberattelse',
      handler: async (request, ctx) => {
        if (!filingReleaseEnabled()) {
          return errorResponseFromCode('BOLAGSVERKET_NOT_RELEASED', ctx.log, {
            requestId: ctx.requestId,
          })
        }
        const forbidden = await requireWriteRole(ctx)
        if (forbidden) return forbidden
        let parsed: z.infer<typeof RevisionsberattelseSchema>
        try {
          parsed = RevisionsberattelseSchema.parse(await request.json())
        } catch (err) {
          return validationResponse(err, ctx)
        }
        const appUrl = appUrlOrNull()
        if (!appUrl) {
          return errorResponseFromCode('BOLAGSVERKET_CONFIG_MISSING', ctx.log, {
            requestId: ctx.requestId,
            reason: 'NEXT_PUBLIC_APP_URL is missing or not an absolute URL',
            details: { missing: 'NEXT_PUBLIC_APP_URL' },
          })
        }
        try {
          const client = await clientFor(ctx)
          const { submitRevisionsberattelse } = await submissionService()
          const result = await submitRevisionsberattelse(
            { supabase: ctx.supabase, client, appUrl, log: ctx.log },
            {
              companyId: ctx.companyId,
              userId: ctx.userId,
              fiscalPeriodId: parsed.fiscal_period_id,
              avsandarePnr: parsed.avsandare_pnr,
              undertecknare: parsed.undertecknare,
              xhtml: Buffer.from(parsed.fil, 'base64').toString('utf8'),
              kvittensEpost: parsed.kvittens_epost,
              notifieringEpost: parsed.notifiering_epost,
              acceptedAvtalstextAndrad: parsed.accepted_avtalstext_andrad,
              ignoreWarnings: parsed.ignore_warnings,
            },
          )
          // idnummer is a technical correlation value: never shown to users.
          if (result.outcome === 'uploaded' || result.outcome === 'state_unknown') {
            const { idnummer: _idnummer, ...publicResult } = result
            return NextResponse.json({ data: publicResult })
          }
          return NextResponse.json({ data: result })
        } catch (err) {
          ctx.log.error('bolagsverket revisionsberattelse submission failed', err)
          return apiErrorResponse(err, ctx)
        }
      },
    },
    {
      // Webhook receiver for händelsemeddelanden (GUIDE §5.4.5 + Appendix D).
      // skipAuth: Bolagsverket authenticates with the `auth` header we set at
      // subscription time; validated against bolagsverket_subscriptions.
      method: 'POST',
      path: '/webhook',
      skipAuth: true,
      handler: async (request) => {
        let message: HandelseMeddelande
        try {
          message = (await request.json()) as HandelseMeddelande
        } catch {
          // Not JSON: refused as such, before anything is read or written.
          return NextResponse.json({ ok: false, reason: 'invalid json' }, { status: 400 })
        }
        const serviceClient = createServiceClientNoCookies()
        const { handleWebhook } = await submissionService()
        try {
          const result = await handleWebhook(
            serviceClient,
            message,
            request.headers.get('auth'),
            webhookLog,
          )
          return NextResponse.json(result.body, { status: result.status })
        } catch (err) {
          return errorResponse(err, webhookLog)
        }
      },
    },
    {
      // The status refresh: two reads of Bolagsverket that do not need each
      // other. The händelser of the company's subscription (pollHandelser)
      // move its filings; its latest ärende (GUIDE §5.2.2) needs no
      // subscription and names no document, so it moves nothing and is
      // answered as it is. What Bolagsverket refuses of one, such as the
      // subscription, never hides the other.
      method: 'POST',
      path: '/poll-events',
      handler: async (request, ctx) => {
        const forbidden = await requireWriteRole(ctx)
        if (forbidden) return forbidden
        let parsed: z.infer<typeof PollSchema>
        try {
          parsed = PollSchema.parse(await request.json().catch(() => ({})))
        } catch {
          parsed = {}
        }
        try {
          const { getOrgnr, settleStaleSending } = await submissionService()
          await settleStaleSending(ctx.supabase, ctx.companyId, ctx.log)
          const client = await clientFor(ctx)
          const orgnr = await getOrgnr(ctx.supabase, ctx.companyId)
          const [handelser, arendestatus] = await Promise.allSettled([
            pollHandelser(ctx, client, orgnr, parsed.fromtidpunkt),
            client.getArendestatus(orgnr),
          ])
          if (handelser.status === 'rejected') {
            ctx.log.warn('could not read the händelser from Bolagsverket', {
              companyId: ctx.companyId,
              ...bolagsverketErrorDetail(handelser.reason),
            })
            // Passed over only when Bolagsverket failed and the ärendestatus
            // was read: a failure of our own is the route's error, as ever.
            if (!(handelser.reason instanceof BolagsverketApiError) || arendestatus.status === 'rejected') throw handelser.reason
          }
          if (arendestatus.status === 'rejected') {
            ctx.log.warn('could not read the ärendestatus from Bolagsverket', {
              companyId: ctx.companyId,
              ...bolagsverketErrorDetail(arendestatus.reason),
            })
          }
          return NextResponse.json({
            data: {
              applied: handelser.status === 'fulfilled' ? handelser.value : 0,
              handelser_read: handelser.status === 'fulfilled',
              arendestatus: arendestatus.status === 'fulfilled' ? arendestatus.value : null,
            },
          })
        } catch (err) {
          return apiErrorResponse(err, ctx)
        }
      },
    },
  ],
}

export default bolagsverketExtension
