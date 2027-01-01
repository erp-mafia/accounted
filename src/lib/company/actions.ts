'use server'

import { cookies, headers } from 'next/headers'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import {
  BOOKS_GATE_COOKIE,
  BOOKS_GATE_MAX_AGE_SECONDS,
  shouldArmBooksGate,
} from '@/lib/onboarding/books-gate'
import { setActiveCompany } from '@/lib/company/context'
import { httpOnlyCookieOptions } from '@/lib/supabase/cookie-options'
import { revalidatePath } from 'next/cache'
import { createCompanyCore } from '@/lib/company/create-company'
import { profilesApplyOnSignup } from '@/lib/modules/signup-profile'
import { isEntityType, isEntityTypeCreatable } from '@/lib/company/entity-type'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CompanyLookupResult } from '@/lib/company-lookup/types'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { byraForNewCompany } from '@/lib/company/byra-client-question'
import { ownCompaniesWithOrgNumber, type OwnCompany } from '@/lib/company/own-companies'
import { normalizeOrgNumber } from '@/lib/invariants/org-number'
import { hasUnansweredCopy } from '@/lib/onboarding-journey/duplicate-gate'

export interface CreateCompanyFromOnboardingResult {
  companyId?: string
  registeredOffice?: string | null
  /**
   * The byrå the journey's done screen asks about ("is the company a client
   * of <byrå>?"): set when the company was created outside every byrå by the
   * owner or admin of one (byraForNewCompany); absent otherwise.
   */
  byraQuestion?: { byraName: string }
  /**
   * With error `company_exists`: every live company the user already has under
   * the number, for the journey's duplicate stop. Nothing was created.
   */
  existingCompanies?: OwnCompany[]
  error?: string
}

/**
 * Create a company from onboarding wizard data.
 *
 * This runs on the server so that if the Next.js server is unavailable when
 * the user clicks the final "Fortsätt" button, the action never reaches
 * Supabase and no ghost company is created. All operations (company,
 * membership, chart of accounts, settings, fiscal period, active company)
 * happen sequentially; if any step after company creation fails the company
 * is rolled back to avoid partial state.
 */
export async function createCompanyFromOnboarding(params: {
  teamId: string
  settings: Record<string, unknown>
  fiscalPeriod: {
    startDate: string
    endDate: string
    name: string
  }
  // What the journey's own lookup in the company register showed. Read only
  // for whether there was one: the server then asks the register itself and
  // keeps that answer in companies.tic_snapshot (createCompanyCore's
  // askRegistry), for the features that read Bolagsverket's data later.
  // Empty for manual entry paths.
  ticLookup?: CompanyLookupResult | null
  // The companies the user already has under this org number, was shown and
  // chose a separate copy beside. Any other one answers `company_exists`.
  besideCompanyIds?: string[]
  // The byrå creates a year-end client (årskund, companies.byra_annual_client).
  // Read only for a company created under a byrå team.
  annualClient?: boolean
  // No books-gate flag: whether the first-session gate arms is decided
  // server-side from the user's memberships (shouldArmBooksGate), because
  // "Lägg till företag" reaches the same journey page a new account does.
}): Promise<CreateCompanyFromOnboardingResult> {
  try {
    return await createCompanyFromOnboardingImpl(params)
  } catch (err) {
    // Defensive top-level catch: a thrown error escapes to the client as
    // an opaque Next.js server-action exception with no message in dev
    // and a redacted message in production. Logging the full error here gives
    // us a server-side trace and returns a localized fallback to the UI.
    console.error('[createCompanyFromOnboarding] unexpected error', err)
    return { error: getErrorMessage(err, { context: 'settings' }) }
  }
}

