/**
 * POST /api/v1/companies/{companyId}/articles/bulk-update: change up to 50
 * articles in one call, each through the single change (PATCH …/articles/{id}),
 * with the answer of the bulk-create calls (lib/operations/v1-bulk.ts).
 *
 * An item names its article by article_id or by article_number, the name the
 * other system knows it by. The file import in the app matches articles by
 * their number the same way (lib/import/articles/match.ts).
 */
import { z } from 'zod'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { UpdateArticleSchema } from '@/lib/api/schemas'
import {
  ARTICLE_RECORD_EXAMPLE,
  ArticleRecordSchema,
  updateArticleRecord,
  updateArticleRecordByNumber,
} from '@/lib/articles/article-record'
import { AllOrNothingFlag, BULK_MAX_ITEMS, bulkAnswerSchema, v1BulkResponse } from '@/lib/operations/v1-bulk'

const ArticleChange = UpdateArticleSchema.extend({
  article_id: z
    .string()
    .uuid()
    .optional()
    .describe('The article to change (its id in GET …/articles). With it, article_number is a new number for the article.'),
  article_number: UpdateArticleSchema.shape.article_number.describe(
    'Without article_id: the article to change, by exactly this number. With article_id: the number to give it.',
  ),
}).refine((item) => item.article_id || item.article_number?.trim(), {
  path: ['article_id'],
  message: 'Name the article with article_id or article_number.',
})

const BulkUpdateRequest = z.object({
  articles: z
    .array(ArticleChange)
    .min(1)
    .max(BULK_MAX_ITEMS)
    .describe(`1-${BULK_MAX_ITEMS} articles: which one, and the fields to change, as PATCH …/articles/{id} takes them.`),
  all_or_nothing: AllOrNothingFlag,
})

registerEndpoint({
  operation: 'articles.bulk-update',
  method: 'POST',
  path: '/api/v1/companies/:companyId/articles/bulk-update',
  summary: 'Change up to 50 articles in one call (partial success).',
  description:
    'Changes each article as PATCH …/articles/{id} does, in the order you send them. Name the article with article_id, or with article_number if that is what your system knows, and send only the fields to change. One that is refused does not undo or stop the others. The answer has one result per article (request_index is its place in your list, counted from 0) and a summary. A result is ok with the whole article in data, or not ok with the code, message and details that PATCH answers. Requires one Idempotency-Key (UUID) for the whole batch. Supports ?dry_run=true: nothing is written and each result holds data.preview, with `changes` naming what would change.',
  useWhen: 'Many articles change at once: a price campaign, a new price list, or articles that are no longer sold.',
  doNotUseFor:
    'Articles that are not in the register yet: an unknown number is refused, never created (POST …/articles/bulk-create). More than 50 articles in one call: send them in batches of 50.',
  pitfalls: [
    'The call answers 200 also when articles in it were refused: read summary.failed and the ok of each result.',
    'Without article_id, article_number says which article you mean, exactly as the register has it (upper and lower case are told apart, inactive articles are found too). To give an article another number, send its article_id and the new article_number.',
    'An article the company does not have fails alone with ARTICLE_NOT_FOUND.',
    'The field for the id is article_id, as in every request body, not id.',
    'An article that breaks the schema (a negative price, neither article_id nor article_number) refuses the whole call with 400 VALIDATION_ERROR, before anything is changed. Its issues name the article, counted from 0: articles.3.price_excl_vat.',
    'Idempotency-Key covers the WHOLE batch: a retry with the same key answers the stored result again and changes nothing. Send the refused articles, corrected, in a new call with a new key.',
    'The dry run judges each article as it is now: it does not see what an earlier article in the same call would change, and does not check whether a new number is taken.',
    'Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED.',
  ],
  example: {
    request: {
      articles: [
        { article_number: 'A-0001', price_excl_vat: 895 },
        { article_number: 'A-0999', active: false },
      ],
    },
    response: {
      data: {
        results: [
          {
            ok: true,
            request_index: 0,
            data: { ...ARTICLE_RECORD_EXAMPLE, price_excl_vat: 895, updated_at: '2026-05-12T16:00:00Z' },
          },
          { ok: false, request_index: 1, error: { code: 'ARTICLE_NOT_FOUND', message: 'Article not found.' } },
        ],
        summary: { total: 2, succeeded: 1, failed: 1 },
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'articles:write',
  risk: 'low',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: BulkUpdateRequest },
  response: { success: dataEnvelope(bulkAnswerSchema(ArticleRecordSchema)) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'articles.bulk-update',
  async (request, ctx) => {
    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response
    const parsed = BulkUpdateRequest.safeParse(raw.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    const { supabase, userId, log, dryRun } = ctx
    const command = { supabase, companyId: ctx.companyId!, userId, log }
    return v1BulkResponse(
      ctx,
      'articles.bulk-update',
      { items: parsed.data.articles, allOrNothing: parsed.data.all_or_nothing },
      ({ article_id: id, article_number: number, ...change }) =>
        id
          ? updateArticleRecord(command, id, { ...change, article_number: number }, { dryRun })
          : updateArticleRecordByNumber(command, number!.trim(), change, { dryRun }),
    )
  },
  { requireIdempotencyKey: true },
)
