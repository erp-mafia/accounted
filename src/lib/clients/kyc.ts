/**
 * A byrå's kundkännedom per client company (public.byra_client_kyc, migration
 * 20261207001500): read the records of one client, the record in force of
 * each client for the list, and make a new record.
 *
 * Everything runs on the person's own session, so the table's RLS decides who
 * reaches which client (byra_task_clients: a member of the byrå team and of
 * the client company; to write, not as a viewer) and its guards set who and
 * when and the beneficial owner link. A record is never edited: a new one
 * supersedes it. The client's own users outside the byrå never read it (Lag
 * 2017:630 4 kap. 9 §), so nothing here is meant for a company-scoped surface.
 * The team's owners and admins also read the records of a former client, one
 * that left the team or was deleted, with the beneficial owner assessment each
 * links to (20261207150000, 5 kap. 3 §). The only service-role reads are the
 * authors' names (profiles RLS is self-only), a former client's name
 * (companies RLS leaves a deleted company out), the client's org number for
 * the register check (./register-check), and what the client is set up for and
 * its books say (./kyc-books), each for the ids read under RLS.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { effectiveOrgNumber } from '@/lib/company/org-number'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { loadClientBooks } from './kyc-books'
import { loadLinkedRegisterChecks, loadRegisterCheck } from './register-check'
import {
  KYC_IDENTITY_METHODS,
  KYC_RISK_LEVELS,
  KYC_TEXT_MAX_LENGTH,
  type ClientKycAnswer,
  type ClientKycView,
  type ClientSetUp,
  type FormerKycClient,
  type KycBeneficialOwners,
  type KycBooks,
  type KycIdentityMethod,
  type KycRecord,
  type KycRiskLevel,
  type KycSummary,
} from './kyc-fields'

const log = createLogger('clients/kyc')

const requiredText = z.string().trim().min(1).max(KYC_TEXT_MAX_LENGTH)
const optionalText = z
  .string()
  .trim()
  .max(KYC_TEXT_MAX_LENGTH)
  .nullish()
  .transform((value) => (value ? value : null))

/**
 * Body of POST /api/clients/:companyId/kyc. A yes to the PEP question says
 * what was done (3 kap. 19 §), and the method "other" says which; a note to a
 * no is dropped, as the table keeps none.
 */
export const KycCreateSchema = z
  .object({
    risk_level: z.enum(KYC_RISK_LEVELS),
    risk_reason: requiredText,
    pep: z.boolean(),
    pep_note: optionalText,
    purpose: requiredText,
    identity_methods: z
      .array(z.enum(KYC_IDENTITY_METHODS))
      .min(1)
      .max(KYC_IDENTITY_METHODS.length)
      .transform((methods) => [...new Set(methods)]),
    identity_note: optionalText,
  })
  .superRefine((value, ctx) => {
    if (value.pep && !value.pep_note) {
      ctx.addIssue({ code: 'custom', path: ['pep_note'], message: 'Say what was done when the answer to the PEP question is yes' })
    }
    if (value.identity_methods.includes('other') && !value.identity_note) {
      ctx.addIssue({ code: 'custom', path: ['identity_note'], message: 'Say how identity was checked when the method is other' })
    }
  })
  .transform((value) => ({ ...value, pep_note: value.pep ? value.pep_note : null }))

export type KycCreateInput = z.infer<typeof KycCreateSchema>

const RECORD_COLUMNS =
  'id, company_id, risk_level, risk_reason, pep, pep_note, purpose, identity_methods, identity_note, beneficial_owner_assessment_id, created_by, created_at'

interface KycRow {
  id: string
  company_id: string
  risk_level: KycRiskLevel
  risk_reason: string
  pep: boolean
  pep_note: string | null
  purpose: string
  identity_methods: KycIdentityMethod[]
  identity_note: string | null
  beneficial_owner_assessment_id: string | null
  created_by: string | null
  created_at: string
}

interface AssessmentRow {
  id: string
  assessed_on: string
  conclusion: KycBeneficialOwners['conclusion']
  owners: unknown
}

