/**
 * What the settings section "Attest" reads and writes beside the policy: the
 * members who can be picked as attesters, their attest limits
 * (company_attest_limits), the company's projects for the förattest per
 * project and the substitutes that have not ended (#192), the company's
 * suppliers for the attest per supplier, whether the
 * signed-in user may edit the policy, and the user's own switch for the
 * attest mail (notification_settings.attest_request_email_enabled, per
 * person, default on).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isCompanyAdmin } from '@/lib/auth/require-write'
import { createServiceClient } from '@/lib/supabase/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  loadAttestLimits,
  loadAttestPolicy,
  loadAttestSubstitutes,
  loadAttestSuppliers,
  loadProjectValues,
  type AttestProjectValue,
  type AttestSupplierValue,
} from './attest-policy-read'
import type { AttestPolicy } from './attest-policy'
import { loadAttestPeople } from './attest-service'
import { isAttestRole } from '@/lib/auth/invoicer-role'

export interface AttestCandidate {
  user_id: string
  name: string | null
  email: string | null
  role: 'owner' | 'admin' | 'member' | 'viewer' | 'attester'
}

export interface AttestSettingsView {
  policy: AttestPolicy
  /** Members who may be attesters (isAttestRole): everyone who may write, and viewers and attesters, who attest only what the policy asks of them. */
  candidates: AttestCandidate[]
  /** The attest limit in SEK per person (null = no limit); someone missing has none. */
  limits: Record<string, number | null>
  /** The company's projects (dimension 6), for the förattest per project. */
  projects: AttestProjectValue[]
  /** The company's suppliers, by name, for the attest per supplier. */
  suppliers: AttestSupplierValue[]
  /** Substitutes that run now or later, soonest first. */
  substitutes: Array<{ id: string; user_id: string; substitute_user_id: string; starts_on: string; ends_on: string; active: boolean }>
  /** The signed-in user: anyone names their own substitute. */
  user_id: string
  /** Owners and admins edit the policy; everyone else reads it. */
  can_edit: boolean
  /** The signed-in user's own switch for the attest mail. */
  mail_enabled: boolean
  /** Kontantmetoden has no attest step: the section says so. */
  accounting_method: string | null
}

export async function loadAttestSettingsView(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
): Promise<AttestSettingsView> {
  const service = createServiceClient()
  const today = todayIsoStockholm()
  // read-error-ignored: the user's own mail switch as the page shows it; unread, it shows on, the default
  const [policy, limits, substitutes, projects, suppliers, canEdit, { data: members, error: membersError }, { data: prefs }, { data: settings, error: settingsError }] = await Promise.all([
    loadAttestPolicy(supabase, companyId, today),
    loadAttestLimits(supabase, companyId),
    loadAttestSubstitutes(supabase, companyId, today),
    loadProjectValues(supabase, companyId),
    loadAttestSuppliers(supabase, companyId),
    isCompanyAdmin(supabase, companyId),
    service.from('company_members').select('user_id, role').eq('company_id', companyId),
    supabase.from('notification_settings').select('attest_request_email_enabled').eq('user_id', userId).maybeSingle(),
    supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
  ])
  if (membersError) throw membersError
  // Kontantmetoden hides the policy form: unread, a cash company would be offered one.
  if (settingsError) throw settingsError
  const attesters = ((members ?? []) as Array<{ user_id: string; role: string }>).filter((m) => isAttestRole(m.role))
  const people = await loadAttestPeople(service, companyId, attesters.map((m) => m.user_id))
  return {
    policy,
    candidates: attesters.map((m) => ({
      ...(people.get(m.user_id) ?? { user_id: m.user_id, name: null, email: null }),
      role: m.role as AttestCandidate['role'],
    })),
    limits: Object.fromEntries(limits),
    projects,
    suppliers,
    substitutes: substitutes.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      substitute_user_id: row.substitute_user_id,
      starts_on: row.starts_on,
      ends_on: row.ends_on,
      active: row.starts_on <= today,
    })),
    user_id: userId,
    can_edit: canEdit,
    mail_enabled: (prefs as { attest_request_email_enabled?: boolean | null } | null)?.attest_request_email_enabled !== false,
    accounting_method: (settings as { accounting_method?: string | null } | null)?.accounting_method ?? null,
  }
}

/** Switch the attest mail on or off for the signed-in user: their own notification_settings row (RLS: own row only). */
export async function saveAttestMailPreference(supabase: SupabaseClient, userId: string, enabled: boolean): Promise<void> {
  const { error } = await supabase
    .from('notification_settings')
    .upsert({ user_id: userId, attest_request_email_enabled: enabled }, { onConflict: 'user_id' })
  if (error) throw error
}