async function createCompanyFromOnboardingImpl(params: {
  teamId: string
  settings: Record<string, unknown>
  fiscalPeriod: { startDate: string; endDate: string; name: string }
  ticLookup?: CompanyLookupResult | null
  besideCompanyIds?: string[]
  annualClient?: boolean
}): Promise<CreateCompanyFromOnboardingResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return { error: 'Unauthorized' }
  }

  const entityType = params.settings.entity_type
  if (!isEntityType(entityType) || !isEntityTypeCreatable(entityType)) {
    return { error: 'Ogiltig företagsform.' }
  }

  const companyName = (params.settings.company_name as string | undefined) || 'Mitt företag'

  // Creating a company under a BYRÅ team is admin-gated (WL-15): every
  // created client company is +1 on the byrå's monthly invoice, so only team
  // owner/admin may do it. Personal-team creation is untouched. The
  // create_company_with_owner RPC enforces the same rule in the database
  // (migration 20260826130400); this check exists to return a readable error
  // instead of a raw 42501. A team the caller cannot read via RLS resolves
  // to null kind here and falls through to the RPC's own membership check.
  const { data: teamRow } = await supabase
    .from('teams')
    .select('kind')
    .eq('id', params.teamId)
    .maybeSingle()
  if ((teamRow as { kind?: string } | null)?.kind === 'byra') {
    const { data: teamMemberRow } = await supabase
      .from('team_members')
      .select('role')
      .eq('team_id', params.teamId)
      .eq('user_id', user.id)
      .maybeSingle()
    const teamRole = (teamMemberRow as { role?: string } | null)?.role
    if (teamRole !== 'owner' && teamRole !== 'admin') {
      return { error: 'Endast byråns ägare och administratörer kan skapa klientbolag.' }
    }
  }

  // The journey asked whether the user already has this company when the
  // number was given, which can be minutes ago: another tab may have created
  // it since, or a first attempt whose answer never reached the browser. So
  // it is asked again before anything is written. A copy stays allowed
  // (createCompanyCore), beside the companies the user has said yes to.
  const orgNumber = normalizeOrgNumber(params.settings.org_number as string | undefined)
  if (orgNumber) {
    const existingCompanies = await ownCompaniesWithOrgNumber(supabase, user.id, orgNumber)
    if (hasUnansweredCopy(existingCompanies, params.besideCompanyIds ?? [])) {
      return { error: 'company_exists', existingCompanies }
    }
  }

  // Brand-host signup homing (2026-08-27): when this wizard runs on an
  // invite-only brand host and the creating user is on the brand's signup
  // allowlist, the company attaches to the brand's byrå team via the
  // create_company_for_brand_signup RPC (which re-checks the allowlist).
  // Without this the company would get the personal team and the home-domain
  // rule (WL-01) would home it on the canonical domain, invisible on the
  // very brand domain the user signed up on. Only the personal-team path is
  // rerouted: an explicit byrå-team creation (the cockpit's new-client flow)
  // already passed the byrå team and stays under the WL-15 admin gate above.
  let createCompanyRow: () => PromiseLike<{ data: unknown; error: unknown }> =
    () =>
      supabase.rpc('create_company_with_owner', {
        p_name: companyName,
        p_entity_type: entityType,
        p_team_id: params.teamId,
      })
  // The brand-signup path below puts the company on the brand's byrå team.
  let homedOnBrandTeam = false

  if ((teamRow as { kind?: string } | null)?.kind !== 'byra' && user.email) {
    // Dynamic imports: this file is imported by a client component
    // (OnboardingJourney) for its action, and these two modules reach
    // node:crypto; a static import would drag Node builtins into the client
    // graph (client-node-builtin guard). Server actions always execute
    // server-side, so the dynamic import is free here.
    const [{ resolveBrandByHost }, { isEmailOnBrandAllowlist }] = await Promise.all([
      import('@/lib/branding/resolve'),
      import('@/lib/auth/brand-signup-gate'),
    ])
    const requestHeaders = await headers()
    const host =
      requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host') ?? ''
    const hostBrand = host ? await resolveBrandByHost(host) : null
    if (
      hostBrand?.signupMode === 'invite_only' &&
      (await isEmailOnBrandAllowlist(hostBrand.id, user.email))
    ) {
      const serviceClient = createServiceClient()
      homedOnBrandTeam = true
      createCompanyRow = () =>
        serviceClient.rpc('create_company_for_brand_signup', {
          p_user_id: user.id,
          p_name: companyName,
          p_entity_type: entityType,
          p_brand_id: hostBrand.id,
        })
    }
  }

  // Read before the create: afterwards the new company is itself a live
  // membership and every user would look like a returning one. teamKind is
  // the team the caller asked for: a byrå team there is the cockpit's
  // new-client flow. The brand-signup homing above moves a user's own first
  // company onto the brand's byrå team, and that user keeps the first session
  // the journey gave them before the gate moved server-side.
  const armBooksGate = shouldArmBooksGate({
    teamKind: (teamRow as { kind?: string } | null)?.kind,
    hasLiveCompany: await hasLiveCompany(supabase, user.id),
  })

  // Steps 1-5 (company + owner via RPC, org number, chart, settings, fiscal
  // period, tax deadlines, with rollback) and the register's answer after them
  // are shared with the MCP and v1 creation paths: lib/company/create-company.ts.
  const created = await createCompanyCore(
    supabase,
    {
      entityType,
      companyName,
      orgNumber: params.settings.org_number as string | undefined,
      settings: params.settings,
      fiscalPeriod: params.fiscalPeriod,
      askRegistry: Boolean(params.ticLookup),
      // Public signup (any team but a byrå's) takes the profile derived from
      // the legal form only while PROFILES_APPLY_ON_SIGNUP is on; until then
      // it is recorded as a suggestion and the company keeps Standard. A
      // byrå's client company picks its profile in the byrå's invite form.
      applyDerivedProfile: (teamRow as { kind?: string } | null)?.kind !== 'byra' && profilesApplyOnSignup(),
    },
    createCompanyRow,
  )
  if (created.error !== undefined) {
    return { error: created.error }
  }
  const newCompanyId = created.companyId

  // The client type the byrå chose before the journey. Non-fatal: the company
  // is complete without it, and the client list shows and changes the type.
  if (params.annualClient && (teamRow as { kind?: string } | null)?.kind === 'byra') {
    const { error: annualError } = await supabase
      .from('companies')
      .update({ byra_annual_client: true })
      .eq('id', newCompanyId)
    if (annualError) console.error('[createCompanyFromOnboarding] client type not saved', annualError)
  }

  // 6. Set as active company
  try {
    await setActiveCompany(supabase, user.id, newCompanyId)
  } catch (err) {
    // Non-fatal: the company was created successfully; the user can switch manually
    console.error('[createCompanyFromOnboarding] setActiveCompany failed', err)
  }

  // 7. Arm the first-session books gate for a first company only. Non-fatal:
  // without the cookie the user simply lands on Hem with the checklist.
  if (armBooksGate) {
    try {
      const cookieStore = await cookies()
      cookieStore.set(
        BOOKS_GATE_COOKIE,
        newCompanyId,
        httpOnlyCookieOptions(BOOKS_GATE_MAX_AGE_SECONDS),
      )
    } catch (err) {
      console.error('[createCompanyFromOnboarding] books gate cookie failed', err)
    }
  }

  revalidatePath('/')

  // 8. "Is the company a client of <byrå>?": asked on the done screen when the
  // company landed outside every byrå (not the cockpit's Nytt klientbolag, not
  // a brand host's byrå team) and its creator runs one. A yes takes it in
  // through the client list's own take-in route. Best-effort: a failed read
  // leaves the question out, never the company.
  let byraQuestion: CreateCompanyFromOnboardingResult['byraQuestion']
  if ((teamRow as { kind?: string } | null)?.kind !== 'byra' && !homedOnBrandTeam) {
    try {
      const byra = await byraForNewCompany(supabase, user.id)
      if (byra) byraQuestion = { byraName: byra.teamName }
    } catch (err) {
      console.error('[createCompanyFromOnboarding] byrå read for the client question failed', err)
    }
  }

  // The säte the register gave (SCB Säteskommun): the journey's summary card
  // shows it as "Säte", never the postal town.
  return { companyId: newCompanyId, registeredOffice: created.registeredOffice, byraQuestion }
}

/**
 * Whether the user is a member of at least one non-archived company. null
 * when the read failed, so the caller can tell "none" from "unknown".
 */
async function hasLiveCompany(supabase: SupabaseClient, userId: string): Promise<boolean | null> {
  const { data, error } = await supabase
    .from('company_members')
    .select('company_id, companies!inner(archived_at)')
    .eq('user_id', userId)
    .is('companies.archived_at', null)
    .limit(1)
  if (error) {
    console.error('[createCompanyFromOnboarding] membership read failed', error)
    return null
  }
  return (data ?? []).length > 0
}
