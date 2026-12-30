import { lookupCompanyInRegistry } from '@/lib/company-lookup/registry-lookup'
import type { CompanyLookupResult } from '@/lib/company-lookup/types'
import { createLogger } from '@/lib/logger'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('company.registry-snapshot')

/**
 * The company register's answer about a company, as it is kept with the
 * company: `companies.tic_snapshot`, and when it was given in
 * `tic_snapshot_fetched_at`.
 *
 * What reads it takes it as the register's word: the legal form, the
 * registration day, the annual reports registered. So the answer kept is the
 * one the server was given, and the server stores it with its own client. A
 * door says that the register is to be asked, never what it answered.
 *
 * Two answers are kept, both through storeRegistryAnswer: the single lookup
 * when a company is created (registryAnswer, for createCompanyCore), and the
 * whole company profile (ensureTicSnapshot in lib/agent/composer/tic-fetch.ts).
 * In the database, reset_company_for_migration copies the answer a company has
 * to the company it is started over as.
 */

/** Setting a company up never waits longer than this for the register. */
export const REGISTRY_ANSWER_DEADLINE_MS = 5_000

/**
 * What the register says about an org number, for a company being set up:
 * one lookup, charged to onboarding. The person setting it up has normally
 * just looked the number up, and the shared response cache answers it again.
 * A company picked from a name search is the exception: that number has not
 * been looked up, and costs one call.
 *
 * Best effort: null when the register does not know the number, cannot be
 * asked here, or takes longer than the deadline. The company is set up
 * without its answer then, as when the person types the facts.
 */
export async function registryAnswer(
  orgNumber: string | null | undefined,
  opts: { deadlineMs?: number } = {},
): Promise<CompanyLookupResult | null> {
  if (!orgNumber) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), opts.deadlineMs ?? REGISTRY_ANSWER_DEADLINE_MS)
  })
  const lookup = lookupCompanyInRegistry(orgNumber, { purpose: 'onboarding_lookup', subject: null })
    .then((outcome) => (outcome.status === 'found' ? outcome.result : null))
    .catch((err: unknown) => {
      log.warn('registry lookup failed', { error: err instanceof Error ? err.message : String(err) })
      return null
    })
  try {
    return await Promise.race([lookup, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Keeps an answer with the company it is about, as given now. The write goes
 * past the companies row policy, so the caller has settled that the company's
 * stored answer may be replaced.
 *
 * Best effort: a write that fails leaves what was stored, and is logged.
 */
export async function storeRegistryAnswer(
  companyId: string,
  answer: CompanyLookupResult | Record<string, unknown>,
): Promise<void> {
  try {
    const { error } = await createServiceClient()
      .from('companies')
      .update({
        tic_snapshot: answer,
        tic_snapshot_fetched_at: new Date().toISOString(),
      })
      .eq('id', companyId)
    if (error) log.warn('registry answer not stored', { error: error.message, companyId })
  } catch (err) {
    log.warn('registry answer not stored', { error: err instanceof Error ? err.message : String(err), companyId })
  }
}
