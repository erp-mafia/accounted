import { NextResponse } from 'next/server'
import { withCronContext } from '@/lib/api/with-cron-context'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { recheckOpenMail } from '@/extensions/general/invoice-inbox/lib/recheck-open-mail'
import { fileIntoCompany } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'

/**
 * GET /api/extensions/invoice-inbox/recheck/cron: the one-time re-check of
 * older open inbox items, for the companies the inbox_recheck_open_mail
 * switch names (lib/recheck-open-mail.ts). With no company switched on it
 * reads nothing. Scheduled every 5 minutes in vercel.json (and the generated
 * Docker crontabs).
 *
 * Overlap with a slow previous run is safe: each item is claimed before it is
 * checked, and only one run wins the claim.
 */

// A pass asks the question about at most six items a company, three at a
// time, each at most two model calls; another of the owner's companies'
// document is filed there, read after the answer (after()).
export const maxDuration = 300

export const GET = withCronContext('cron.invoice_inbox_recheck', async (_request, ctx) => {
  const supabase = createServiceClientNoCookies()
  const summary = await recheckOpenMail(supabase, fileIntoCompany, ctx.log)

  if (summary.companies.length > 0 || summary.refused) ctx.log.info('invoice inbox recheck pass', { ...summary })

  return NextResponse.json({ data: summary })
}, { requireExtension: 'invoice-inbox' })
