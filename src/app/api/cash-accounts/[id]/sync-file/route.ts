import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { syncFetchedStatement } from '@/lib/bank-browser/sync-statement'
import { UUID_RE } from '@/lib/invariants/uuid'

const MAX_FILE = 10 * 1024 * 1024

/**
 * POST /api/cash-accounts/[id]/sync-file (multipart, field "file"): "Synka från fil" for a bank
 * account without a connection. The statement goes straight into this account like a sync
 * (format recognised from the file, the statement's own account checked against this one, rows
 * already stored skipped); no review step. The answer counts what came in.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'cash_accounts.sync_file',
  async (request, ctx, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'ACCOUNT_NOT_FOUND' }, { status: 404 })
    const form = await request.formData().catch(error => { ctx.log.info('Invalid bank-file upload body', { error }); return null })
    const file = form?.get('file')
    if (!(file instanceof File)) return errorResponseFromCode('BANK_FILE_NO_FILE', ctx.log, { requestId: ctx.requestId })
    if (file.size > MAX_FILE) {
      return errorResponseFromCode('BANK_FILE_TOO_LARGE', ctx.log, { requestId: ctx.requestId, details: { sizeMb: +(file.size / 1024 / 1024).toFixed(1) } })
    }
    const outcome = await syncFetchedStatement(
      { supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log, role: ctx.role },
      { file: await file.arrayBuffer(), cashAccountId: id, filename: file.name || 'kontoutdrag.csv' },
    )
    if (!outcome.ok && ['ACCOUNT_LOOKUP_FAILED', 'ACCOUNT_NOT_FOUND', 'BANK_FILE_UNREADABLE'].includes(outcome.code)) {
      return NextResponse.json({ error: outcome.code }, { status: outcome.code === 'ACCOUNT_LOOKUP_FAILED' ? 500 : 400 })
    }
    if (!outcome.ok) {
      ctx.log.warn('file sync refused', { code: outcome.code })
      return errorResponseFromCode(outcome.code, ctx.log, {
        requestId: ctx.requestId,
        ...(outcome.details ? { details: outcome.details } : {}),
        ...(outcome.messageSv ? { messageSv: outcome.messageSv, messageEn: outcome.messageEn } : {}),
      })
    }
    return NextResponse.json({ data: outcome.data })
  },
  { requireWrite: true },
)
