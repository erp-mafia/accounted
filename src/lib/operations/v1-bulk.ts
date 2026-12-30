/**
 * A v1 batch call over a shared command: many items, each written on its own,
 * one answer row per item. The answer has the shape of /customers, /suppliers
 * and /invoices bulk-create, so a client that reads one of them reads them all.
 *
 * The items run one after the other in the order sent, so two rows about the
 * same record apply in that order. A refused item undoes nothing and stops
 * nothing: the call answers 200 and `summary` counts the failures. A failed
 * row carries the code, the English message and the details that the single
 * call answers for the same refusal, because it is made from that answer.
 */
import type { NextResponse } from 'next/server'
import { z } from 'zod'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { v1ErrorResponse, v1ErrorResponseFromCode, type V1ErrorBody } from '@/lib/api/v1/errors'
import { ok } from '@/lib/api/v1/response'
import type { ApiV1Context } from '@/lib/api/v1/with-api-v1'
import type { OperationOutcome } from './types'
import { v1OutcomeResponse } from './v1'

/** Items in one batch call, on every v1 batch endpoint. */
export const BULK_MAX_ITEMS = 50

/** Refused aloud when true: a caller whose flag was ignored would count on a rollback that never comes. */
export const AllOrNothingFlag = z
  .boolean()
  .optional()
  .default(false)
  .describe('Reserved. true answers 501 NOT_IMPLEMENTED: a failed item never undoes the others.')

/** The answer of a batch call whose items answer `item`. */
export function bulkAnswerSchema<T extends z.ZodTypeAny>(item: T) {
  const row = z.object({
    request_index: z.number().int().nonnegative().describe("The item's place in the request, counted from 0."),
    ok: z.boolean(),
    data: item.optional().describe('Present when ok is true. On a dry run it is { preview } instead.'),
    error: z
      .object({ code: z.string(), message: z.string(), details: z.unknown().optional() })
      .optional()
      .describe('Present when ok is false: the code the single call answers for the same item.'),
  })
  const count = z.number().int()
  return z.object({ results: z.array(row), summary: z.object({ total: count, succeeded: count, failed: count }) })
}

interface BulkRow {
  ok: boolean
  request_index: number
  data?: unknown
  error?: { code: string; message: string; details?: unknown }
}

/** Run a batch: `run` is the single write of one item, a dry run when `ctx.dryRun` is set. */
export async function v1BulkResponse<Item>(
  ctx: ApiV1Context,
  operation: string,
  batch: { items: readonly Item[]; allOrNothing: boolean },
  run: (item: Item) => Promise<OperationOutcome<unknown>>,
): Promise<NextResponse> {
  if (batch.allOrNothing) {
    const message = 'all_or_nothing: true is not available. Leave it out (or send false): each item is then written on its own.'
    return v1ErrorResponseFromCode('NOT_IMPLEMENTED', ctx.log, {
      requestId: ctx.requestId,
      details: { field: 'all_or_nothing', message },
    })
  }

  const results: BulkRow[] = []
  for (const [index, item] of batch.items.entries()) results.push(await runItem(ctx, index, () => run(item)))

  const failed = results.filter((row) => !row.ok).length
  const summary = { total: results.length, succeeded: results.length - failed, failed }
  ctx.log.info(`${operation} completed`, { companyId: ctx.companyId, userId: ctx.userId, ...summary, dryRun: ctx.dryRun })
  return ctx.dryRun
    ? dryRunPreview({ results, summary }, { requestId: ctx.requestId, log: ctx.log })
    : ok({ results, summary }, { requestId: ctx.requestId })
}

async function runItem(
  ctx: ApiV1Context,
  index: number,
  run: () => Promise<OperationOutcome<unknown>>,
): Promise<BulkRow> {
  let refusal: NextResponse
  try {
    const outcome = await run()
    if (outcome.ok) {
      return { ok: true, request_index: index, data: outcome.dryRun ? { preview: outcome.preview } : outcome.data }
    }
    refusal = await v1OutcomeResponse(outcome, ctx)
  } catch (err) {
    // A row of its own too. A 500 for the whole call would release the
    // Idempotency-Key, and the retry would write the items before it again.
    refusal = await v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
  }
  const { error } = (await refusal.json()) as V1ErrorBody
  return {
    ok: false,
    request_index: index,
    error: { code: error.code, message: error.message_en ?? error.message, details: error.details },
  }
}
