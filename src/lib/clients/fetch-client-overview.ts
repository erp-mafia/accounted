/**
 * Byrå cockpit aggregation (WL-14): one overview row per client company.
 *
 * Read-first by design (WL-09): every query here is a cross-membership READ,
 * which RLS already allows via user_company_ids(); nothing writes. Queries
 * are GROUPED across all client company ids (a handful of queries total,
 * never N-per-company):
 *
 *   1. byrå team membership (teams.kind = 'byra')
 *   2. client companies (companies.team_id = byrå team)
 *   3. display names/org numbers (company_settings) and the byrå's own
 *      customer numbers and year-end clients (companies.byra_client_number,
 *      byra_annual_client)
 *   4. unbooked transactions (canonical lib/worklist book_transaction predicate)
 *   5. the documents of the open inbox items (lib/documents/inbox-item-state.ts), as the
 *      worklist counts them
 *   6. open deadlines (status-engine semantics)
 *   7. latest posted verifikat per company (embedded order+limit, one query)
 *
 * Steps 3-7 are fetchOverviewRowsForCompanies, shared with the portfolio
 * reads (lib/portfolio/overview.ts), which bring their own company list: a
 * membership scope instead of a byrå team. fetchAllRows guards every query
 * that can exceed PostgREST's 1000-row cap.
 */

import { chunk as chunked } from '@/lib/utils'
import { runsByra } from '@/lib/company/member-company-access'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { INBOX_ITEM_DOCUMENT_HOLD, isOpenInboxItem, whereInboxItemOpen, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { createLogger } from '@/lib/logger'
import { switchCampaign, switchStatesForCompanies } from '@/lib/bank-feed/switch-campaign'
import { loadAttestQueues } from '@/lib/supplier-invoices/attest-queues'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { filterOpenDeadlines } from '@/lib/deadlines/open'
import {
  clientBankSwitchFrom,
  countByCompany,
  groupDeadlinesByCompany,
  pickNextDeadlines,
  sortClientRows,
  type ClientOverviewRow,
  type DeadlineRowInput,
} from '@/lib/clients/aggregate'

export type ByraRole = 'owner' | 'admin' | 'member'

export interface ByraMembership {
  teamId: string
  teamName: string
  /**
   * What the person is in everything that spans the byrå's clients: an admin
   * limited to chosen clients is a member there (runsByra). The one to ask
   * unless the matter is a client the person reaches, or a new one.
   */
  role: ByraRole
  /**
   * The role as the team has it, limited or not. For what concerns one client
   * the person reaches, and for bringing in a new one.
   */
  teamRole: ByraRole
}

export interface ClientOverview {
  team: { id: string; name: string }
  /** The caller's role in what spans the byrå's clients (ByraMembership.role). */
  role: ByraRole
  /** The caller's role as the team has it: gates the create action (WL-15). */
  teamRole: ByraRole
  clients: ClientOverviewRow[]
}

/** The company identity fetchOverviewRowsForCompanies needs per row. */
export interface OverviewCompanyInput {
  id: string
  name: string
  org_number: string | null
}

export interface OverviewRowsOptions {
  /**
   * Also return each row's open deadlines (`deadlines`, earliest first,
   * capped per company). Off by default so the byrå cockpit payload stays
   * exactly what it was; the portfolio deadline-kind filter needs it.
   */
  includeDeadlines?: boolean
  /**
   * Also return each row's state in the bank connection switch campaign
   * (`bankSwitch`), when the campaign is on. The byrå cockpit asks for it;
   * the portfolio reads keep their payload.
   */
  includeBankSwitch?: boolean
  /**
   * Also return each row's attest queues (`attest`): waiting for the
   * client's attest and ready to pay. The byrå client list asks for it; the
   * portfolio reads and the byrå home keep their payload.
   */
  includeAttest?: boolean
}

/** Max ids per PostgREST .in() filter (mirrors lib/worklist IN_CLAUSE_CHUNK). */
const IN_CLAUSE_CHUNK = 150

const log = createLogger('clients/fetch-client-overview')

interface ByraMembershipRow {
  team_id: string
  role: string
  all_companies: boolean | null
  teams: { id: string; name: string; kind: string } | null
}

/**
 * The caller's byrå team membership, or null for non-byrå users. When a user
 * somehow belongs to several byrå teams the earliest-created team wins
 * (deterministic, mirrors ensure_user_team's tie-break).
 *
 * A failed read throws: it is not an answer that the caller has no byrå, so
 * a cockpit page shows the error boundary's Försök igen instead of
 * redirecting a byrå member to the start page.
 */
export async function getByraMembership(
  supabase: SupabaseClient,
  userId: string,
): Promise<ByraMembership | null> {
  const { data, error } = await supabase
    .from('team_members')
    .select('team_id, role, all_companies, teams:team_id!inner(id, name, kind, created_at)')
    .eq('user_id', userId)
    .eq('teams.kind', 'byra')
    .order('created_at', { ascending: true })

  if (error) {
    log.error('byrå membership read failed', { error: error.message })
    throw new Error(`byrå membership read failed: ${error.message}`)
  }
  if (!data || data.length === 0) return null

  const row = data[0] as unknown as ByraMembershipRow
  const teamRole = row.role === 'owner' || row.role === 'admin' ? row.role : 'member'
  return {
    teamId: row.team_id,
    teamName: row.teams?.name ?? '',
    role: runsByra(row) ? teamRole : 'member',
    teamRole,
  }
}

/**
 * Aggregate the client overview for the caller's byrå team. Returns null when
 * the user is not a byrå team member (the route maps that to 403, the page to
 * a redirect).
 */
export async function fetchClientOverview(
  supabase: SupabaseClient,
  userId: string,
  options: Pick<OverviewRowsOptions, 'includeAttest'> = {},
): Promise<ClientOverview | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership) return null

  // 2. Client companies: everything hanging on the byrå team, archived
  // excluded. RLS additionally scopes this to companies the caller can read
  // (team sync makes every byrå member a member of every client company).
  const companies = await fetchAllRows<OverviewCompanyInput>(({ from, to }) =>
    supabase
      .from('companies')
      .select('id, name, org_number')
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )

  if (companies.length === 0) {
    return {
      team: { id: membership.teamId, name: membership.teamName },
      role: membership.role,
      teamRole: membership.teamRole,
      clients: [],
    }
  }

  return {
    team: { id: membership.teamId, name: membership.teamName },
    role: membership.role,
    teamRole: membership.teamRole,
    clients: await fetchOverviewRowsForCompanies(supabase, companies, { includeBankSwitch: true, includeAttest: options.includeAttest }),
  }
}

