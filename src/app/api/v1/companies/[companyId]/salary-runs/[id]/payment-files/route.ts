/**
 * GET /api/v1/companies/{companyId}/salary-runs/{id}/payment-files
 *
 * Lists the archived bank payment files of a salary run, newest first, with
 * the file content inline. Every file the payment-file endpoint (or the
 * dashboard download) generates is archived as an immutable
 * salary_payment_files row before it is handed out (BFL 7 kap. 1 §,
 * seven-year retention), so this list is the record of what was actually
 * sent to the bank: a regeneration after a bank-detail change produces a new
 * row and never rewrites an old one.
 *
 * sha256 and byte_size are over the file bytes in `charset` (UTF-8 for
 * pain001, ISO 8859-1 for bg_lb), the same bytes the download sends, so a
 * copy from the bank's file channel can be verified against the archive.
 *
 * A file handed out can be sent to the bank. So none is while the bank does not
 * find a payment to one of the run's employees that nobody has looked for
 * (salary_run_like_one_not_found_at_bank), as none is made then. Whatever the
 * amounts: a file made earlier may pay others than the run would today. The MCP
 * list hands out no content and is not held.
 *
 * Cursor pagination on (generated_at DESC, id DESC).
 */

import { z } from 'zod'
import { paginated } from '@/lib/api/v1/response'
import { parsePaginationParams, PaginationQueryShape } from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import { SALARY_PAYMENT_FILE_FORMATS } from '@/lib/salary/payment/build-payment-file'
import { listSalaryPaymentFiles } from '@/lib/salary/payment/payment-file-archive'

const ArchivedSalaryPaymentFile = z.object({
  /** Id of the archived row (the payment_file_id the generate call returned). */
  payment_file_id: z.string().uuid(),
  format: z.enum(SALARY_PAYMENT_FILE_FORMATS),
  filename: z.string(),
  content_type: z.enum(['application/xml', 'text/plain']),
  /** Encoding of `content` as downloaded; sha256 and byte_size are over those bytes. */
  charset: z.enum(['utf-8', 'iso-8859-1']),
  /** Lowercase hex SHA-256 over the file bytes in `charset`. */
  sha256: z.string(),
  byte_size: z.number().int(),
  payment_date: z.string(),
  /** Employees with a positive net payout (credit transfers in the file). */
  employee_count: z.number().int(),
  total_amount: z.number(),
  generated_at: z.string(),
  /** File version: from 2 the file has new MsgId and EndToEndIds (a confirmed new version). */
  version: z.number().int(),
  /** True on the row that made the version: the earlier file was confirmed not approved at the bank. */
  previous_not_approved_confirmed: z.boolean(),
  /** The file exactly as generated. Write it to disk under `filename` in `charset`. */
  content: z.string(),
})