const ASSESSMENT_COLUMNS = 'id, assessed_on, conclusion, owners'

function ownersOf(row: AssessmentRow): KycBeneficialOwners {
  const owners = Array.isArray(row.owners) ? (row.owners as Array<{ party_id?: unknown; name?: unknown } | null>) : []
  // Each person once: somebody with two grounds stands there twice, and two people can share a name.
  const byPerson = new Map(owners.map((o) => [o?.party_id ?? o?.name, typeof o?.name === 'string' ? o.name.trim() : '']))
  return {
    assessment_id: row.id,
    assessed_on: row.assessed_on,
    conclusion: row.conclusion,
    names: [...byPerson.values()].filter((name) => name.length > 0),
  }
}

/** The day in Sweden a record was made: the server renders the list in UTC, the browser in Swedish time. */
function madeOn(createdAt: string): string {
  return todayIsoStockholm(new Date(createdAt))
}

/** Where a client is: the byrå team and the client company, both cleared by the caller. */
export interface KycScope {
  teamId: string
  companyId: string
}

/**
 * One client's kundkännedom: every record of the team for it, newest first,
 * each with the beneficial owner assessment and the register check it links to
 * and its author's name, and the company's latest of each now (what a new
 * record links to). For a former client (`former`) the latest are not read: it takes
 * no new record, and the caller reads only the assessments its records link
 * to, so the newest of those is no answer to what the company has now. A
 * failed read throws.
 */
