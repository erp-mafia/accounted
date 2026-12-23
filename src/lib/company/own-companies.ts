import type { SupabaseClient } from '@supabase/supabase-js'
import { orderCompanyCopies } from '@/lib/company/company-copies'
import { ofLiveCompanies } from '@/lib/company/live-company'

/** A live company the user belongs to, in the shape POST /api/company/check-org-number answers. */
export interface OwnCompany {
  id: string
  /** The display name (company_settings), else the stored one. */
  name: string
  /** The user's role there (company_members.role). */
  role: string
  created_at: string | null
}

type EmbeddedCompany = {
  id: string
  name: string
  created_at: string | null
  company_settings: { company_name: string | null } | { company_name: string | null }[] | null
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
 * Asked when the number is given, so the journey can stop there, and again
 * right before the company is created. A failed read throws: "could not
 * check" is not "none".
 */
export async function ownCompaniesWithOrgNumber(
  supabase: SupabaseClient,
  userId: string,
  orgNumber: string,
): Promise<OwnCompany[]> {
  // Inner: a membership whose company does not match is left out.
  const { data, error } = await ofLiveCompanies(
    supabase
      .from('company_members')
      .select('role, companies!inner(id, name, created_at, org_number, archived_at, company_settings(company_name))')
      .eq('user_id', userId)
      .eq('companies.org_number', orgNumber),
  )
  if (error) throw error

  const matches = ((data ?? []) as unknown as MembershipRow[]).flatMap((row) => {
    const company = one(row.companies)
    if (!company) return []
    const displayName = one(company.company_settings)?.company_name?.trim()
    return [{ id: company.id, name: displayName || company.name, role: row.role, createdAt: company.created_at }]
  })
  return orderCompanyCopies(matches).map(({ createdAt, ...company }) => ({ ...company, created_at: createdAt }))
}
