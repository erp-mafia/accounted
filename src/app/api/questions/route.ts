import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { askAsByra, listQuestionPage } from '@/lib/questions/app-answer'
import { BYRA_QUESTION_ABOUT_KINDS } from '@/lib/questions/file'
import { QUESTION_LIMITS } from '@/lib/questions/types'
import { createServiceClient } from '@/lib/supabase/server'

/**
 * GET /api/questions: the active company's open questions, the oldest first,
 * each with the records it rests on as readable lines (date, name, amount,
 * link). After them the questions answered in the last 90 days, the latest
 * first, each with `answered`: the answer as the person gave it and when.
 * Then the questions closed as settled in the last 90 days, the latest
 * first, each with `settled`: the note of its close and the records the
 * close named, as the same lines. An answered and a settled question carry
 * `operations`: the staged operations linked to it (id, number, type, title,
 * status, the verifikat a committed one posted, the bank row it names with
 * its text and amount, and the file and the verifikat label its preview
 * names), read under the caller's own access to pending_operations and to
 * the bank rows. Every member may read the
 * questions. 409 COMPANY_QUESTIONS_OFF for a company the question list is
 * not switched on for.
 */
export const GET = withRouteContext('questions.list', async (_request, { supabase, companyId }) => {
  const questions = await listQuestionPage(supabase, companyId)
  return NextResponse.json({ data: questions })
})

const AskSchema = z
  .object({
    question: z.string().trim().min(1).max(QUESTION_LIMITS.maxText),
    about: z.object({ kind: z.enum(BYRA_QUESTION_ABOUT_KINDS), id: z.string().uuid() }).strict().optional(),
  })
  .strict()

/**
 * POST /api/questions: a person at the active company's accounting firm puts
 * a question to the company in plain words, optionally `about` one
 * transaction or document. Held to the list's checks and limits, and shown
 * to the company as asked by the firm (askAsByra in lib/questions/app-answer.ts).
 * Answers the question as GET lists it. 403 COMPANY_QUESTION_ASKER_NOT_BYRA
 * for anyone else.
 */
export const POST = withRouteContext(
  'questions.ask',
  async (request, { companyId, user, log }) => {
    const validation = await validateBody(request, AskSchema, { log, operation: 'questions.ask' })
    if (!validation.success) return validation.response
    const asked = await askAsByra(createServiceClient(), {
      companyId,
      userId: user.id,
      question: validation.data.question,
      about: validation.data.about ?? null,
    })
    return NextResponse.json({ data: asked }, { status: 201 })
  },
  { requireWrite: true },
)
