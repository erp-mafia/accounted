/**
 * POST /api/v1/companies/{companyId}/fiscal-periods/{id}/year-end
 *
 * Executes year-end closing for a fiscal period: runs currency revaluation,
 * posts the closing entry (books årets resultat on 8999 against 2099 for AB, eget kapital range 2010-2019 for EF).
 * Wraps lib/core/bookkeeping/year-end-service.executeYearEndClosing.
 *
 * Records an operation row and returns 202 + operation_id; callers poll
 * GET /api/v1/operations/{id}, or subscribe to the period.year_closed webhook,
 * which fires when the closing completes (operation.completed in the envelope
 * is not a deliverable webhook). The work itself runs synchronously inside
 * this request (typical year-end is <30s); a future Vercel cron worker can
 * dispatch it out-of-band by changing the initialStatus to 'queued' in
 * startOperation.
 */

import { z } from 'zod'
import { accepted } from '@/lib/api/v1/response'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { ownsFiscalPeriod } from '@/lib/api/v1/owns-fiscal-period'
import { startOperation, completeOperation, failOperation } from '@/lib/api/v1/operations'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { nothingToCloseCode } from '@/lib/core/bookkeeping/nothing-to-close'
import { ClosingRateUnavailableError } from '@/lib/bookkeeping/currency-revaluation'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { linkBasisColumns } from '@/lib/links/stamp'

const YearEndAcceptedResponse = z.object({
  operation_id: z.string().uuid(),
  type: z.literal('fiscal_periods.year_end'),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  poll_url: z.string(),
  webhook_event: z.literal('operation.completed'),
})

registerEndpoint({
  operation: 'fiscal-periods.year-end',
  method: 'POST',
  path: '/api/v1/companies/:companyId/fiscal-periods/:id/year-end',
  summary: 'Execute year-end closing (currency revaluation + closing entry).',
  description:
    'Async-operation endpoint. Runs the year-end closing flow: currency revaluation (FX gains/losses to 3960/7960), then posts the closing entry that books årets resultat on 8999 against the equity account (2099 for AB, the relevant eget-kapital account in the 2010-2019 range for enskild firma: the engine resolves which based on company.entity_type); the result accounts keep their balances. It then locks and closes the period and posts the next year\'s opening balances itself. Returns 202 with operation_id: poll GET /api/v1/operations/{id}; the period.year_closed webhook fires when the closing completes.',
  useWhen:
    'The period has ended and GET /compliance/check?type=year_end_readiness passes. Run it on an UNLOCKED period: it posts the closing entry, then locks and closes the period and generates the next year\'s IB itself, so there is no separate /lock, /close or /opening-balances step.',
  doNotUseFor:
    'Re-running year-end (per-period idempotent: fails if closing_entry_id is already set). Locking or closing the period first (/close is only a recovery path for a year-end that stopped after its closing entry).',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'Period must pass year_end_readiness checks (no drafts, no unexplained voucher gaps, trial balance balanced). The engine re-validates and aborts if not.',
    'A locked period fails the operation (YEAR_END_FAILED, the message names the lock): unlock it with POST /fiscal-periods/{id}/unlock and run year-end on the open period. Do not call /lock first.',
    'Closing entry is itself a verifikation (posted): the period must NOT already be closed.',
    'A company lock date (bookkeeping_locked_through) on or after the period\'s last day stops the year-end before anything is posted; year_end_readiness reports it. The automatic lock (auto_lock_period_days) puts the date there that many days after the year ends. Move it back with PATCH /settings/bookkeeping-lock first, with auto_lock_period_days: null while the closing is done: the automatic lock can move the date forward again the next night.',
  ],
  example: {
    response: {
      data: {
        operation_id: '0e9c…', type: 'fiscal_periods.year_end',
        status: 'queued',
        poll_url: '/api/v1/operations/0e9c…',
        webhook_event: 'operation.completed',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'bookkeeping:write',
  risk: 'high',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  response: { success: dataEnvelope(YearEndAcceptedResponse) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'fiscal-periods.year-end',
  async (_request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'fiscal_period id must be a UUID.' },
      })
    }
    const fiscalPeriodId = idParse.data

    // Ownership pre-check on the URL period: fail fast before recording
    // an operation row for a period the caller doesn't own.
    if (!(await ownsFiscalPeriod(ctx.supabase, ctx.companyId!, fiscalPeriodId))) {
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId, details: { resource: 'fiscal_period' },
      })
    }

    // Wrap startOperation in its own try/catch: same rationale as
    // currency-revaluation. A DB-unreachable failure here must NOT escape
    // as an unstructured 500.
    let operationId: string
    try {
      const started = await startOperation(
        ctx.supabase,
        {
          companyId: ctx.companyId!,
          userId: ctx.userId,
          operationType: 'fiscal_periods.year_end',
          params: { fiscal_period_id: fiscalPeriodId },
          initialStatus: 'running',
        },
        ctx.log,
      )
      operationId = started.id
    } catch (err) {
      ctx.log.error('startOperation failed for year-end', err as Error, { fiscalPeriodId })
      return v1ErrorResponseFromCode('INTERNAL_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { step: 'operation_record_create', reason: (err as Error).message ?? 'unknown' },
      })
    }

    try {
      const result = await executeYearEndClosing(
        ctx.supabase,
        ctx.companyId!,
        ctx.userId,
        fiscalPeriodId,
        // The posting port's events, while POSTING_EVENTS is on: the client closed the year.
        () => ({ linkBasis: linkBasisColumns('user_created') }),
      )
      await completeOperation(
        ctx.supabase,
        {
          id: operationId,
          result: {
            closing_entry_id: result.closingEntry?.id ?? null,
            revaluation_entry_id: result.revaluationEntry?.id ?? null,
            opening_balance_entry_id: result.openingBalanceEntry?.id ?? null,
            next_period_id: result.nextPeriod?.id ?? null,
          },
        },
        ctx.log,
      )
      return accepted(operationId, 'fiscal_periods.year_end', { requestId: ctx.requestId })
    } catch (err) {
      ctx.log.error('fiscal-periods.year-end failed', err as Error, { fiscalPeriodId, operationId })
      await failOperation(
        ctx.supabase,
        {
          id: operationId,
          error: {
            // A key with an unattended ceiling never closes a year: refused before anything posts.
            code:
              (err as { code?: unknown })?.code === 'UNATTENDED_COMMIT_LIMIT_EXCEEDED'
                ? 'UNATTENDED_COMMIT_LIMIT_EXCEEDED'
                : (nothingToCloseCode(err) ?? 'YEAR_END_FAILED'),
            message: getErrorMessage(err, { locale: 'en' }),
            ...(err instanceof ClosingRateUnavailableError ? { details: { missingRates: err.missingRates } } : {}),
          },
        },
        ctx.log,
      )
      // We've already recorded the failure on the operation row; return 202
      // so the caller polls the operation for the structured failure rather
      // than getting a different shape via direct error envelope.
      return accepted(operationId, 'fiscal_periods.year_end', { requestId: ctx.requestId })
    }
  },
  { requireIdempotencyKey: true },
)
