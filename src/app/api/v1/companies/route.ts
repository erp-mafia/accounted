/**
 * GET /api/v1/companies: list companies the calling API key can access.
 *
 * The API key is bound to a user; that user may be a member of multiple
 * companies (consultant-style). This endpoint returns every company the user
 * has a non-archived membership for, in stable created_at order.
 *
 * Used by 3rd-party integrations to discover which company IDs to scope
 * subsequent calls to.
 */

import { z } from 'zod'
import { paginated, created } from '@/lib/api/v1/response'
import {
  encodeDefaultCursor,
  parsePaginationParams,
  decodeDefaultCursor,
  PaginationQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope, dataEnvelope } from '@/lib/api/v1/registry'
import { claimV1IdempotencyKey, v1RequestHash, withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import type { IdempotencyClaim } from '@/lib/api/idempotency'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { createCompanyCore } from '@/lib/company/create-company'
import { defaultTeamForNewCompany } from '@/lib/company/default-team'
import { CompanySetupSchema, planCompanySetup } from '@/lib/company/onboarding-input'
import { EntityTypeSchema } from '@/lib/api/schemas'

const Company = z.object({
  id: z.string().uuid(),
  name: z.string(),
  org_number: z.string().nullable(),
  entity_type: z.string(),
  role: z.enum(['owner', 'admin', 'member', 'viewer', 'invoicer', 'attester']),
  created_at: z.string(),
})

const CompaniesListResponse = listEnvelope(Company)

registerEndpoint({
  operation: 'companies.list',
  method: 'GET',
  path: '/api/v1/companies',
  summary: 'List companies the API key can access.',
  description:
    'Returns every non-archived company the API key user is a member of, together with their role. ' +
    'Use the returned `id` as `{companyId}` in subsequent endpoints.',
  useWhen:
    'You need to discover which company IDs an API key has access to before calling company-scoped endpoints.',
  doNotUseFor:
    'Reading one company\'s settings: GET /api/v1/companies/{companyId}/settings. There is no single-company GET: this list already carries each company\'s name, org number, form and role.',
  pitfalls: [
    'Multi-company keys (e.g. consultants) will see >1 result. Always pass the correct companyId in subsequent paths.',
    'Archived companies are excluded; if a company disappears the user has been removed from it or it was archived.',
  ],
  example: {
    response: {
      data: [
        {
          id: '8fd5b1f4-…',
          name: 'Acme AB',
          org_number: '556677-8899',
          entity_type: 'aktiebolag',
          role: 'owner',
          created_at: '2025-01-04T08:00:00Z',
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'companies:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: z.object({ ...PaginationQueryShape }) },
  response: { success: CompaniesListResponse },
})

const CreatedCompany = z.object({
  id: z.string().uuid(),
  name: z.string(),
  entity_type: EntityTypeSchema,
  org_number: z.string().nullable(),
  vat_registered: z.boolean(),
  moms_period: z.enum(['monthly', 'quarterly', 'yearly']).nullable(),
  accounting_method: z.enum(['accrual', 'cash']),
  fiscal_period: z.object({ start_date: z.string(), end_date: z.string(), name: z.string() }),
  team_id: z.string().uuid().nullable(),
})

registerEndpoint({
  operation: 'companies.create',
  method: 'POST',
  path: '/api/v1/companies',
  summary: 'Create a company and set it up for bookkeeping.',
  description:
    'Creates a new company owned by the API key user (or attached to one of their teams) and sets it up in one call: ' +
    'owner membership, BAS chart of accounts for the company form, compliance settings, the first fiscal period and the ' +
    'automatic tax deadlines. A 30-day trial with every paid capability starts immediately. ' +
    'Intended for partner platforms provisioning client companies (byrå/vertical SaaS) and for agents onboarding a user.',
  useWhen:
    'A platform or agent needs to provision a company that does not exist in Accounted yet. The caller becomes its owner. Members and invitations have no API: the owner invites people in the app under Settings > Users (/settings/members).',
  doNotUseFor:
    'Companies that already exist (list them with GET /api/v1/companies), or changing settings on an existing company (PATCH /api/v1/companies/{companyId}/settings).',
  pitfalls: [
    'A VAT-registered company MUST send moms_period (monthly / quarterly / yearly); the request is refused otherwise, because a missing period silently produces zero VAT deadlines.',
    'Bookkeeping duty under BFL starts when the company exists with a fiscal period: do not create companies to try things out. Use a test-mode key (dry run) for that.',
    'Enskild firma always runs on the calendar year; fiscal_year_start_month is ignored for it.',
    'first_fiscal_year is only for a company in its first year (BFL 3 kap.: up to 18 months). Omit it for an established company.',
    'Send an Idempotency-Key. With one, a retry with the same key and body returns the company the first call created (200, Idempotent-Replayed: true), never a second one; the same key with another body answers 409 IDEMPOTENCY_KEY_REUSE. Keep the key for the whole provisioning attempt (24 h). The header is optional for compatibility: without it, a retry after a network failure creates a second company.',
    'org_number is required for a VAT-registered company (the invoice momsregistreringsnummer derives from it), and f_skatt must be stated explicitly: F-skatt approval is never assumed.',
    'accounting_method may be omitted: it then defaults by form (aktiebolag accrual, enskild firma cash) and the response shows the resolved value. The cash default is only legal when turnover normally stays under 3 MSEK (BFL 4 kap 4 §): send accrual explicitly for a larger enskild firma.',
    'ideell_forening, ekonomisk_forening and bostadsrattsforening are rolled out per installation behind the server-side flags NEXT_PUBLIC_IDEELL_FORENING_ENABLED, NEXT_PUBLIC_EKONOMISK_FORENING_ENABLED and NEXT_PUBLIC_BOSTADSRATTSFORENING_ENABLED. Until the flag is on, a request with that entity_type is refused with VALIDATION_ERROR on entity_type; enskild_firma and aktiebolag are always creatable.',
  ],
  example: {
    request: {
      name: 'Acme AB',
      entity_type: 'aktiebolag',
      org_number: '5566778899',
      vat_registered: true,
      moms_period: 'quarterly',
      accounting_method: 'accrual',
      f_skatt: true,
    },
    response: {
      data: {
        id: '8fd5b1f4-…',
        name: 'Acme AB',
        entity_type: 'aktiebolag',
        org_number: '5566778899',
        vat_registered: true,
        moms_period: 'quarterly',
        accounting_method: 'accrual',
        fiscal_period: { start_date: '2026-01-01', end_date: '2026-12-31', name: 'Räkenskapsår 2026' },
        team_id: null,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'companies:write',
  risk: 'medium',
  idempotent: false,
  reversible: false,
  dryRunSupported: true,
  request: { body: CompanySetupSchema },
  response: { success: dataEnvelope(CreatedCompany), errorCodes: ['VALIDATION_ERROR', 'FORBIDDEN', 'IDEMPOTENCY_KEY_REUSE', 'INTERNAL_ERROR'] },
})

export const POST = withApiV1('companies.create', async (request, ctx) => {
  const rawBodyResult = await readV1JsonBody(request, ctx)
  if (!rawBodyResult.ok) return rawBodyResult.response
  const rawBody = rawBodyResult.body

  const parsed = CompanySetupSchema.safeParse(rawBody)
  if (!parsed.success) return v1ValidationError(ctx, parsed.error)
  const setup = parsed.data

  const plan = planCompanySetup(setup)
  if (!plan.ok) {
    return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { field: 'first_fiscal_year', message: plan.error },
    })
  }

  // Team: explicit, else the caller's personal team (defaultTeamForNewCompany,
  // WL-08). create_company_for_user re-checks membership (and byrå role) in
  // the DB. A failed read refuses the request, the dry run included: a
  // company created on it would have no team. Read after the Idempotency-Key
  // claim, as the MCP door does, so a replay never depends on it.
  const readTeam = async (): Promise<{ teamId: string | null } | { refused: Response }> => {
    if (setup.team_id) return { teamId: setup.team_id }
    try {
      return { teamId: await defaultTeamForNewCompany(ctx.supabase, ctx.userId) }
    } catch (err) {
      ctx.log.error('companies.create: personal team lookup failed', err as Error)
      return {
        refused: await v1ErrorResponseFromCode('INTERNAL_ERROR', ctx.log, {
          requestId: ctx.requestId,
          details: { message: 'The personal team could not be read, so this request created nothing.' },
        }),
      }
    }
  }

  const shape = (id: string, teamId: string | null) => ({
    id,
    name: setup.name,
    entity_type: setup.entity_type,
    org_number: (plan.input.settings.org_number as string | null) ?? null,
    vat_registered: setup.vat_registered,
    moms_period: setup.vat_registered ? setup.moms_period ?? null : null,
    accounting_method: plan.resolved.accountingMethod,
    fiscal_period: {
      start_date: plan.fiscalPeriod.startDate,
      end_date: plan.fiscalPeriod.endDate,
      name: plan.fiscalPeriod.name,
    },
    team_id: teamId,
  })

  if (ctx.dryRun) {
    const previewTeam = await readTeam()
    if ('refused' in previewTeam) return previewTeam.refused
    return dryRunPreview(shape('00000000-0000-4000-8000-000000000000', previewTeam.teamId), {
      requestId: ctx.requestId,
      log: ctx.log,
    })
  }

  // Idempotency-Key. The wrapper's claim is keyed by the URL :companyId,
  // which this route does not have, so it claims here instead: per
  // (user, key) under the company_create scope, completed under the company
  // the first call created. The key is optional for compatibility (the route
  // documented it as ignored until 2026-10-15): with it a retry, or a repeat
  // sent while the first call still runs (409 IDEMPOTENCY_KEY_IN_PROGRESS),
  // can never create a second company; without it nothing is claimed or
  // cached. A dry run returned above and is never cached.
  const idempotencyKey = ctx.idempotencyKey ?? null
  let claim: IdempotencyClaim | null = null
  if (idempotencyKey) {
    const claimed = await claimV1IdempotencyKey(
      ctx.supabase,
      {
        userId: ctx.userId,
        companyId: null,
        scope: 'company_create',
        key: idempotencyKey,
        requestHash: v1RequestHash(request, rawBody, false),
      },
      ctx,
    )
    if ('response' in claimed) return claimed.response
    claim = claimed.claim
  }

  const team = await readTeam()
  if ('refused' in team) {
    // Nothing was created: give the key back, so a retry runs again.
    await claim?.release()
    return team.refused
  }

  let result: Awaited<ReturnType<typeof createCompanyCore>>
  try {
    result = await createCompanyCore(ctx.supabase, plan.input, () =>
      ctx.supabase.rpc('create_company_for_user', {
        p_user_id: ctx.userId,
        p_name: setup.name,
        p_entity_type: setup.entity_type,
        p_team_id: team.teamId,
      }),
    )
  } catch (err) {
    // A failure is never cached: a retry with the same key runs again.
    await claim?.release()
    throw err
  }

  if (result.error !== undefined) {
    await claim?.release()
    if (result.error === 'org_number_invalid') {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'org_number', message: 'Invalid organisationsnummer.' },
      })
    }
    ctx.log.error('companies.create failed', { reason: result.error })
    return v1ErrorResponseFromCode('INTERNAL_ERROR', ctx.log, {
      requestId: ctx.requestId,
      details: { message: result.error },
    })
  }

  const response = created(shape(result.companyId, team.teamId), { requestId: ctx.requestId })
  // Best-effort like the wrapper's cache: the company exists either way, and
  // a failed write only weakens a later retry (logged inside).
  await claim?.complete('success', (await response.clone().json()) as Record<string, unknown>, {
    companyId: result.companyId,
  })
  return response
}, { requireIdempotencyKey: false, handlerIdempotency: true })

export const GET = withApiV1('companies.list', async (request, ctx) => {
  const url = new URL(request.url)
  const { limit, cursor } = parsePaginationParams(url)
  const decoded = decodeDefaultCursor(cursor)

  // Authorization boundary: the query below filters by `user_id = ctx.userId`
  // BEFORE the cursor's keyset is applied, so a tampered cursor can only
  // reorder rows the caller is already entitled to see. Cursors are not
  // signed; that's intentional. See PR #450 review for the trade-off.
  //
  // Keyset pagination uses (joined_at ASC, id ASC) on `company_members`. Two
  // memberships sharing a `joined_at` (bulk-imported, concurrent registrations)
  // are disambiguated by the `company_members.id` tiebreaker so rows on a page
  // boundary are never skipped or duplicated.

  // We over-fetch by one to determine whether a next page exists.
  let query = ctx.supabase
    .from('company_members')
    .select(
      `
        id,
        role,
        joined_at,
        companies:company_id (
          id,
          name,
          org_number,
          entity_type,
          archived_at,
          created_at
        )
      `,
    )
    .eq('user_id', ctx.userId)
    .is('companies.archived_at', null)
    .order('joined_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(limit + 1)

  if (decoded) {
    // Compound keyset: joined_at > cursor.ts OR (joined_at = cursor.ts AND id > cursor.id).
    // `.or()` takes a comma-separated PostgREST filter string.
    query = query.or(
      `joined_at.gt.${decoded.ts},and(joined_at.eq.${decoded.ts},id.gt.${decoded.id})`,
    )
  }

  // Per-key company allowlist (api_key_companies): a restricted key lists
  // only the companies it was issued for. Membership still bounds the query
  // above; the allowlist only narrows it.
  if (ctx.allowedCompanyIds) {
    query = query.in('company_id', ctx.allowedCompanyIds)
  }

  const { data, error } = await query

  if (error) {
    return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
  }

  type CompanyRow = {
    id: string
    name: string
    org_number: string | null
    entity_type: string
    archived_at: string | null
    created_at: string
  }

  type Row = {
    // `company_members.id`: the membership row's own UUID, used as the
    // cursor's secondary key. Not exposed in the response.
    id: string
    role: 'owner' | 'admin' | 'member' | 'viewer' | 'invoicer' | 'attester'
    joined_at: string
    // PostgREST returns the joined company as either an object (one-to-one FK
    // resolution) or an array. Accept both: Supabase's auto-typing chooses
    // the array shape, but actual responses for a single-row FK are objects.
    companies: CompanyRow | CompanyRow[] | null
  }

  const rows = ((data ?? []) as unknown) as Row[]
  const trimmed = rows.slice(0, limit)
  const hasMore = rows.length > limit

  const pickCompany = (r: Row): CompanyRow | null => {
    if (!r.companies) return null
    return Array.isArray(r.companies) ? (r.companies[0] ?? null) : r.companies
  }

  // Defense in depth: PostgREST's `.is('companies.archived_at', null)` is
  // expected to filter out archived companies before the row reaches us.
  // If a `company_members` row arrives without an associated company object,
  // the join filter behaved differently than expected: drop the row AND
  // surface it as a warn so we notice silent data-integrity regressions.
  // The display name the owner edits in Inställningar lives on
  // company_settings; companies.name is the onboarding snapshot and goes stale
  // on a rename. Same source as the MCP gnubok_list_companies and briefing
  // (feedback seq 592092). Best-effort: a failed read keeps companies.name.
  const displayNames = new Map<string, string>()
  const companyIds = trimmed.map((r) => pickCompany(r)?.id).filter((id): id is string => !!id)
  if (companyIds.length > 0) {
    const { data: settingsRows, error: settingsError } = await ctx.supabase
      .from('company_settings')
      .select('company_id, company_name')
      .in('company_id', companyIds)
    if (settingsError) {
      ctx.log.warn('companies.list: display-name lookup failed', { error: settingsError.message })
    }
    for (const row of (settingsRows ?? []) as { company_id: string; company_name: string | null }[]) {
      if (row.company_name) displayNames.set(row.company_id, row.company_name)
    }
  }

  let droppedNulls = 0
  const companies = trimmed
    .map((r) => {
      const c = pickCompany(r)
      if (!c) {
        droppedNulls += 1
        return null
      }
      return {
        id: c.id,
        name: displayNames.get(c.id) ?? c.name,
        org_number: c.org_number,
        entity_type: c.entity_type,
        role: r.role,
        created_at: c.created_at,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)

  if (droppedNulls > 0) {
    ctx.log.warn('companies.list: dropped rows with null company join', { droppedNulls })
  }

  // Cursor encodes the LAST row's `(joined_at, company_members.id)`: always
  // present, no null-guard needed. Independent of whether the joined company
  // dropped out of the response shape.
  const last = trimmed[trimmed.length - 1]
  const nextCursor = hasMore && last
    ? encodeDefaultCursor({ id: last.id, created_at: last.joined_at })
    : null

  return paginated(companies, {
    requestId: ctx.requestId,
    nextCursor: nextCursor ?? undefined,
  })
})
