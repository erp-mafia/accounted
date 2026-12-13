import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { commitPayImport } from '@/lib/salary/pay-import/import'
import { registerRefusalMessageSv } from '@/lib/salary/register-locks'
import { readPayImportForm } from './read-form'

/**
 * POST /api/salary/pay-import: read a pay file (PAXml or CSV) into the
 * payroll registers (lib/salary/pay-import/import.ts). FormData: `file` and
 * `decisions` (JSON), as the preview took them.
 *
 * Keeps the choices (new pay types, the sender's code mappings, the employee
 * numbers the file taught), then writes the pay inputs as the sender's whole
 * truth for the file's dates, the worked days and the absence. Every
 * register's checks run before anything is written. Reading the same file in
 * again converges on the same rows.
 */
export const POST = withRouteContext(
  'salary.pay-import.commit',
  async (request, ctx) => {
    const { log, requestId } = ctx
    const form = await readPayImportForm(request)
    if (!form.ok) return errorResponseFromCode(form.code, log, { requestId, details: form.details })

    const result = await commitPayImport(ctx, { text: form.text, decisions: form.decisions })
    if (!result.ok) {
      const details = result.code === 'INTERNAL_ERROR' ? undefined : result.details
      const messageSv = registerRefusalMessageSv(result.code, result.details, 'dashboard') ?? undefined
      return errorResponseFromCode(result.code, log, { requestId, details, messageSv })
    }
    return NextResponse.json({ data: result.data })
  },
  { requireWrite: true },
)
