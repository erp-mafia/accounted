import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { companyOrgNumber } from '@/lib/company/org-number'
import { normalizeOrgNumber } from '@/lib/invariants/org-number'
import { guardSandbox } from '@/lib/sandbox/guard'
import { createLogger } from '@/lib/logger'

const log = createLogger('bank-browser/start-checks')

/**
 * What every bank-browser login is started with: the company's organisation number, which the
 * login and the exported file are checked against. Refused before the worker is asked:
 * - a sandbox company: a live BankID session reaches the real bank (lib/sandbox/guard.ts);
 * - a company without a valid number: the shared reader (settings first, then the company row,
 *   10 digits) and the check digit, so a session never binds a number the settings rule would
 *   let the company replace.
 * Answers the response to return, or the 10-digit number.
 */
export async function bankSessionOrganizationNumber(supabase: SupabaseClient, companyId: string): Promise<string | Response> {
  const blocked = await guardSandbox(supabase, companyId)
  if (blocked) return blocked
  let stored: string | null
  try {
    stored = await companyOrgNumber(supabase, companyId)
  } catch (error) {
    log.warn('company organisation number read failed', { companyId, error: error instanceof Error ? error.message : String(error) })
    return Response.json({ error: 'COMPANY_LOOKUP_FAILED' }, { status: 500 })
  }
  const organizationNumber = normalizeOrgNumber(stored)
  if (!organizationNumber) return Response.json({ error: 'COMPANY_NUMBER_REQUIRED' }, { status: 400 })
  return organizationNumber
}
