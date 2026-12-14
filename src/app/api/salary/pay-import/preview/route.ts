import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { previewPayImport } from '@/lib/salary/pay-import/import'
import { registerRefusalMessageSv } from '@/lib/salary/register-locks'
import { readPayImportForm } from '../read-form'

/**
 * POST /api/salary/pay-import/preview: what a pay file (PAXml or CSV) would
 * become in the payroll registers, with nothing written
 * (lib/salary/pay-import). FormData: `file`, and `decisions` (JSON) with the
 * choices made so far for codes and people the file names that need one.
 *
 * Answers the plan: the people matched, each code's route and resolution,
 * the worked days, absence and pay inputs it gives, what is left out and
 * why, and what still needs a choice (blocking). With nothing blocking, the
 * registers' own dry runs answer too: a lock a salary run holds on the
 * file's dates comes back as refusal, with its sentence. A POST for the file;
 * it writes nothing, but it is for the members who can read the file in: a
 * viewer cannot, so a viewer does not have files parsed either.
 */
export const POST = withRouteContext(
  'salary.pay-import.preview',
  async (request, { supabase, companyId, log, requestId }) => {
    const form = await readPayImportForm(request)
    if (!form.ok) return errorResponseFromCode(form.code, log, { requestId, details: form.details })

    const result = await previewPayImport({ supabase, companyId, log }, { text: form.text, decisions: form.decisions })
    if (!result.ok) {
      const details = result.code === 'INTERNAL_ERROR' ? undefined : result.details
      return errorResponseFromCode(result.code, log, { requestId, details })
    }
    const refusal = result.data.refusal
    return NextResponse.json({
      data: {
        ...result.data,
        filename: form.filename,
        refusal: refusal && {
          code: refusal.code,
          details: refusal.code === 'INTERNAL_ERROR' ? undefined : refusal.details,
          message:
            registerRefusalMessageSv(refusal.code, refusal.details, 'dashboard') ??
            getErrorEntry(refusal.code)?.message_sv ??
            null,
        },
      },
    })
  },
  { requireWrite: true },
)
