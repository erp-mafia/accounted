import { NextResponse } from 'next/server'
import { withServiceCronContext } from '@/lib/api/with-cron-context'
import { runEmployeeReportsWaitingMail } from '@/lib/operations/employee-reports-waiting-mail'

export const maxDuration = 300

/**
 * GET /api/salary/employee-reports/waiting-mail/cron, Monday to Friday at
 * 06:40 UTC (07:40 Stockholm in winter; vercel.json, the Docker crontab).
 * Tells a company's owners and admins by mail that employees have sent in
 * something new for approval: expenses with a receipt, absence, worked time
 * and pay additions. At most one mail per working day and company, and only
 * when something came in since the last one
 * (lib/operations/employee-reports-waiting-mail.ts).
 */
export const GET = withServiceCronContext('cron.employee_reports_waiting_mail', async (_request, ctx) => {
  const result = await runEmployeeReportsWaitingMail(ctx.supabase, ctx.log)
  ctx.log.info('employee reports mail summary', { ...result })
  return NextResponse.json(result)
})
