/**
 * GET /api/v1/companies/{companyId}/questions
 *
 * The question list over REST, as the person answering it reads it (the
 * phone app): the company's questions newest first, with cursor pagination
 * on (created_at DESC, id DESC). The open ones and those answered or closed
 * in the last 90 days, as the app's own page keeps them. Each question
 * carries who asked it, its answer options and the records it rests on as
 * readable lines (lib/questions/evidence-lines.ts), and how it ended.
 */

import { z } from 'zod'
import { paginated } from '@/lib/api/v1/response'
import { decodeDefaultCursor, encodeDefaultCursor, parsePaginationParams, PaginationQueryShape } from '@/lib/api/v1/pagination'
import { listEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ValidationError } from '@/lib/api/v1/errors'
import { pageQuestionsWithEvidence } from '@/lib/questions/app-answer'
import { QUESTION_STATUSES } from '@/lib/questions/types'
import { CompanyQuestionView, COMPANY_QUESTION_VIEW_EXAMPLE, toCompanyQuestionView } from '@/lib/questions/view'

const ListQuery = z.object({
  status: z.enum(QUESTION_STATUSES).optional().describe('Only questions with this status. Default: every status.'),
  ...PaginationQueryShape,
})

registerEndpoint({
  operation: 'questions.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/questions',
  summary: 'List the questions put to the company, newest first.',
  description:
    'Returns the company\'s questions newest first: the open ones, and those answered or closed in the last 90 days. Each carries `asked_by` (who asked it, as the agent or the accounting firm that filed it is named; null when none was recorded), its answer `options`, the records it rests on (`evidence`, each with `kind`, `record_id` and, where the record is found, its date, label, detail, amount and currency) and, once it ended, `answer` (the option chosen or the text written) or `close_reason`. Answer an open question with POST /questions/{id}/answer.',
  useWhen: 'A person\'s own app shows the questions waiting for them, or what they answered.',
  doNotUseFor:
    'Filing or closing a question as an agent: the MCP tools gnubok_ask_question and gnubok_close_question. The staged operations that follow an answer: GET /pending-operations.',
  pitfalls: [
    'Answered and closed questions older than 90 days are not listed.',
    'An evidence line with found: false names a record the company no longer holds; show it as missing.',
    'A company the question list is not switched on for answers 409 COMPANY_QUESTIONS_OFF.',
    'A cursor that no longer decodes starts from the first page again: stop on a null next_cursor.',
  ],
  example: {
    response: {
      data: [COMPANY_QUESTION_VIEW_EXAMPLE],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'questions:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: listEnvelope(CompanyQuestionView), errorCodes: ['COMPANY_QUESTIONS_OFF'] },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>('questions.list', async (request, ctx) => {
  const url = new URL(request.url)
  const { limit, cursor } = parsePaginationParams(url)
  const filters = ListQuery.pick({ status: true }).safeParse({ status: url.searchParams.get('status') ?? undefined })
  if (!filters.success) return v1ValidationError(ctx, filters.error)

  const boundary = decodeDefaultCursor(cursor)
  const page = await pageQuestionsWithEvidence(ctx.supabase, ctx.companyId!, {
    status: filters.data.status,
    limit,
    after: boundary ? { createdAt: boundary.ts, id: boundary.id } : null,
  })
  const last = page.items[page.items.length - 1]?.question
  const nextCursor = page.more && last ? encodeDefaultCursor({ created_at: last.created_at, id: last.question_id }) : null
  return paginated(page.items.map(toCompanyQuestionView), {
    requestId: ctx.requestId,
    ...(nextCursor ? { nextCursor } : {}),
  })
})
