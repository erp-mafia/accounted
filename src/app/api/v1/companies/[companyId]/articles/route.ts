/**
 * /api/v1/companies/{companyId}/articles: the artikelregister.
 *
 * GET  (#895): exposes the article catalog so API callers can link invoice
 *      items via items[].article_id and copy the article's price, VAT rate,
 *      revenue-account override, and ROT/RUT arbetstypskod (housework_type)
 *      onto the line. The register is small, so this is a plain (non-cursor)
 *      list with an include_inactive toggle, mirroring the internal
 *      /api/articles GET.
 * POST: creates one article through the write path of the dashboard and of
 *      an approved gnubok_create_article (lib/articles/article-commands.ts).
 *      Idempotent (mandatory Idempotency-Key) and dry-runnable.
 *
 * Editing an article has no v1 endpoint yet (the dashboard and the MCP tool
 * gnubok_update_article do).
 */
import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { CreateArticleSchema } from '@/lib/api/schemas'
import { createArticle } from '@/lib/articles/article-commands'
import { v1OutcomeResponse } from '@/lib/operations/v1'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

const ArticleShape = z.object({
  id: z.string().uuid(),
  article_number: z.string().nullable(),
  name: z.string(),
  name_en: z.string().nullable(),
  type: z.enum(['vara', 'tjanst']),
  unit: z.string(),
  price_excl_vat: z.number(),
  currency: z.string(),
  vat_rate: z.number(),
  revenue_account: z.string().nullable(),
  cost_price: z.number().nullable(),
  ean: z.string().nullable(),
  housework_type: z.string().nullable(),
  notes: z.string().nullable(),
  active: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
})

// Explicit projection: excludes user_id, company_id (internal scoping).
const ARTICLE_COLUMNS =
  'id, article_number, name, name_en, type, unit, price_excl_vat, currency, vat_rate, revenue_account, cost_price, ean, housework_type, notes, active, created_at, updated_at'

// Documents the parameter the handler reads (it validates true/false itself).
const ListQuery = z.object({
  include_inactive: z
    .enum(['true', 'false'])
    .optional()
    .describe('true also returns inactive articles. Default: active only.'),
})

