import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { normalizeOrgNumber } from '@/lib/company-lookup/normalize-org-number'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { validateBody } from '@/lib/api/validate'
import { CheckOrgNumberBodySchema } from '@/lib/api/schemas'
import { ownCompaniesWithOrgNumber, type OwnCompany } from '@/lib/company/own-companies'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('company/check-org-number')

/**
 * POST /api/company/check-org-number  body: { org_number }
 *
 * A read sent as POST: a sole trader's org number is the owner's personnummer,
 * and a query string is copied into request logs and error telemetry. The GET
 * form it replaced had no caller outside the onboarding journey.
 *
 * Returns `{ data: { exists, companies } }`: the live (non-archived)
 * companies with that org number that the CURRENT USER is a member of, as
 * `{ id, name, role, created_at }[]` (display name, the caller's role there),
 * oldest first (ownCompaniesWithOrgNumber). A user can hold several copies of
 * one company; the order and the created time let the onboarding stop list
 * them as a choice. Nothing about other accounts leaves the server: whether the
 * same org number exists under someone else's account is not the caller's
 * business (a company can be set up in several accounts on purpose; the
 * operator removed the "finns redan i Accounted" hint 2026-09-09).
 *
 * Org-number reuse across the platform is intentionally allowed (see
 * lib/company/actions.ts), so this is a soft "you already have it" note, NOT
 * a uniqueness gate. The create action asks the same question again before it
 * writes: by then this answer can be minutes old.
 *
 * Normalizes input with the same rule as the create action so a 12-digit form
 * still matches a stored 10-digit canonical. Returns no matches for malformed
 * input: the create action rejects that separately as `org_number_invalid`.
 */
export async function POST(request: Request) {
  // requireAuth() (not a raw getUser()) so MFA AAL2 is enforced on hosted before
  // we run the account-scoped lookup. The returned client carries the caller's
  // RLS context, which scopes the membership read below as well.
  const auth = await requireAuth()
  if (auth.error) return auth.error
  const { supabase, user } = auth

  const validation = await validateBody(request, CheckOrgNumberBodySchema)
  if (!validation.success) return validation.response

  const canonical = normalizeOrgNumber(validation.data.org_number)
  if (!canonical) {
    // Malformed input is not a duplicate of anything by definition.
    return NextResponse.json({ data: { exists: false, companies: [] } })
  }

  let companies: OwnCompany[]
  try {
    companies = await ownCompaniesWithOrgNumber(supabase, user.id, canonical)
  } catch (error) {
    log.error('org number membership read failed', toError(error))
    return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
  }

  return NextResponse.json({
    data: { exists: companies.length > 0, companies },
  })
}