/**
 * One urgency-sorted overview row per given company (steps 3-7 above). The
 * caller owns the company list and its authorization: every id passed in
 * is queried as-is, so it must already be membership-checked.
 */
export async function fetchOverviewRowsForCompanies(
  supabase: SupabaseClient,
  companies: OverviewCompanyInput[],
  options: OverviewRowsOptions = {},
): Promise<ClientOverviewRow[]> {
  if (companies.length === 0) return []

  const companyIds = companies.map((c) => c.id)
  const idChunks = chunked(companyIds, IN_CLAUSE_CHUNK)

  // 3. Current display names + settings org numbers (companies.name can be
  // stale; the dashboard layout uses the same source).
  const settingsRows: Array<{
    company_id: string
    company_name: string | null
    org_number: string | null
  }> = []
  for (const chunk of idChunks) {
    const { data, error } = await supabase
      .from('company_settings')
      .select('company_id, company_name, org_number')
      .in('company_id', chunk)
    if (error) throw new Error(error.message)
    settingsRows.push(...(data ?? []))
  }
  const settingsByCompany = new Map(settingsRows.map((s) => [s.company_id, s]))

  // The byrå's own customer number per client (crm#1279), and which clients it
  // marks as year-end clients. Read here rather than from the caller's company
  // list so the cockpit and the portfolio doors (v1, MCP client_overview)
  // carry the number alike. Best-effort, like the bank switch column: a failed
  // read leaves its own column empty rather than failing the whole overview,
  // and an unread type is unknown, never "ongoing".
  const clientNumberByCompany = new Map<string, string>()
  const annualByCompany = new Map<string, boolean>()
  for (const chunk of idChunks) {
    const [numbers, types] = await Promise.all([
      supabase.from('companies').select('id, byra_client_number').in('id', chunk),
      supabase.from('companies').select('id, byra_annual_client').in('id', chunk),
    ])
    if (numbers.error) log.warn('client number lookup failed', { error: numbers.error.message })
    if (types.error) log.warn('client type lookup failed', { error: types.error.message })
    for (const row of (numbers.data ?? []) as Array<{ id: string; byra_client_number: string | null }>) {
      if (row.byra_client_number) clientNumberByCompany.set(row.id, row.byra_client_number)
    }
    for (const row of (types.data ?? []) as Array<{ id: string; byra_annual_client: boolean }>) {
      annualByCompany.set(row.id, row.byra_annual_client)
    }
  }

  // 4. Unbooked transactions: the canonical predicate (is_business IS NULL
  // AND is_ignored = false; see lib/worklist/types.ts book_transaction).
  const unbookedRows: Array<{ company_id: string }> = []
  for (const chunk of idChunks) {
    const rows = await fetchAllRows<{ id: string; company_id: string }>(({ from, to }) =>
      supabase
        .from('transactions')
        .select('id, company_id')
        .in('company_id', chunk)
        .is('is_business', null)
        .eq('is_ignored', false)
        .order('id', { ascending: true })
        .range(from, to),
    )
    unbookedRows.push(...rows)
  }
  const unbookedByCompany = countByCompany(unbookedRows)

  // 5. The documents of the open inbox items, each once, as the worklist
  // counts them (lib/worklist inbox_document).
  const openDocuments = new Map<string, { company_id: string }>()
  for (const chunk of idChunks) {
    const rows = await fetchAllRows<DocumentHoldRow & { id: string; company_id: string; document_id: string }>(({ from, to }) =>
      whereInboxItemOpen(
        supabase
          .from('invoice_inbox_items')
          .select(`id, company_id, document_id, ${INBOX_ITEM_DOCUMENT_HOLD}`)
          .in('company_id', chunk)
          .not('document_id', 'is', null),
      )
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows.map(withDocumentHold).filter(isOpenInboxItem)) openDocuments.set(row.document_id, row)
  }
  const inboxByCompany = countByCompany([...openDocuments.values()])

  // 6. Open deadlines across all clients, then the earliest per company with
  // the 14-day ACTION_NEEDED semantics (lib/deadlines/status-engine.ts).
  const deadlineRows: DeadlineRowInput[] = []
  for (const chunk of idChunks) {
    const rows = await fetchAllRows<DeadlineRowInput & { id: string }>(({ from, to }) =>
      filterOpenDeadlines(
        supabase
          .from('deadlines')
          .select('id, company_id, title, due_date, tax_deadline_type, status')
          .in('company_id', chunk),
      )
        .in('status', ['upcoming', 'action_needed', 'in_progress', 'overdue'])
        .order('id', { ascending: true })
        .range(from, to),
    )
    deadlineRows.push(...rows)
  }
  const nextDeadlineByCompany = pickNextDeadlines(deadlineRows)
  const deadlinesByCompany = options.includeDeadlines
    ? groupDeadlinesByCompany(deadlineRows)
    : null

  // 7. Latest posted verifikat date per company: ONE query using PostgREST's
  // per-parent embedded order + limit (lateral join under the hood), instead
  // of N latest-entry queries.
  const lastBookedByCompany = new Map<string, string>()
  for (const chunk of idChunks) {
    const { data, error } = await supabase
      .from('companies')
      .select('id, journal_entries(entry_date)')
      .in('id', chunk)
      .eq('journal_entries.status', 'posted')
      .order('entry_date', { referencedTable: 'journal_entries', ascending: false })
      .limit(1, { referencedTable: 'journal_entries' })
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as Array<{
      id: string
      journal_entries: Array<{ entry_date: string }> | null
    }>) {
      const entryDate = row.journal_entries?.[0]?.entry_date
      if (entryDate) lastBookedByCompany.set(row.id, entryDate)
    }
  }

  // 8. The bank connection switch campaign, when it is on: one grouped read
  // of the clients' live bank connections plus the door for the batch
  // (lib/bank-feed/switch-campaign.ts). Best-effort: a failed read leaves
  // the column empty rather than failing the cockpit.
  let switchStates: Awaited<ReturnType<typeof switchStatesForCompanies>> | null = null
  if (options.includeBankSwitch && switchCampaign().on) {
    switchStates = await switchStatesForCompanies(supabase, companyIds).catch((error) => {
      log.warn('bank switch states read failed; the column stays empty', { error })
      return null
    })
  }

  // 9. The attest queues (lib/supplier-invoices/attest-queues.ts), the same
  // definition as the client company's own Att göra row. Best-effort, like
  // the bank switch column: a failed read leaves the columns empty.
  let attestQueues: Awaited<ReturnType<typeof loadAttestQueues>> | null = null
  if (options.includeAttest) {
    attestQueues = await loadAttestQueues(supabase, companyIds, todayIsoStockholm()).catch((error) => {
      log.warn('attest queues lookup failed', { error: error instanceof Error ? error.message : String(error) })
      return null
    })
  }

  const rows: ClientOverviewRow[] = companies.map((company) => {
    const settings = settingsByCompany.get(company.id)
    const row: ClientOverviewRow = {
      companyId: company.id,
      name: settings?.company_name || company.name,
      orgNumber: effectiveOrgNumber(settings?.org_number, company.org_number),
      clientNumber: clientNumberByCompany.get(company.id) ?? null,
      annualClient: annualByCompany.get(company.id) ?? null,
      unbookedCount: unbookedByCompany.get(company.id) ?? 0,
      inboxCount: inboxByCompany.get(company.id) ?? 0,
      nextDeadline: nextDeadlineByCompany.get(company.id) ?? null,
      lastBookedDate: lastBookedByCompany.get(company.id) ?? null,
    }
    if (deadlinesByCompany) row.deadlines = deadlinesByCompany.get(company.id) ?? []
    if (switchStates) row.bankSwitch = clientBankSwitchFrom(switchStates.get(company.id))
    if (attestQueues) row.attest = attestQueues.get(company.id) ?? null
    return row
  })

  return sortClientRows(rows)
}