export async function loadClientKyc(
  supabase: SupabaseClient,
  service: SupabaseClient,
  scope: KycScope,
  { former = false }: { former?: boolean } = {},
): Promise<ClientKycView> {
  // The table's own write rule (a viewer of the client reads but writes none), asked rather than restated.
  const writableRead = Promise.resolve(
    supabase.rpc('byra_task_clients', { p_for_write: true }).eq('team_id', scope.teamId).eq('company_id', scope.companyId),
  )
  // What a new assessment starts from is read by the service role, so only for a caller who may make one: a
  // team member who only handles the client's invoices sees the client, never what its books say.
  const forAssessor = async <T>(read: () => Promise<T>): Promise<T | null> => (mayWrite(await writableRead) ? read() : null)
  const [rows, latest, writable, answer, register, setUp, books] = await Promise.all([
    fetchAllRows<KycRow>(({ from, to }) =>
      supabase
        .from('byra_client_kyc')
        .select(RECORD_COLUMNS)
        .eq('team_id', scope.teamId)
        .eq('company_id', scope.companyId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
    ),
    former
      ? { data: [], error: null }
      : supabase
          .from('beneficial_owner_assessments')
          .select(ASSESSMENT_COLUMNS)
          .eq('company_id', scope.companyId)
          .order('assessed_on', { ascending: false })
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(1),
    writableRead,
    // A former client's too: the team's owners and admins keep reading it (5 kap. 3 §).
    latestClientAnswer(supabase, scope),
    former ? { check: null, due: false } : loadRegisterCheck(supabase, service, scope),
    former ? null : forAssessor(() => clientSetUp(service, scope.companyId)),
    former ? null : forAssessor(() => clientBooks(service, scope.companyId)),
  ])
  if (latest.error) throw new Error(`beneficial_owner_assessments read failed: ${latest.error.message}`)
  if (writable.error) throw new Error(`byra_task_clients read failed: ${writable.error.message}`)
  const current = ((latest.data ?? []) as AssessmentRow[])[0] ?? null

  const linkedIds = [...new Set(rows.map((r) => r.beneficial_owner_assessment_id).filter((id): id is string => id !== null))]
  const linked = await readInSlices<AssessmentRow>(linkedIds, (slice) =>
    supabase.from('beneficial_owner_assessments').select(ASSESSMENT_COLUMNS).eq('company_id', scope.companyId).in('id', slice),
  )
  if (linked.error) throw new Error(`beneficial_owner_assessments read failed: ${linked.error.message}`)
  const assessments = new Map(linked.data.map((a) => [a.id, ownersOf(a)]))

  const registerChecks = await loadLinkedRegisterChecks(supabase, scope, rows.map((r) => r.id))
  const canWrite = mayWrite(writable)

  const names = await resolvePersonNames(service, rows.map((r) => r.created_by))
  const records: KycRecord[] = rows.map((r) => ({
    id: r.id,
    risk_level: r.risk_level,
    risk_reason: r.risk_reason,
    pep: r.pep,
    pep_note: r.pep_note,
    purpose: r.purpose,
    identity_methods: r.identity_methods,
    identity_note: r.identity_note,
    beneficial_owners: r.beneficial_owner_assessment_id ? (assessments.get(r.beneficial_owner_assessment_id) ?? null) : null,
    register_check: registerChecks.get(r.id) ?? null,
    created_by_name: r.created_by ? (names.get(r.created_by) ?? null) : null,
    created_at: r.created_at,
    made_on: madeOn(r.created_at),
  }))
  return {
    records,
    beneficial_owners: current ? ownersOf(current) : null,
    register_check: register.check,
    register_check_due: canWrite && register.due,
    can_write: canWrite,
    client_answer: answer,
    set_up_for: setUp,
    books,
  }
}

/** The client's books, best effort: the assessment can be made without them, so a failed read leaves them out. */
async function clientBooks(service: SupabaseClient, companyId: string): Promise<KycBooks | 'none' | null> {
  try {
    return (await loadClientBooks(service, companyId, todayIsoStockholm())) ?? 'none'
  } catch (error) {
    log.warn('client books not read for kundkännedom', { companyId, message: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** Whether byra_task_clients answered that the caller may write for the client; a failed read is no. */
function mayWrite(writable: { data: unknown }): boolean {
  return Array.isArray(writable.data) && writable.data.length > 0
}

/** What the client company is set up for. Service role: the caller has cleared the client. A failed read throws. */
async function clientSetUp(service: Pick<SupabaseClient, 'from'>, companyId: string): Promise<ClientSetUp> {
  const { data, error } = await service.from('company_settings').select('vat_registered, pays_salaries').eq('company_id', companyId).maybeSingle()
  if (error) throw new Error(`company_settings read failed: ${error.message}`)
  const settings = data as { vat_registered?: boolean | null; pays_salaries?: boolean | null } | null
  return { vat: settings?.vat_registered === true, salaries: settings?.pays_salaries === true }
}

/**
 * The newest person who identified with BankID on one of the team's connect
 * links for the client, read on the caller's session (the table's RLS is the
 * team's reach, as for the records). An answer to the PEP question wins over
 * a newer identification without one. A missing table (code before its
 * migration) reads as none; another failure throws.
 */
async function latestClientAnswer(supabase: SupabaseClient, scope: KycScope): Promise<ClientKycAnswer | null> {
  const { data, error } = await supabase
    .from('client_connect_identities')
    .select('given_name, surname, signatory, pep, pep_note, answered_at, identified_at')
    .eq('team_id', scope.teamId)
    .eq('company_id', scope.companyId)
    .order('identified_at', { ascending: false })
    .limit(20)
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return null
    throw new Error(`client_connect_identities read failed: ${error.message}`)
  }
  type Row = { given_name: string; surname: string; signatory: boolean; pep: boolean | null; pep_note: string | null; answered_at: string | null; identified_at: string }
  const rows = (data ?? []) as Row[]
  const row = rows.find((r) => r.answered_at !== null) ?? rows[0]
  if (!row) return null
  return {
    name: `${row.given_name} ${row.surname}`.trim(),
    signatory: row.signatory,
    identified_on: madeOn(row.identified_at),
    pep: row.pep,
    pep_note: row.pep_note,
  }
}

/**
 * The record in force of each given client of the team (the newest), for the
 * client list; a client without one is left out. The ids must be the team's
 * clients; RLS leaves out the ones the caller does not reach. A failed read
 * throws.
 */
export async function loadLatestKycByCompany(
  supabase: SupabaseClient,
  teamId: string,
  companyIds: readonly string[],
): Promise<Record<string, KycSummary>> {
  const read = await readInSlices<Pick<KycRow, 'id' | 'company_id' | 'risk_level' | 'pep' | 'created_at'>>(companyIds, async (slice) => ({
    data: await fetchAllRows<Pick<KycRow, 'id' | 'company_id' | 'risk_level' | 'pep' | 'created_at'>>(({ from, to }) =>
      supabase
        .from('byra_client_kyc')
        .select('id, company_id, risk_level, pep, created_at')
        .eq('team_id', teamId)
        .in('company_id', slice)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
    ),
    error: null,
  }))
  if (read.error) throw new Error(`byra_client_kyc read failed: ${read.error.message}`)
  // Newest first within each slice, and a company sits in one slice: its first row is in force.
  const latest: Record<string, KycSummary> = {}
  for (const row of read.data) {
    if (latest[row.company_id]) continue
    latest[row.company_id] = { created_at: row.created_at, made_on: madeOn(row.created_at), risk_level: row.risk_level, pep: row.pep }
  }
  return latest
}

/**
 * When someone last answered the byrå's question on the team's connect link,
 * per client, for the client list: an answer with no record after it waits for
 * the byrå's assessment (awaitsAssessment, ./kyc-fields). Read on the caller's
 * session. A failed read throws.
 */
export async function loadLatestAnswerByCompany(
  supabase: SupabaseClient,
  teamId: string,
  companyIds: readonly string[],
): Promise<Record<string, string>> {
  const read = await readInSlices<{ company_id: string; answered_at: string }>(companyIds, async (slice) => ({
    data: await fetchAllRows<{ company_id: string; answered_at: string }>(({ from, to }) =>
      supabase
        .from('client_connect_identities')
        .select('company_id, answered_at')
        .eq('team_id', teamId)
        .in('company_id', slice)
        .not('answered_at', 'is', null)
        .order('answered_at', { ascending: false })
        .order('id')
        .range(from, to),
    ),
    error: null,
  }))
  if (read.error) throw new Error(`client_connect_identities read failed: ${read.error.message}`)
  const latest: Record<string, string> = {}
  for (const row of read.data) latest[row.company_id] ??= row.answered_at
  return latest
}

const FORMER_RECORD_COLUMNS = 'id, company_id, risk_level, pep, created_at, companies(id)'

/**
 * The team's records of companies that are no longer its live clients, on
 * the caller's session: the company embed, kept only while the company is on
 * the team and not deleted, is null (PostgREST's anti-join on the embed).
 * companies RLS leaves a deleted company out, so its embed is null as well.
 * Only the team's owners and admins reach such a record
 * (byra_client_kyc_select_team_admin, 20261207150000).
 */
function formerClientRecords(supabase: SupabaseClient, teamId: string) {
  return supabase
    .from('byra_client_kyc')
    .select(FORMER_RECORD_COLUMNS)
    .eq('team_id', teamId)
    .eq('companies.team_id', teamId)
    .is('companies.archived_at', null)
    .is('companies', null)
}

/**
 * Whether the team has a record of a former client, for the link to Tidigare
 * klienter: one row at most, on the caller's session. A failed read throws.
 */
export async function hasFormerKycClients(supabase: SupabaseClient, teamId: string): Promise<boolean> {
  const { data, error } = await formerClientRecords(supabase, teamId).limit(1)
  if (error) throw new Error(`byra_client_kyc read failed: ${error.message}`)
  return Array.isArray(data) && data.length > 0
}

interface FormerCompanyRow {
  id: string
  name: string
  org_number: string | null
  team_id: string | null
  archived_at: string | null
}

interface FormerSettingsRow {
  company_id: string
  company_name: string | null
  org_number: string | null
}

/**
 * The companies the team made kundkännedom of that are no longer its live
 * clients, by name, for Tidigare klienter: moved off the team, or deleted by
 * their owner. The records are read on the person's own session
 * (formerClientRecords), where only the team's owners and admins reach a
 * former client's records; a plain member's list is empty. The names and how
 * each relationship ended come from the service role, for the ids read under
 * RLS. A failed read throws.
 */
export async function loadFormerKycClients(
  supabase: SupabaseClient,
  service: Pick<SupabaseClient, 'from'>,
  teamId: string,
): Promise<FormerKycClient[]> {
  const rows = await fetchAllRows<Pick<KycRow, 'id' | 'company_id' | 'risk_level' | 'pep' | 'created_at'>>(({ from, to }) =>
    formerClientRecords(supabase, teamId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to),
  )
  // Newest first: a company's first row is its record in force.
  const latest = new Map<string, KycSummary>()
  for (const row of rows) {
    if (latest.has(row.company_id)) continue
    latest.set(row.company_id, { created_at: row.created_at, made_on: madeOn(row.created_at), risk_level: row.risk_level, pep: row.pep })
  }
  if (latest.size === 0) return []

  const ids = [...latest.keys()]
  const [companies, settings] = await Promise.all([
    readInSlices<FormerCompanyRow>(ids, (slice) => service.from('companies').select('id, name, org_number, team_id, archived_at').in('id', slice)),
    readInSlices<FormerSettingsRow>(ids, (slice) =>
      service.from('company_settings').select('company_id, company_name, org_number').in('company_id', slice),
    ),
  ])
  if (companies.error) throw new Error(`companies read failed: ${companies.error.message}`)
  if (settings.error) throw new Error(`company_settings read failed: ${settings.error.message}`)
  const settingsByCompany = new Map(settings.data.map((s) => [s.company_id, s]))

  const former: FormerKycClient[] = []
  for (const company of companies.data) {
    const kyc = latest.get(company.id)
    // A live client the caller cannot see (no membership) reads as former above: it is not one.
    if (!kyc || (company.team_id === teamId && company.archived_at === null)) continue
    // A company that left the team ended the relationship then, whatever its owner did with it later.
    const left = company.team_id !== teamId
    const own = settingsByCompany.get(company.id)
    former.push({
      companyId: company.id,
      name: own?.company_name || company.name,
      orgNumber: effectiveOrgNumber(own?.org_number, company.org_number),
      ended: left || !company.archived_at ? { kind: 'left' } : { kind: 'deleted', on: todayIsoStockholm(new Date(company.archived_at)) },
      kyc,
    })
  }
  return former.sort((a, b) => a.name.localeCompare(b.name, 'sv'))
}

export type KycWriteResult =
  | { ok: true; id: string }
  | { ok: false; code: 'FORBIDDEN' | 'NOT_FOUND'; messageSv: string; messageEn: string }

/**
 * A new record for one client, on the caller's own session: the guard names
 * the caller as its author, dates it now and links the company's latest
 * beneficial owner assessment. The refusals of RLS and the guard in words: a
 * viewer of the client (42501), a company that stopped being a client of the
 * team (22023). Any other failure is thrown, a missing table included.
 */
export async function createClientKyc(supabase: SupabaseClient, scope: KycScope, input: KycCreateInput): Promise<KycWriteResult> {
  const { data, error } = await supabase
    .from('byra_client_kyc')
    .insert({
      team_id: scope.teamId,
      company_id: scope.companyId,
      risk_level: input.risk_level,
      risk_reason: input.risk_reason,
      pep: input.pep,
      pep_note: input.pep_note,
      purpose: input.purpose,
      identity_methods: input.identity_methods,
      identity_note: input.identity_note,
    })
    .select('id')
    .single()
  if (error) {
    if (error.code === '42501') {
      return {
        ok: false,
        code: 'FORBIDDEN',
        messageSv: 'Du kan inte göra kundkännedom för den här klienten.',
        messageEn: 'You cannot record customer due diligence for this client.',
      }
    }
    if (error.code === '22023') {
      return {
        ok: false,
        code: 'NOT_FOUND',
        messageSv: 'Bolaget finns inte längre bland byråns klienter.',
        messageEn: "The company is no longer among the firm's clients.",
      }
    }
    throw error
  }
  return { ok: true, id: (data as { id: string }).id }
}
