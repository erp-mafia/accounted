import type { SupabaseClient } from '@supabase/supabase-js'
import type { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { resolveEmploymentForUser, type ResolvedEmployment } from './employee-logins'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether a path segment is an id at all: anything else answers 404 before a read. */
export function isUuid(value: string): boolean {
  return UUID_RE.test(value)
}

/**
 * The first step of every employee door under /api/account/employments/[id]:
 * the signed-in person (401 without a session), then the employment id in
 * the path checked against their user id (resolveEmploymentForUser):
 * another person's id, a revoked login, an inactive employee or an archived
 * company is EMPLOYMENT_NOT_FOUND, and so is a segment that is not an id.
 * What follows runs on the service client pinned to the resolved link and
 * the same user.
 */
export async function employmentOfSignedInUser(
  employmentId: string,
  log: Parameters<typeof errorResponseFromCode>[1],
): Promise<
  | { response: NextResponse; context?: undefined }
  | { response?: undefined; context: { service: SupabaseClient; userId: string; employment: ResolvedEmployment } }
> {
  const auth = await requireAuth()
  if (auth.error) return { response: auth.error }
  if (!isUuid(employmentId)) return { response: errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log) }

  const service = createServiceClient()
  const employment = await resolveEmploymentForUser(service, auth.user.id, employmentId)
  if (!employment.ok) return { response: errorResponseFromCode(employment.code, log) }
  if (!employment.data) return { response: errorResponseFromCode('EMPLOYMENT_NOT_FOUND', log) }
  return { context: { service, userId: auth.user.id, employment: employment.data } }
}
