import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

/**
 * Sandbox guard: returns true if the given company is a sandbox company
 * (`company_settings.is_sandbox = true`). Used to short-circuit API routes
 * that would otherwise call paid external services (Anthropic Bedrock, the
 * Resend email API, Riksbanken FX, VIES, Skatteverket, Enable Banking, TIC).
 *
 * The sandbox is intentionally read-only against external systems: it must
 * never send a real email, charge a token, or speak to a tax authority on
 * behalf of an anonymous demo user. RLS and the `is_sandbox` flag on
 * company_settings are the single source of truth: we check it here on
 * every gated entry point so the demo can't accidentally outgrow its sandbox.
 */
export async function isSandboxCompany(
  supabase: SupabaseClient,
  companyId: string,
): Promise<boolean> {
  return (await readSandboxFlag(supabase, companyId)) === true
}

/**
 * The flag as it was read: true for a sandbox company, false for one that is
 * not (or has no settings row), and null when it could not be read. For a
 * caller that spends on the answer and takes "could not be read" as a no.
 */
export async function readSandboxFlag(
  supabase: SupabaseClient,
  companyId: string,
): Promise<boolean | null> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('is_sandbox')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return null
  return data?.is_sandbox === true
}

/**
 * isSandboxCompany for a door that something leaves through: throws when the
 * flag could not be read, so nothing leaves on a guess and a real company is
 * not told that it is a sandbox. TRANSIENT_ERROR: the caller may try again.
 */
export async function isSandboxCompanyOrThrow(
  supabase: SupabaseClient,
  companyId: string,
): Promise<boolean> {
  const sandbox = await readSandboxFlag(supabase, companyId)
  if (sandbox === null) throw Object.assign(new Error('The sandbox flag could not be read'), { code: 'TRANSIENT_ERROR' })
  return sandbox
}

/** What a sandbox user is told, on every door. */
export const SANDBOX_BLOCKED_MESSAGE_SV =
  'Inte tillgängligt i testmiljön. Skapa ett konto för att använda AI-assistenten och externa tjänster.'

/**
 * Standard 403 response for sandbox-blocked endpoints. The bilingual envelope
 * matches the rest of the app's error shape: the UI picks the right field
 * via the active locale.
 */
export function sandboxBlockedResponse(): NextResponse {
  return NextResponse.json(
    {
      error: SANDBOX_BLOCKED_MESSAGE_SV,
      error_en: 'Not available in the sandbox. Create an account to use the AI assistant and external services.',
      sandbox_blocked: true,
    },
    { status: 403 },
  )
}

/**
 * Convenience wrapper: check + return the 403 in one call. Returns the
 * NextResponse to return from the route, or `null` when the company is not
 * a sandbox and the route should proceed.
 *
 *   const blocked = await guardSandbox(supabase, companyId)
 *   if (blocked) return blocked
 */
export async function guardSandbox(
  supabase: SupabaseClient,
  companyId: string,
): Promise<NextResponse | null> {
  if (await isSandboxCompany(supabase, companyId)) {
    return sandboxBlockedResponse()
  }
  return null
}
