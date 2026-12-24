import type { SupabaseClient } from '@supabase/supabase-js'
import { orderCompanyCopies } from '@/lib/company/company-copies'
import { ofLiveCompanies } from '@/lib/company/live-company'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/** A live company the user belongs to, in the shape POST /api/company/check-org-number answers. */
export interface OwnCompany {
  id: string
  /** The display name (company_settings), else the stored one. */
  name: string
  /** The user's role there (company_members.role). */
  role: string
  created_at: string | null
}

type EmbeddedSettings = { company_name: string | null; org_number: string | null }

type EmbeddedCompany = {
  id: string
  name: string
  created_at: string | null
  org_number: string | null
  company_settings: EmbeddedSettings | EmbeddedSettings[] | null
}

type MembershipRow = {
  role: string
  companies: EmbeddedCompany | EmbeddedCompany[] | null
}

/** An embedded to-one resource, in either shape PostgREST hands it back. */
function one<T>(embedded: T | T[] | null | undefined): T | null {
  return (Array.isArray(embedded) ? embedded[0] : embedded) ?? null
}

/**
 * The live companies with this org number (canonical, 10 digits) that the
 * user is a member of, oldest first (orderCompanyCopies). Read through the
 * user's own client, so RLS (user_company_ids(), invoicer_company_ids())
 * scopes the same rows again. Nothing about other accounts is in the answer:
 * the same company may be set up in several accounts on purpose.
 *
 * The number is compared here and not in the query: a company can hold it in
 * its settings only (one migrated from another system), or as it was once
 * typed, with a hyphen or in 12 digits, and an equality on the stored column
 * misses both.
 *
 * Asked when the number is given, so the journey can stop there, and again
 * right before the company is created. A failed read throws: "could not
 * check" is not "none".
 */
export async function ownCompaniesWithOrgNumber(
  supabase: SupabaseClient,
  userId: string,
  orgNumber: string,
): Promise<OwnCompany[]> {
  const memberships = await fetchAllRows<MembershipRow>(({ from, to }) =>
    ofLiveCompanies(
      supabase
        .from('company_members')
        .select('role, companies!inner(id, name, created_at, org_number, archived_at, company_settings(company_name, org_number))')
        .eq('user_id', userId),
    )
      .order('company_id')
      .range(from, to),
  )

  const matches = memberships.flatMap((row) => {
    const company = one(row.companies)
    if (!company) return []
    const settings = one(company.company_settings)
    if (orgNumberKey(effectiveOrgNumber(settings?.org_number, company.org_number)) !== orgNumber) return []
    return [{ id: company.id, name: settings?.company_name?.trim() || company.name, role: row.role, createdAt: company.created_at }]
  })
  return orderCompanyCopies(matches).map(({ createdAt, ...company }) => ({ ...company, created_at: createdAt }))
}
