/**
 * POST /api/v1/companies/{companyId}/articles/bulk-create: up to 50 articles
 * in one call, each through the single create, with the batch answer every
 * v1 bulk-create gives (lib/operations/v1-bulk.ts).
 */
import { z } from 'zod'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { CreateArticleSchema } from '@/lib/api/schemas'
import { ARTICLE_RECORD_EXAMPLE, ArticleRecordSchema, createArticleRecord } from '@/lib/articles/article-record'
import { AllOrNothingFlag, BULK_MAX_ITEMS, bulkAnswerSchema, v1BulkResponse } from '@/lib/operations/v1-bulk'

const BulkCreateRequest = z.object({
  articles: z
    .array(CreateArticleSchema)
    .min(1)
    .max(BULK_MAX_ITEMS)
    .describe(`1-${BULK_MAX_ITEMS} articles, each as POST …/articles takes it.`),
  all_or_nothing: AllOrNothingFlag,
})

registerEndpoint({
  operation: 'articles.bulk-create',
  method: 'POST',
  path: '/api/v1/companies/:companyId/articles/bulk-create',
  summary: 'Create up to 50 articles in one call (partial success).',
  description:
    'Creates each article as POST …/articles does, in the order you send them. One that is refused does not undo or stop the others. The answer has one result per article (request_index is its place in your list, counted from 0) and a summary. A result is ok with the article in data, or not ok with the code, message and details that POST …/articles answers. Requires one Idempotency-Key (UUID) for the whole batch. Supports ?dry_run=true: nothing is written and each result holds data.preview.',
  useWhen: 'You move a whole product register over, or a connected system adds several articles at once.',
  doNotUseFor:
    'Changing articles that exist (POST …/articles/bulk-update). More than 50 articles in one call: send them in batches of 50.',
  pitfalls: [
    'The call answers 200 also when articles in it were refused: read summary.failed and the ok of each result.',
    'An article that breaks the schema (no name, a negative price) refuses the whole call with 400 VALIDATION_ERROR, before anything is created. Its issues name the article, counted from 0: articles.3.name.',
    'Idempotency-Key covers the WHOLE batch: a retry with the same key answers the stored result again and creates nothing. Send the refused articles, corrected, in a new call with a new key.',
    'An article_number that is already taken, also by an earlier article in the same call, fails alone with ARTICLE_DUPLICATE_NUMBER. The dry run does not check numbers.',
    'Send an article_number with every article if you can. When a call is cut off before it answers, sending it again then creates only the articles that are missing; one without a number could be created twice.',
    'Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED.',
  ],
  example: {
    request: {
      articles: [
        { name: 'Takarbete', article_number: 'A-0001', type: 'tjanst', unit: 'tim', price_excl_vat: 850, housework_type: 'BYGG' },
        { name: 'Skruv 5 mm', article_number: 'A-0001', type: 'vara', price_excl_vat: 1.2 },
      ],
    },
    response: {
      data: {
        results: [
          { ok: true, request_index: 0, data: ARTICLE_RECORD_EXAMPLE },
          {
            ok: false,
            request_index: 1,
            error: {
              code: 'ARTICLE_DUPLICATE_NUMBER',
              message: 'An article with that article number already exists.',
              details: { articleNumber: 'A-0001' },
            },
          },
        ],
        summary: { total: 2, succeeded: 1, failed: 1 },
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'articles:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: true,
  request: { body: BulkCreateRequest },
  response: { success: dataEnvelope(bulkAnswerSchema(ArticleRecordSchema)) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'articles.bulk-create',
  async (request, ctx) => {
    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response
    const batch = BulkCreateRequest.safeParse(raw.body)
    if (!batch.success) return v1ValidationError(ctx, batch.error)

    const { articles: items, all_or_nothing: allOrNothing } = batch.data
    const command = { supabase: ctx.supabase, companyId: ctx.companyId!, userId: ctx.userId, log: ctx.log }
    return v1BulkResponse(ctx, 'articles.bulk-create', { items, allOrNothing }, (article) =>
      createArticleRecord(command, article, { dryRun: ctx.dryRun }),
    )
  },
  { requireIdempotencyKey: true },
)
