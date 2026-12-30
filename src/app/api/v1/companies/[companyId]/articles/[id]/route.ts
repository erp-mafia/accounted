/**
 * /api/v1/companies/{companyId}/articles/{id}: one article.
 *
 * GET  : the record, active or not.
 * PATCH: changes the fields sent, through the write path of the dashboard and
 *        of an approved gnubok_update_article (lib/articles/article-commands.ts).
 *        Idempotent (mandatory Idempotency-Key) and dry-runnable.
 *
 * There is no DELETE: active: false takes an article out of use.
 */
import { z } from 'zod'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1, type ApiV1Context } from '@/lib/api/v1/with-api-v1'
import { UpdateArticleSchema } from '@/lib/api/schemas'
import {
  ARTICLE_RECORD_EXAMPLE,
  ArticleRecordSchema,
  getArticle,
  updateArticleRecord,
} from '@/lib/articles/article-record'
import { v1OutcomeResponse } from '@/lib/operations/v1'

type ArticleParams = { params: Promise<{ companyId: string; id: string }> }

/** The path's article id, or null when it is no UUID: such a value never reaches the database. */
async function pathArticleId({ params }: ArticleParams): Promise<string | null> {
  return z.string().uuid().safeParse((await params).id).data ?? null
}

const malformedId = (ctx: ApiV1Context) =>
  v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
    requestId: ctx.requestId,
    details: { field: 'id', message: 'Article id must be a UUID.' },
  })

const commandContext = (ctx: ApiV1Context) => ({
  supabase: ctx.supabase,
  companyId: ctx.companyId!,
  userId: ctx.userId,
  log: ctx.log,
})

registerEndpoint({
  operation: 'articles.get',
  method: 'GET',
  path: '/api/v1/companies/:companyId/articles/:id',
  summary: 'Retrieve a single article by id.',
  description:
    'Returns one article with every field the list returns, whether it is active or not. An id the company has no article for answers 404 ARTICLE_NOT_FOUND.',
  useWhen: 'You stored an article id and want its price, VAT rate or whether it is still active.',
  doNotUseFor:
    'Finding an article by its number, EAN or name (GET …/articles with article_number, ean or search).',
  pitfalls: [
    'price_excl_vat always excludes VAT, and is in the article\'s own currency.',
    'active: false means the article is out of use. The list hides it, this endpoint does not.',
  ],
  example: {
    response: { data: ARTICLE_RECORD_EXAMPLE, meta: { request_id: 'req_…', api_version: '2026-05-12' } },
  },
  scope: 'articles:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: dataEnvelope(ArticleRecordSchema) },
})

export const GET = withApiV1<ArticleParams>('articles.get', async (_request, ctx, params) => {
  const id = await pathArticleId(params)
  if (!id) return malformedId(ctx)
  return v1OutcomeResponse(await getArticle(commandContext(ctx), id), ctx)
})

registerEndpoint({
  operation: 'articles.update',
  method: 'PATCH',
  path: '/api/v1/companies/:companyId/articles/:id',
  summary: 'Change an article: its price, texts, VAT rate, number, or whether it is in use.',
  description:
    'Changes the fields you send and leaves the others as they are. active: false takes the article out of use and active: true brings it back. Answers the whole article as the list returns it. Requires Idempotency-Key (UUID). Supports ?dry_run=true: the preview is the article as it would be, with `changes` naming each field that would get another value (from and to).',
  useWhen:
    'Something about an article changed in the system it comes from: a new price, a new name, or it is no longer sold.',
  doNotUseFor:
    'Changing many articles (POST …/articles/bulk-update takes 50 a call). Changing an invoice line: it holds its own copy of the price and the text.',
  pitfalls: [
    'Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.',
    'A body with no field to change returns 400 VALIDATION_ERROR. A field name we do not know is ignored, so a misspelled one alone ends there too.',
    'null (or "") clears article_number, ean, name_en and notes, and null clears cost_price, revenue_account and housework_type. name and price_excl_vat cannot be cleared.',
    'Another article already has the number: 409 ARTICLE_DUPLICATE_NUMBER. The dry run does not check it.',
    'Invoices already created keep their lines as they are: the new price applies where the article is used from now on.',
    'currency only says which currency the price is in. Changing it does not convert price_excl_vat: send both.',
    'revenue_account follows the rules of the create: 400 ACCOUNTS_NOT_IN_CHART for an account that is not active in the chart, 400 ARTICLE_REVENUE_ACCOUNT_INVALID for a number that is no revenue account.',
  ],
  example: {
    request: { price_excl_vat: 895 },
    response: {
      data: { ...ARTICLE_RECORD_EXAMPLE, price_excl_vat: 895, updated_at: '2026-05-12T16:00:00Z' },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'articles:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: UpdateArticleSchema },
  response: { success: dataEnvelope(ArticleRecordSchema) },
})

export const PATCH = withApiV1<ArticleParams>(
  'articles.update',
  async (request, ctx, params) => {
    const id = await pathArticleId(params)
    if (!id) return malformedId(ctx)
    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response
    const change = UpdateArticleSchema.safeParse(raw.body)
    if (!change.success) return v1ValidationError(ctx, change.error)

    return v1OutcomeResponse(
      await updateArticleRecord(commandContext(ctx), id, change.data, { dryRun: ctx.dryRun }),
      ctx,
    )
  },
  { requireIdempotencyKey: true },
)
