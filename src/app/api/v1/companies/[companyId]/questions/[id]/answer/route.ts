/**
 * POST /api/v1/companies/{companyId}/questions/{id}/answer
 *
 * A person answers an open question through their own key (the phone app):
 * one of its options or their own words, saved as one fact that is theirs
 * and the question marked answered with it, through the same core as the
 * app's own page (answerAsPerson in lib/questions/app-answer.ts). The door
 * is recorded on the question as `api`.
 *
 * A service account's key is refused: an answer is the person's own, and a
 * service account acts for nobody in particular.
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { dataEnvelope, registerEndpoint } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { ANSWER_LOCALES } from '@/lib/questions/answer-fact'
import { API_DOOR, APP_ANSWER_MAX, answerAsPerson } from '@/lib/questions/app-answer'
import { QUESTION_LIMITS } from '@/lib/questions/types'

const AnswerBody = z
  .object({
    option_id: z.string().trim().min(1).max(QUESTION_LIMITS.maxOptionId).optional().describe('The id of one of the question\'s options.'),
    text: z.string().trim().min(1).max(APP_ANSWER_MAX).optional().describe(`The answer in the person's own words, at most ${APP_ANSWER_MAX} characters.`),
    locale: z
      .enum(ANSWER_LOCALES)
      .optional()
      .describe('The language the saved fact is written in ("<question> Svar: <answer>" or "... Answer: ..."). Default sv.'),
  })
  .strict()
  .refine((body) => (body.option_id === undefined) !== (body.text === undefined), {
    message: 'Give either option_id or text.',
    path: ['option_id'],
  })

const AnswerResult = z.object({
  question_id: z.string().uuid(),
  status: z.literal('answered'),
  answered_at: z.string(),
  fact_id: z.string().uuid().describe('The saved fact that holds the answer.'),
  fact: z.string().describe('The sentence that was saved: the question and the answer.'),
})

registerEndpoint({
  operation: 'questions.answer',
  method: 'POST',
  path: '/api/v1/companies/:companyId/questions/:id/answer',
  summary: 'Answer an open question with one of its options or in your own words.',
  description:
    'Answers an open question as the person whose key this is: `option_id` (one of the question\'s options) or `text` (their own words), never both. The question and the answer are saved as one fact that is the person\'s own, and the question is marked answered with it; the agent that asked reads the answer from there. A question ends once: a second answer is refused.',
  useWhen: 'The person picked an answer to a question in their own app.',
  doNotUseFor:
    'An agent saving what it learnt: the MCP tool gnubok_remember_fact. Closing a question without an answer: the app\'s question page. Attaching a receipt or invoice: upload it to the inbox (POST /documents or POST /inbox-items); an answer links no document.',
  pitfalls: [
    'Exactly one of option_id and text; both or neither answers 400.',
    'A question already answered or closed answers 409 COMPANY_QUESTION_ALREADY_ENDED; one of another company 404 COMPANY_QUESTION_NOT_FOUND.',
    'A service account\'s key is refused (403): an answer is a person\'s own.',
    'Idempotency-Key is required: a retry with the same key answers the first call\'s result instead of a 409.',
  ],
  example: {
    request: { option_id: 'more_licenses' },
    response: {
      data: {
        question_id: '6f1c2a40-0000-4000-8000-000000000001',
        status: 'answered',
        answered_at: '2026-11-19T09:12:00.000Z',
        fact_id: '2a3b4c5d-0000-4000-8000-000000000001',
        fact: 'Leverantören drog 4 990 kr den 3 november, mer än vanligt. Vad har ändrats? Svar: Fler licenser',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'questions:write',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { body: AnswerBody },
  response: {
    success: dataEnvelope(AnswerResult),
    errorCodes: ['COMPANY_QUESTIONS_OFF', 'COMPANY_QUESTION_NOT_FOUND', 'COMPANY_QUESTION_ALREADY_ENDED'],
  },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'questions.answer',
  async (request, ctx, { params }) => {
    const { id } = await params
    if (ctx.serviceAccount) {
      return v1ErrorResponseFromCode('FORBIDDEN', ctx.log, {
        requestId: ctx.requestId,
        messageSv: 'Ett tjänstekonto kan inte svara på frågor: ett svar är en persons eget.',
        messageEn: 'A service account cannot answer questions: an answer is a person\'s own.',
        details: { code: 'PERSON_KEY_REQUIRED' },
      })
    }
    const raw = await readV1JsonBody(request, ctx)
    if (!raw.ok) return raw.response
    const parsed = AnswerBody.safeParse(raw.body)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    // The wrapper checked the membership: the service role reads and writes, filtered by company_id.
    const answered = await answerAsPerson(ctx.supabase, ctx.supabase, {
      companyId: ctx.companyId!,
      questionId: id,
      optionId: parsed.data.option_id ?? null,
      text: parsed.data.text ?? null,
      userId: ctx.userId,
      locale: parsed.data.locale ?? 'sv',
      door: API_DOOR,
    })
    return ok(
      {
        question_id: answered.question.question_id,
        status: 'answered' as const,
        answered_at: answered.question.answered_at,
        fact_id: answered.fact_id,
        fact: answered.fact,
      },
      { requestId: ctx.requestId },
    )
  },
  { requireIdempotencyKey: true },
)
