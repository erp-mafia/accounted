import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { runAbsenceBackQuestionMail } from '@/lib/salary/absence-back-question-mail'

export const maxDuration = 300

/**
 * GET /api/salary/employee-absence/back-question-mail/cron, Monday to Friday
 * at 05:35 UTC (06:35 Stockholm in winter; vercel.json, the Docker crontab).
 * Asks an employee by mail whether they are back, the first working day
 * after their sick or vab report ended, and points them to their own page
 * where the answer is given (lib/salary/absence-back-question-mail.ts).
 */
export const GET = withServiceCronContext('cron.absence_back_question_mail', async (_request, ctx) => {
  const result = await runAbsenceBackQuestionMail(ctx.supabase, ctx.log)
  ctx.log.info('back question mail summary', { ...result })
  return NextResponse.json(result)
})
