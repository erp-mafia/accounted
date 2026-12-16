import type { NextResponse } from 'next/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'

type FormLog = Parameters<typeof errorResponseFromCode>[1]

export type FormRead = { ok: true; form: FormData } | { ok: false; response: NextResponse }

/**
 * The request body as a form, or the 400 REQUEST_FORM_UNREADABLE answer when
 * it cannot be read as one.
 *
 * request.formData() throws a TypeError on a multipart body with no boundary,
 * one cut off before its end, or a body that is not a form at all. Left to a
 * route's catch-all, that throw became a 500 for what is the request's own
 * fault.
 *
 * ```ts
 * const read = await readFormOr400(request, log, requestId)
 * if (!read.ok) return read.response
 * const formData = read.form
 * ```
 */
export async function readFormOr400(request: Request, log: FormLog, requestId?: string): Promise<FormRead> {
  try {
    return { ok: true, form: await request.formData() }
  } catch (error) {
    return {
      ok: false,
      response: errorResponseFromCode('REQUEST_FORM_UNREADABLE', log, {
        requestId,
        reason: `request body is not a readable form: ${error instanceof Error ? error.message : String(error)}`,
      }),
    }
  }
}