registerEndpoint({
  operation: 'articles.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/articles',
  summary: 'List the article register (artikelregister).',
  description:
    'Returns the company\'s articles ordered by name. Pass ?include_inactive=true to include soft-deactivated articles. Use the returned id as items[].article_id when creating invoices; housework_type carries the ROT/RUT arbetstypskod for service articles, or a grön teknik installation type (INSTALLATION_SOLCELLER, INSTALLATION_LAGRING, INSTALLATION_LADDPUNKT, also on goods), and revenue_account the optional BAS class-3 override.',
  useWhen:
    'You need the article catalog before composing invoice lines: to resolve an article_id, read its price/VAT defaults, or find ROT/RUT-tagged service articles (housework_type set).',
  doNotUseFor:
    'Creating an article (POST …/articles) or editing one (in the app, or over MCP). Invoice line creation itself (POST …/invoices with items[].article_id).',
  pitfalls: [
    'Linking article_id does NOT auto-fill the invoice line: send description, unit_price, vat_rate etc. explicitly on the item (copy them from this response).',
    'price_excl_vat always excludes VAT.',
    'price_excl_vat is denominated in the article\'s own currency, which is NOT always SEK. Check currency before copying the price onto an invoice line: the invoice carries a single currency for all its lines and there is no FX conversion here.',
    'housework_type is an arbetstypskod hint (e.g. BYGG, STAD, INSTALLATION_SOLCELLER); the invoice line still needs deduction_type + labor_hours + work_type set explicitly for ROT/RUT and grön teknik.',
    'Inactive articles (active=false) are hidden by default but remain linkable for historical reads.',
  ],
  example: {
    response: {
      data: {
        articles: [
          {
            id: '0e9c…',
            article_number: 'A-0001',
            name: 'Takarbete',
            name_en: null,
            type: 'tjanst',
            unit: 'tim',
            price_excl_vat: 850,
            currency: 'SEK',
            vat_rate: 25,
            revenue_account: null,
            cost_price: null,
            ean: null,
            housework_type: 'BYGG',
            notes: null,
            active: true,
            created_at: '2026-05-01T09:14:33Z',
            updated_at: '2026-05-01T09:14:33Z',
          },
        ],
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'invoices:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: dataEnvelope(z.object({ articles: z.array(ArticleShape) })) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'articles.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const includeInactiveRaw = url.searchParams.get('include_inactive')
    if (includeInactiveRaw !== null && !['true', 'false'].includes(includeInactiveRaw)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'include_inactive', message: 'Expected true or false.' },
      })
    }
    const includeInactive = includeInactiveRaw === 'true'

    try {
      // Imported product catalogs can exceed PostgREST's silent 1000-row cap:
      // paginate internally, same as the dashboard route. Secondary order on
      // id gives the stable total order .range() paging requires.
      const articles = await fetchAllRows(({ from, to }) => {
        let query = ctx.supabase
          .from('articles')
          .select(ARTICLE_COLUMNS)
          .eq('company_id', ctx.companyId!)
        if (!includeInactive) query = query.eq('active', true)
        return query
          .order('name', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      })

      return ok({ articles }, { requestId: ctx.requestId })
    } catch (err) {
      return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
    }
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: create an article
// ──────────────────────────────────────────────────────────────────

const ARTICLE_KEYS = ARTICLE_COLUMNS.split(', ')

/** A row of the create command cut to what the list answers. A field it lacks (a dry run has no id or timestamps) is null. */
function toArticle(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(ARTICLE_KEYS.map((key) => [key, row[key] ?? null]))
}

registerEndpoint({
  operation: 'articles.create',
  method: 'POST',
  path: '/api/v1/companies/:companyId/articles',
  summary: 'Create an article (artikel).',
  description:
    'Adds one article to the article register. Requires Idempotency-Key (UUID). Supports ?dry_run=true for input validation without committing: the preview is the would-be article with id and timestamps null, and article_number null unless you send one. Only name and price_excl_vat are required; the rest defaults to type tjanst, unit st, vat_rate 25 and currency SEK, and the article number is assigned when you send none. If assigning it fails, the article is still created and answers article_number null.',
  useWhen:
    'A connected system sells something that is not in the article register yet and needs an article_id to put on invoice lines.',
  doNotUseFor:
    'Changing or deactivating an article (in the app, or over MCP). Putting an article on an invoice (POST …/invoices with items[].article_id).',
  pitfalls: [
    'Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.',
    'Read the register first (GET …/articles?include_inactive=true, scope invoices:read): two articles may share a name, only article_number is unique. A number already taken answers 409 ARTICLE_DUPLICATE_NUMBER on the create; the dry run does not check it.',
    'price_excl_vat always excludes VAT, and is in the article\'s own currency.',
    'revenue_account is optional: without it the account follows the VAT treatment of the invoice. An account of class 1-3 that is not active in the chart answers 400 ACCOUNTS_NOT_IN_CHART; a number of class 1-3 that is neither in the chart nor in BAS answers 400 ARTICLE_REVENUE_ACCOUNT_INVALID; anything that is not a four-digit account of class 1-3 is a 400 VALIDATION_ERROR.',
    'housework_type takes a ROT/RUT arbetstypskod (e.g. BYGG, STAD), a grön teknik installation type, or bare ROT or RUT; any other value is a 400.',
  ],
  example: {
    request: {
      name: 'Hemstädning',
      type: 'tjanst',
      unit: 'tim',
      price_excl_vat: 400,
      vat_rate: 25,
      housework_type: 'STAD',
    },
    response: {
      data: {
        id: '0e9c…',
        article_number: '2',
        name: 'Hemstädning',
        name_en: null,
        type: 'tjanst',
        unit: 'tim',
        price_excl_vat: 400,
        currency: 'SEK',
        vat_rate: 25,
        revenue_account: null,
        cost_price: null,
        ean: null,
        housework_type: 'STAD',
        notes: null,
        active: true,
        created_at: '2026-05-12T16:00:00Z',
        updated_at: '2026-05-12T16:00:00Z',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'articles:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { body: CreateArticleSchema },
  response: { success: dataEnvelope(ArticleShape) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'articles.create',
  async (request, ctx) => {
    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response

    const parsed = CreateArticleSchema.safeParse(raw.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    const outcome = await createArticle(
      { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log },
      parsed.data,
      { dryRun: ctx.dryRun },
    )
    if (!outcome.ok) return v1OutcomeResponse(outcome, ctx)
    if (outcome.dryRun) {
      // active is the column's default: the command leaves it to the database.
      return v1OutcomeResponse({ ...outcome, preview: toArticle({ ...outcome.preview, active: true }) }, ctx)
    }
    return v1OutcomeResponse({ ...outcome, data: toArticle({ ...outcome.data }) }, ctx)
  },
  { requireIdempotencyKey: true },
)
