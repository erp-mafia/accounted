/**
 * GET /api/v1/companies/{companyId}/reports/general-ledger
 *
 * Per-account journal-line ledger (huvudbok). Returns every posted line in
 * the period grouped by account, with running balances. Accepts
 * `account_from`/`account_to` to drill into a range, `from_date`/`to_date`
 * for a date window inside the period (kontoanalys), and the P&L-safe
 * `dim_no`/`dim_code` filter, one value or several together
 * (lib/reports/dimension-filter.ts).
 */

import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import {
  loadPeriodFromQuery,
  loadRangeFromQuery,
  safeGenerate,
  ReportPeriodQueryShape,
  ReportDateRangeQueryShape,
  ReportDimensionSelectionQueryShape,
} from '@/lib/api/v1/report-period'
import { v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { generateGeneralLedger } from '@/lib/reports/general-ledger'
import { dimensionFilterPartialView, parseDimensionSelectionParams } from '@/lib/reports/dimension-filter'

const GeneralLedgerResponse = z.unknown()

// Documents what the handler reads: it validates the account bounds, the
// date window and the dimension pair itself. withApiV1 names any other
// parameter in X-Ignored-Query-Params (report query gate).
const LedgerQuery = z.object({
  ...ReportPeriodQueryShape,
  account_from: z
    .string()
    .regex(/^\d{3,8}$/)
    .optional()
    .describe('Lowest account number to include (inclusive), 3-8 digits, e.g. 3000.'),
  account_to: z
    .string()
    .regex(/^\d{3,8}$/)
    .optional()
    .describe('Highest account number to include (inclusive), 3-8 digits, e.g. 3999.'),
  ...ReportDateRangeQueryShape,
  ...ReportDimensionSelectionQueryShape,
})

registerEndpoint({
  operation: 'reports.general-ledger',
  method: 'GET',
  path: '/api/v1/companies/:companyId/reports/general-ledger',
  summary: 'General ledger (huvudbok) for a fiscal period.',
  description:
    'Returns every posted journal line in the period grouped by account, with opening / running / closing balances. Supports optional `account_from` and `account_to` query parameters to limit the report to an account range (e.g. ?account_from=3000&account_to=3999 for revenue-only), `from_date` and `to_date` to limit it to a date window inside the period, and `dim_no` + `dim_code` to keep only the lines tagged with one dimension value, or with any of several when `dim_code` is repeated (the answer then carries `dimension_filter` and `partial_view`).',
  useWhen:
    'You\'re reconciling a specific account or range (bank account drilldown, revenue audit, expense investigation) and need every voucher-line that hit the account.',
  doNotUseFor:
    'Period totals only (use /reports/trial-balance). Specific transaction lookup (use /journal-entries/{id}).',
  pitfalls: [
    '`period_id` is required.',
    'Account ranges are inclusive on both bounds. `account_from=3000` includes 3000; `account_to=3999` includes 3999.',
    'Lines with `status != \'posted\'` (drafts, reversed) are excluded.',
    'With `dim_no` + `dim_code` (always together) the opening_balance is scoped to the filter too: the IB lines tagged with that value (`partial_view.opening_balances` is `dimension_scoped`, and `partial_view.opening_balances_included` is true). A project (dimension 6) opens at its carried balance; a dimension that resets annually (e.g. kostnadsställe, dimension 1) opens at 0, and so do the VAT accounts (26xx), whose IB is never split per project. Running and closing balances are that IB plus the tagged lines\' movements.',
    'With several `dim_code` the balances and totals are those values\' together and every line is listed once. `dimension_filter` then holds a list, `{"1": ["KS01", "KS02"]}`; for one value it is a string, `{"1": "KS01"}`.',
    'With `from_date`, the lines before it roll into each account\'s opening_balance, so the running balance at the window start equals the full-period ledger\'s. `period` in the answer is the window, not the fiscal year. The window must lie inside the fiscal period: a range spanning two räkenskapsår is two calls.',
    'A query parameter it does not document (e.g. from, a misspelled from_date) is not applied: the answer names it in the X-Ignored-Query-Params header. A dimension filter is always applied or refused, never ignored.',
  ],
  example: {
    response: {
      data: { period: {}, accounts: [] },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'reports:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: LedgerQuery },
  response: { success: dataEnvelope(GeneralLedgerResponse) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'reports.general-ledger',
  async (request, ctx) => {
    const url = new URL(request.url)
    const accountFrom = url.searchParams.get('account_from') || undefined
    const accountTo = url.searchParams.get('account_to') || undefined

    // BAS account numbers are 4 digits today but extensible to 5 / 6 in
    // sub-account schemes (kostställen). Pattern allows 3-8 to leave room
    // without accepting arbitrary strings. OWASP V2.2: bound the values
    // before they reach the report generator's downstream queries.
    const accountRe = /^\d{3,8}$/
    if (accountFrom && !accountRe.test(accountFrom)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'account_from', message: 'Expected 3-8 digit account number.' },
      })
    }
    if (accountTo && !accountRe.test(accountTo)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'account_to', message: 'Expected 3-8 digit account number.' },
      })
    }

    // Same parser as the dashboard route: a half pair or a bad code is a
    // 400, never a quietly unfiltered ledger.
    const dimFilter = parseDimensionSelectionParams(url.searchParams)
    if (!dimFilter.ok) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { fields: ['dim_no', 'dim_code'], message: dimFilter.error },
      })
    }
    const dimensions = dimFilter.dimensions

    const period = await loadPeriodFromQuery(request, {
      supabase: ctx.supabase,
      companyId: ctx.companyId!,
      requestId: ctx.requestId,
      log: ctx.log,
    })
    if (!period.ok) return period.response

    // Same validator as the dashboard route: inside the räkenskapsår and
    // from_date <= to_date, otherwise 400.
    const dateWindow = await loadRangeFromQuery(request, period.period, ctx)
    if (!dateWindow.ok) return dateWindow.response
    const { fromDate, toDate } = dateWindow.range
    const options = {
      ...(dimensions ? { dimensions } : {}),
      ...(fromDate ? { fromDate } : {}),
      ...(toDate ? { toDate } : {}),
    }

    const gen = await safeGenerate(
      () =>
        generateGeneralLedger(
          ctx.supabase,
          ctx.companyId!,
          period.period.id,
          accountFrom,
          accountTo,
          Object.keys(options).length > 0 ? options : undefined,
        ),
      { log: ctx.log, requestId: ctx.requestId, reportName: 'general-ledger' },
    )
    if (!gen.ok) return gen.response

    // Under a filter the generator scopes IB to the tagged IB lines; say so.
    return ok(
      dimensions
        ? {
            ...gen.result,
            dimension_filter: dimensions,
            partial_view: dimensionFilterPartialView(dimensions, { scopedOpeningBalances: true }),
          }
        : gen.result,
      { requestId: ctx.requestId },
    )
  },
)
