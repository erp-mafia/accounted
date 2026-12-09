/**
 * GET /api/v1/app-manifest: what the Accounted phone app shows the calling
 * person, company by company.
 *
 * A person-level door like GET /api/v1/companies: every company the key
 * reaches (live memberships in non-archived companies, narrowed by the key's
 * company allowlist), each with the person's role and the app tiles open
 * there (lib/navigation/mobile-tiles.ts). Any valid key may call it (scope
 * 'authenticated'), so an invoicing-only person, whose key cannot hold
 * companies:read, gets their companies too. A company appears only when at
 * least one tile is open in it. Its profile (name, org number, legal form) is
 * what GET /api/v1/companies answers under companies:read, so the manifest
 * returns it only to a key holding that scope; an enskild firma's org number
 * is its owner's personnummer.
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { decodeDefaultCursor, encodeDefaultCursor } from '@/lib/api/v1/pagination'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { companyWriteRefusal, withApiV1 } from '@/lib/api/v1/with-api-v1'
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import { v1ErrorResponse } from '@/lib/api/v1/errors'
import { embeddedCompanyName } from '@/lib/company/company-access'
import { getMultiUserState, isMembershipDormant } from '@/lib/entitlements/multi-user'
import type { MobileTile } from '@/lib/navigation/mobile-tiles'

/**
 * The tile rules and the menu gates they read, loaded when the route answers.
 * Both reach the menu definitions (components/dashboard/nav-v3.ts), which
 * import the icon components; the scripts that load every v1 route for the
 * endpoint registry (the OpenAPI document, the api skill generator) run
 * under plain Node and cannot resolve those.
 */
async function loadTileRules() {
  const [{ loadNavGateContext }, tiles] = await Promise.all([
    import('@/lib/agent/ask/ui-map'),
    import('@/lib/navigation/mobile-tiles'),
  ])
  return { loadNavGateContext, ...tiles }
}

/**
 * Companies per page. Each company's tiles need its menu gates (a handful of
 * reads), so the page is smaller than the v1 default.
 */
const DEFAULT_PAGE = 25
const MAX_PAGE = 25

const Tile = z.discriminatedUnion('id', [
  z.object({ id: z.literal('capture') }),
  z.object({ id: z.literal('inbox') }),
  z.object({ id: z.literal('invoices'), can_create: z.boolean(), can_send: z.boolean() }),
])

const ManifestCompany = z.object({
  id: z.string().uuid(),
  name: z.string().nullable(),
  org_number: z.string().nullable(),
  entity_type: z.string().nullable(),
  role: z.enum(['owner', 'admin', 'member', 'viewer', 'invoicer']),
  tiles: z.array(Tile),
})

const AppManifest = z.object({
  min_app_version: z.string(),
  tiles_version: z.number().int(),
  companies: z.array(ManifestCompany),
  next_cursor: z.string().nullable(),
})

