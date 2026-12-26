/**
 * /api/v1/companies/{companyId}/articles: the artikelregister.
 *
 * GET : the whole register by name, or the part the caller asks for
 *       (article_number, ean, search, updated_since). It comes in pages only
 *       when the caller sends limit or cursor: callers older than the pages
 *       read everything in one answer, and still do.
 * POST: creates one article. Idempotent (mandatory Idempotency-Key) and
 *       dry-runnable.
 *
 * One article is read and changed at ./[id], many at ./bulk-create and
 * ./bulk-update. What they all answer: lib/articles/article-record.ts.
 */
import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import {
  PaginationQueryShape,
  parsePaginationParams,
  parseUpdatedSince,
  UpdatedSinceQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { CreateArticleSchema } from '@/lib/api/schemas'
import {
  ARTICLE_RECORD_EXAMPLE,
  ArticleRecordSchema,
  createArticleRecord,
  listAllArticles,
  listArticlePage,
} from '@/lib/articles/article-record'
import { v1OutcomeResponse } from '@/lib/operations/v1'

const ListFilters = z.object({
  article_number: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('Only the article with exactly this number. Upper and lower case are told apart.'),
  ean: z.string().trim().min(1).max(32).optional().describe('Only articles with exactly this EAN.'),
  search: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Case-insensitive match anywhere in the name, the article number or the EAN, 1-200 characters.'),
})

const ListQuery = ListFilters.extend({
  // The handler validates true/false itself.
  include_inactive: z
    .enum(['true', 'false'])
    .optional()
    .describe('true also returns inactive articles. Default: active only.'),
  ...UpdatedSinceQueryShape,
  ...PaginationQueryShape,
  // The shared text says that a call without limit gets a page.
  limit: PaginationQueryShape.limit.describe(
    'Page size, 1-100. Larger values are clamped to 100. Without limit and cursor every article that matches comes in one answer.',
  ),
})

registerEndpoint({
  operation: 'articles.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/articles',
  summary: 'List the article register (artikelregister), or find articles in it.',
  description:
    'Returns the company\'s articles. Without parameters: every active article, ordered by name, in one answer. article_number, ean and search find articles, updated_since returns the ones changed since a time, and include_inactive=true adds the inactive ones; everything you send must match. Send limit (or cursor) to read the register in pages: the answer then has at most limit articles, and meta.next_cursor when there are more. Use the returned id as items[].article_id when creating invoices; housework_type carries the ROT/RUT arbetstypskod for service articles, or a grön teknik installation type (INSTALLATION_SOLCELLER, INSTALLATION_LAGRING, INSTALLATION_LADDPUNKT, also on goods), and revenue_account the optional BAS class-3 override.',
  useWhen:
    'You need an article before composing invoice lines (its article_id, its price and VAT defaults, whether it is a ROT/RUT service), want to look one up by its number or EAN, or keep another system\'s articles in step with this register.',
  doNotUseFor:
    'Reading one article whose id you have (GET …/articles/{id}). Creating articles (POST …/articles or …/articles/bulk-create) or changing them (PATCH …/articles/{id} or POST …/articles/bulk-update). Invoice line creation itself (POST …/invoices with items[].article_id).',
  pitfalls: [
    'Linking article_id does NOT auto-fill the invoice line: send description, unit_price, vat_rate etc. explicitly on the item (copy them from this response).',
    'price_excl_vat always excludes VAT.',
    'price_excl_vat is denominated in the article\'s own currency, which is NOT always SEK. Check currency before copying the price onto an invoice line: the invoice carries a single currency for all its lines and there is no FX conversion here.',
    'housework_type is an arbetstypskod hint (e.g. BYGG, STAD, INSTALLATION_SOLCELLER); the invoice line still needs deduction_type + labor_hours + work_type set explicitly for ROT/RUT and grön teknik.',
    'Inactive articles (active=false) are hidden by default but remain linkable for historical reads.',
    'That holds for every filter too: an inactive article is found by its number, and deactivating one shows in ?updated_since, only with include_inactive=true. Send it when you keep a copy of the register.',
    'Pages come in the order the articles were created, or oldest change first with updated_since; only the whole register in one answer is ordered by name.',
    'An article that was deleted in the app (possible only while no invoice line uses it) leaves the register and is not in ?updated_since. Read the whole register now and then to find such articles.',
  ],
  example: {
    response: {
      data: { articles: [ARTICLE_RECORD_EXAMPLE] },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'articles:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: dataEnvelope(z.object({ articles: z.array(ArticleRecordSchema) })) },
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
    const since = parseUpdatedSince(url)
    if (!since.ok) return v1ValidationError(ctx, since.error)
    const wanted = ListFilters.safeParse({
      article_number: url.searchParams.get('article_number') ?? undefined,
      ean: url.searchParams.get('ean') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
    })
    if (!wanted.success) return v1ValidationError(ctx, wanted.error)

    const { article_number: articleNumber, ean, search } = wanted.data
    const filters = { articleNumber, ean, search, includeInactive: includeInactiveRaw === 'true' }
    try {
      if (!url.searchParams.has('limit') && !url.searchParams.has('cursor')) {
        const articles = await listAllArticles(ctx.supabase, ctx.companyId!, filters, since.value)
        return ok({ articles }, { requestId: ctx.requestId })
      }
      const page = { ...parsePaginationParams(url), updatedSince: since.value }
      const { articles, nextCursor } = await listArticlePage(ctx.supabase, ctx.companyId!, filters, page)
      return ok({ articles }, { requestId: ctx.requestId, nextCursor })
    } catch (err) {
      return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
    }
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: create an article
// ──────────────────────────────────────────────────────────────────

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
    'Creating many at once (POST …/articles/bulk-create). Changing or deactivating an article (PATCH …/articles/{id}). Putting an article on an invoice (POST …/invoices with items[].article_id).',
  pitfalls: [
    'Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.',
    'Look for the article first (GET …/articles?article_number=…&include_inactive=true): two articles may share a name, only article_number is unique. A number already taken answers 409 ARTICLE_DUPLICATE_NUMBER on the create; the dry run does not check it.',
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
        ...ARTICLE_RECORD_EXAMPLE,
        article_number: '2',
        name: 'Hemstädning',
        price_excl_vat: 400,
        housework_type: 'STAD',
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
  response: { success: dataEnvelope(ArticleRecordSchema) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'articles.create',
  async (request, ctx) => {
    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response

    const parsed = CreateArticleSchema.safeParse(raw.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    const outcome = await createArticleRecord(
      { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log },
      parsed.data,
      { dryRun: ctx.dryRun },
    )
    return v1OutcomeResponse(outcome, ctx)
  },
  { requireIdempotencyKey: true },
)