registerEndpoint({
  operation: 'salary-runs.payment-files.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/salary-runs/:id/payment-files',
  summary: 'List the archived bank payment files of a salary run.',
  description:
    'Returns every payment file generated for the run (ISO 20022 pain.001 or Bankgirot LB), newest first, with the file content inline. Each row is an immutable archive copy written when the file was generated (BFL 7 kap. 1 §, seven-year retention): what was handed to the bank, byte for byte. sha256 and byte_size are over `content` encoded as `charset` (UTF-8 for pain001, ISO 8859-1 for bg_lb). Cursor pagination on (generated_at, id), newest first.',
  useWhen:
    'You need the file that was actually generated earlier (to re-upload, to verify a checksum against the bank portal, or to audit what the bank received) rather than a fresh build from the run\'s current data.',
  doNotUseFor:
    'Generating a file: use POST /salary-runs/{id}/payment-file. Marking the run paid (:mark-paid) or booking it (:book). Supplier payment batches: use the supplier-invoice payment batch endpoints.',
  pitfalls: [
    'An empty list means no file has been generated for the run yet (or the run predates the archive): generate one with POST /salary-runs/{id}/payment-file.',
    'Rows are immutable and never deleted; a regeneration adds a new row. The newest row is not necessarily the one uploaded to the bank: compare sha256 with the checksum of the file you actually sent.',
    'Write `content` to disk in `charset` (pain001 as UTF-8, bg_lb as ISO 8859-1 with CRLF line endings, exactly as returned); sha256 and byte_size describe those bytes, not the JSON string.',
    'Every row carries the full file content, so page size matters for runs with many regenerations: use `limit` and the cursor.',
    'SAME_PAYMENT_NOT_FOUND_AT_BANK (409): the bank does not find an earlier payment to one of the employees, and it has probably left the account all the same. No file of the run is handed out, whatever it pays them, until a person has looked in the online bank and answered in Accounted (Betalningar, Hantera).',
  ],
  example: {
    response: {
      data: [
        {
          payment_file_id: 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0',
          format: 'pain001',
          filename: 'pain001_lon_2026-05.xml',
          content_type: 'application/xml',
          charset: 'utf-8',
          sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          byte_size: 2731,
          payment_date: '2026-05-25',
          employee_count: 3,
          total_amount: 76500,
          generated_at: '2026-05-20T08:00:00.000Z',
          version: 1,
          previous_not_approved_confirmed: false,
          content:
            '<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn>…</CstmrCdtTrfInitn></Document>',
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'payroll:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: z.object({ ...PaginationQueryShape }) },
  response: { success: listEnvelope(ArchivedSalaryPaymentFile) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string; id: string }> }>(
  'salary-runs.payment-files.list',
  async (request, ctx, params) => {
    const { id } = await params.params
    const idParse = z.string().uuid().safeParse(id)
    if (!idParse.success) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'id', message: 'Salary-run id must be a UUID.' },
      })
    }

    // The query lives in lib/salary/payment/payment-file-archive.ts, shared
    // with the MCP operation: the run is 404'd first, so an empty list means
    // "run exists, no file generated yet".
    const { limit, cursor } = parsePaginationParams(new URL(request.url))
    const result = await listSalaryPaymentFiles(ctx.supabase, {
      companyId: ctx.companyId!,
      salaryRunId: idParse.data,
      limit,
      cursor,
    })
    if (!result.ok) {
      if (result.code === 'RUN_NOT_FOUND') {
        return v1ErrorResponseFromCode('SALARY_RUN_NOT_FOUND', ctx.log, { requestId: ctx.requestId })
      }
      return v1ErrorResponse(result.cause, ctx.log, { requestId: ctx.requestId })
    }
    if (result.files.length > 0) {
      const { data: mayPayTwice, error } = await ctx.supabase.rpc('salary_run_like_one_not_found_at_bank', {
        p_company_id: ctx.companyId!,
        p_salary_run_id: idParse.data,
        p_made_earlier: true,
      })
      if (error) return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
      if (mayPayTwice !== false) {
        return v1ErrorResponseFromCode('SAME_PAYMENT_NOT_FOUND_AT_BANK', ctx.log, {
          requestId: ctx.requestId,
          messageSv: 'Banken hittar inte en tidigare betalning till en av de anställda, och den går troligen ut ändå. En äldre betalfil kan betala den igen, så ingen lämnas ut. Kolla i internetbanken och svara under Betalningar: välj Hantera på betalningen som är märkt Hittas inte hos banken.',
          messageEn: 'The bank cannot find an earlier payment to one of the employees, and it will probably go out anyway. An older payment file may pay it again, so none is handed out. Look in the online bank and answer under Payments: choose Settle on the payment marked Not found at the bank.',
          remediation: {
            description:
              'No file was handed out. The money of the earlier payment (not_found_at_bank true on GET /payment-orders), of whatever amount, has probably left, and a file made before may pay it again. Only a person can answer, in Accounted (Betalningar, Hantera), after looking in the online bank; no API call does. The same request answers the files once they have. Do not suggest paying it another way meanwhile.',
          },
        })
      }
    }

    return paginated(result.files, {
      requestId: ctx.requestId,
      nextCursor: result.nextCursor ?? undefined,
    })
  },
)