registerEndpoint({
  operation: 'app-manifest.get',
  method: 'GET',
  path: '/api/v1/app-manifest',
  summary: 'What the Accounted phone app shows the calling user, per company.',
  description:
    'Returns every company the key reaches where the phone app has something to show, with the user\'s role and the ' +
    'app tiles open there: `capture` (photograph or share a receipt or invoice into the inbox), `inbox` (the inbox and ' +
    'what became of each item) and `invoices` (`can_create`, `can_send`). A tile opens where the web menu shows the ' +
    'matching page for this user and the key and role may use the endpoint behind it. `min_app_version` is the oldest ' +
    'app the server still serves; `tiles_version` changes when a tile\'s fields change shape. `name`, `org_number` and ' +
    '`entity_type` are returned only to a key holding companies:read (the scope GET /api/v1/companies needs) and are null otherwise.',
  useWhen: 'The phone app starts, switches company or returns to the foreground and needs to know which screens to show.',
  doNotUseFor:
    'Listing companies for an integration: GET /api/v1/companies. Checking a key\'s scopes and write access: GET /api/v1/api-key.',
  pitfalls: [
    'A company with no open tile is left out, so the list can be shorter than GET /api/v1/companies.',
    'name, org_number and entity_type are null for a key without companies:read, such as an invoicing-only person\'s: label the company another way then.',
    'Ignore tile ids you do not know: new tiles are added without changing tiles_version.',
    'At most 25 companies per page; pass data.next_cursor back as cursor for the next page.',
  ],
  example: {
    response: {
      data: {
        min_app_version: '1.0.0',
        tiles_version: 1,
        companies: [
          {
            id: '8fd5b1f4-0000-4000-8000-000000000001',
            name: 'Acme AB',
            org_number: '556677-8899',
            entity_type: 'aktiebolag',
            role: 'owner',
            tiles: [{ id: 'capture' }, { id: 'inbox' }, { id: 'invoices', can_create: true, can_send: true }],
          },
        ],
        next_cursor: null,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'authenticated',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: {
    query: z.object({
      cursor: z.string().optional().describe('data.next_cursor from the previous page. Omit for the first page.'),
      limit: z.number().int().min(1).max(MAX_PAGE).optional().describe(`Companies per page, 1-${MAX_PAGE} (default ${DEFAULT_PAGE}).`),
    }),
  },
  response: {
    success: dataEnvelope(AppManifest),
    errorCodes: ['UNAUTHORIZED', 'RATE_LIMITED', 'INTERNAL_ERROR'],
  },
})

type MembershipRow = {
  id: string
  role: 'owner' | 'admin' | 'member' | 'viewer' | 'invoicer'
  joined_at: string
  company_id: string
  companies: unknown
}

function pageSize(url: URL): number {
  const parsed = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_PAGE) : DEFAULT_PAGE
}

function embeddedCompany(embedded: unknown): { org_number: string | null; entity_type: string } | null {
  const company = Array.isArray(embedded) ? embedded[0] : embedded
  if (!company || typeof company !== 'object') return null
  const record = company as { org_number?: string | null; entity_type?: string }
  return { org_number: record.org_number ?? null, entity_type: record.entity_type ?? '' }
}

export const GET = withApiV1('app-manifest.get', async (request, ctx) => {
  const url = new URL(request.url)
  const limit = pageSize(url)
  const decoded = decodeDefaultCursor(url.searchParams.get('cursor'))

  // The companies the key reaches: the same set GET /api/v1/companies lists
  // (live memberships in non-archived companies, the allowlist applied), in
  // the same (joined_at, id) keyset order, over-fetched by one for the cursor.
  let query = ctx.supabase
    .from('company_members')
    .select('id, role, joined_at, company_id, companies:company_id!inner(name, org_number, entity_type, archived_at, company_settings(company_name))')
    .eq('user_id', ctx.userId)
    .is('companies.archived_at', null)
    .order('joined_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(limit + 1)
  if (decoded) {
    query = query.or(`joined_at.gt.${decoded.ts},and(joined_at.eq.${decoded.ts},id.gt.${decoded.id})`)
  }
  if (ctx.allowedCompanyIds) query = query.in('company_id', ctx.allowedCompanyIds)

  const { data, error } = await query
  if (error) return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })

  const rows = (data ?? []) as unknown as MembershipRow[]
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  const nextCursor = rows.length > limit && last ? encodeDefaultCursor({ id: last.id, created_at: last.joined_at }) : null

  const { loadNavGateContext, mobileTilesFor, MIN_APP_VERSION, MOBILE_TILES_VERSION } = await loadTileRules()
  // The company profile is GET /api/v1/companies' answer, behind companies:read.
  const readsProfile = scopeSatisfied(ctx.scopes, 'companies:read')

  const companies = await Promise.all(
    page.map(async (row) => {
      const company = embeddedCompany(row.companies)
      if (!company) return null
      // The v1 company gate refuses every call of a non-owner membership in
      // a company whose multi-user plan has lapsed: no tile is open there.
      if (row.role !== 'owner') {
        const access = await getMultiUserState(ctx.supabase, row.company_id)
        if (isMembershipDormant(row.role, access.state)) return null
      }
      const nav = await loadNavGateContext(ctx.supabase, row.company_id)
      if (!nav) return null
      const tiles: MobileTile[] = mobileTilesFor({
        nav,
        role: row.role,
        keyScopes: ctx.scopes,
        writeRefusal: companyWriteRefusal(row.role, row.company_id, ctx.readOnlyCompanyIds),
        testKey: ctx.mode === 'test',
      })
      if (tiles.length === 0) return null
      return {
        id: row.company_id,
        name: readsProfile ? embeddedCompanyName(row.companies) : null,
        org_number: readsProfile ? company.org_number : null,
        entity_type: readsProfile ? company.entity_type : null,
        role: row.role,
        tiles,
      }
    }),
  )

  return ok(
    {
      min_app_version: MIN_APP_VERSION,
      tiles_version: MOBILE_TILES_VERSION,
      companies: companies.filter((c): c is NonNullable<typeof c> => c !== null),
      next_cursor: nextCursor,
    },
    { requestId: ctx.requestId },
  )
})
