/**
 * Åtkomst in the byrå cockpit: everyone and everything that reaches the
 * byrå's clients, on one page. The byrå's own people and the connections
 * they made (AI sign-ins, API keys), the service accounts homed at a client,
 * and the clients' own people and connections, with what the byrå limits for
 * its own connections (connection_limits; saved by ./connection-limits.ts).
 *
 * For the byrå's owners and the admins who reach every client: the people
 * who manage the team. The
 * reads of keys, company lists and names go through the service role,
 * because a key is readable by its own person only; every read is keyed by
 * the team's live clients or by the people who are members of them, both
 * read on the person's own session first, so nothing outside the byrå's
 * clients is read. No key, hash or token is read: a key is shown by its
 * name, its kind and what it may do. A client's own Användare reads one
 * number from the same derivation (byraConnectionsReaching): how many of the
 * byrå's connections reach it, on the service client, keyed by that client
 * and its byrå.
 *
 * A person's key reaches a client when its person is a member of the client
 * and the key's company list lets it in (lib/auth/api-keys
 * allowlistReachesCompany, the rule every call is let in by). A service
 * account's key reaches the client it is homed in. A key that reaches none
 * of the byrå's clients is left out.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { allowlistReachesCompany, credentialActor } from '@/lib/auth/api-keys'
import { partnerClientNames, partnerSlugOf } from '@/lib/auth/oauth-partner-clients'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { getByraMembership, type ClientOverview } from '@/lib/clients/fetch-client-overview'
import { runsByra } from '@/lib/company/member-company-access'
import { fetchCompanySettingsNames } from '@/lib/company/settings-names'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { parseLimitLevels } from '@/lib/permissions/connection-limits'
import { loadTestClient, type TestClient } from './test-client'
import {
  connectionPermissionStates,
  connectionReach,
  limitedStates,
  managesByra,
  NO_LIMITS,
  readOnlyEverywhere,
  type ConnectionLimitSet,
  type ConnectionPermission,
  type ConnectionReach,
  type PermissionState,
} from './access-model'

/** Which side of the byrå a person or connection is on. */
export type AccessSide = 'byra' | 'client'

export interface AccessPerson {
  userId: string
  name: string
  side: AccessSide
  /** The byrå role (owner, admin, member) on the byrå's side; the company role on the client's. */
  role: string
  companyIds: string[]
}

export interface AccessConnection {
  id: string
  side: AccessSide
  /** credentialActor's type: an AI sign-in, a key a person made, a service account. */
  actorType: 'mcp_oauth' | 'api_key' | 'service_account'
  actorLabel: string
  /** The person it acts for: the key's person, a service account's sponsor. */
  personId: string
  personName: string | null
  companyIds: string[]
  /** A test key: its writes are dry runs. */
  test: boolean
  /** Paused: by its own person everywhere (agent_identities.paused_at), or by the byrå at its clients. */
  paused: boolean
  /** Paused by its own person, which only they can lift. */
  pausedByPerson: boolean
  /** Read-only at every client it reaches (its company list says read). */
  readOnly: boolean
  lastUsedAt: string | null
  createdAt: string
  /** The key's per-minute limit: a call past it waits a minute. */
  rateLimitRpm: number
  /** What the key gives, before the byrå's limits. */
  granted: Record<ConnectionPermission, PermissionState>
  /** What it may do at the byrå's clients: the key's, narrowed by the limit for every client. */
  permissions: Record<ConnectionPermission, PermissionState>
  reach: ConnectionReach
  /** What the byrå limits, and whether it may: its own people's connections only. */
  limits: ConnectionLimitSet
  mayLimit: boolean
}

export type ByraAccess =
  | {
      allowed: true
      team: { id: string; name: string }
      role: ClientOverview['role']
      clients: Array<{ id: string; name: string }>
      people: AccessPerson[]
      connections: AccessConnection[]
      /** The byrå's test client (lib/byra/test-client.ts), null when it has none. */
      testClient: TestClient | null
    }
  | { allowed: false; team: { id: string; name: string }; role: ClientOverview['role'] }

interface KeyRow {
  id: string
  user_id: string
  name: string
  client: string | null
  scopes: string[] | null
  mode: string | null
  rate_limit_rpm: number | null
  last_used_at: string | null
  created_at: string
  company_id: string | null
  service_account_id: string | null
  agent_identity_id: string | null
}

const KEY_SELECT = 'id, user_id, name, client, scopes, mode, rate_limit_rpm, last_used_at, created_at, company_id, service_account_id, agent_identity_id'

const ROLE_ORDER: Record<string, number> = { owner: 0, admin: 1, member: 2, invoicer: 3, attester: 4, viewer: 5 }

function sortPeople(people: AccessPerson[]): AccessPerson[] {
  return people.sort((a, b) => (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) || a.name.localeCompare(b.name, 'sv'))
}

function sortConnections(connections: AccessConnection[]): AccessConnection[] {
  const last = (c: AccessConnection) => Date.parse(c.lastUsedAt ?? '') || 0
  return connections.sort((a, b) => last(b) - last(a) || a.actorLabel.localeCompare(b.actorLabel, 'sv'))
}

/**
 * The clients a person's key reaches: those where its person is a member,
 * narrowed by the key's company list (none reaches all of them).
 */
export function keyReach(memberOf: readonly string[], allowlist: readonly string[] | null | undefined): string[] {
  return memberOf.filter((companyId) => allowlistReachesCompany(allowlist, companyId))
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/**
 * What the byrå limits, by agent identity. Null while the table is not there
 * (the code shipped before its migration): nothing is limited then, and
 * nothing can be. Throws when the read fails or a level is not understood, so
 * the page never shows a connection as freer than it is.
 */
async function loadLimitSets(service: SupabaseClient, teamId: string): Promise<Map<string, ConnectionLimitSet> | null> {
  type Row = { agent_identity_id: string; company_id: string | null; paused: boolean; levels: unknown }
  let rows: Row[]
  try {
    rows = await fetchAllRows<Row & { id: string }>(({ from, to }) =>
      service.from('connection_limits').select('id, agent_identity_id, company_id, paused, levels').eq('team_id', teamId).order('id', { ascending: true }).range(from, to),
    )
  } catch (error) {
    if (isMissingTableError(error as { code?: string })) return null
    throw error
  }
  const sets = new Map<string, ConnectionLimitSet>()
  for (const row of rows) {
    const levels = parseLimitLevels(row.levels)
    if (!levels) throw new Error('connection_limits: a stored level is not understood')
    const set = sets.get(row.agent_identity_id) ?? { paused: false, levels: {}, exceptions: [] }
    if (row.company_id === null) sets.set(row.agent_identity_id, { ...set, paused: row.paused, levels })
    else sets.set(row.agent_identity_id, { ...set, exceptions: [...set.exceptions, { companyId: row.company_id, paused: row.paused, levels }] })
  }
  return sets
}

/**
 * The byrå's access picture for the person. Null when they are not a member
 * of a byrå team; `allowed: false` for a member who does not manage it.
 * Throws when a read fails.
 */
export async function loadByraAccess(
  supabase: SupabaseClient,
  service: SupabaseClient,
  userId: string,
): Promise<ByraAccess | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership) return null
  const team = { id: membership.teamId, name: membership.teamName }
  if (!managesByra(membership.role)) return { allowed: false, team, role: membership.role }

  // The team's live clients, on the person's session (whoever runs the byrå reaches every one).
  const companies = await fetchAllRows<{ id: string; name: string }>(({ from, to }) =>
    supabase
      .from('companies')
      .select('id, name')
      .eq('team_id', membership.teamId)
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const companyIds = companies.map((c) => c.id)
  const settingsNames = new Map((await fetchCompanySettingsNames(supabase, companyIds)).map((row) => [row.company_id, row.company_name]))
  const clients = companies
    .map((c) => ({ id: c.id, name: settingsNames.get(c.id) || c.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'))

  const { people, connections } = await accessPicture(supabase, service, team.id, companyIds)
  return {
    allowed: true,
    team,
    role: membership.role,
    clients,
    people: sortPeople(people),
    connections: sortConnections(connections),
    testClient: await loadTestClient(service, membership.teamId),
  }
}

/**
 * The people and connections that reach the given clients of a byrå team,
 * and what each connection may do there: Åtkomst's picture, and the one
 * derivation of which connections reach a client. `reader` reads the team's
 * people and the clients' members (the person's own session on Åtkomst, the
 * service client for one client's count); keys, company lists, identities,
 * limits and names are read through `service`. Throws when a read fails.
 */
async function accessPicture(
  reader: SupabaseClient,
  service: SupabaseClient,
  teamId: string,
  companyIds: string[],
): Promise<{ people: AccessPerson[]; connections: AccessConnection[]; managers: Set<string> }> {
  const [teamRows, memberRows] = await Promise.all([
    reader.from('team_members').select('user_id, role, all_companies').eq('team_id', teamId),
    readInSlices<{ company_id: string; user_id: string; role: string }>(companyIds, async (slice) => ({
      data: await fetchAllRows<{ id: string; company_id: string; user_id: string; role: string }>(({ from, to }) =>
        reader.from('company_members').select('id, company_id, user_id, role').in('company_id', slice).order('id', { ascending: true }).range(from, to),
      ),
      error: null,
    })),
  ])
  if (teamRows.error) throw teamRows.error
  if (memberRows.error) throw memberRows.error

  const team = (teamRows.data ?? []) as Array<{ user_id: string; role: string; all_companies: boolean | null }>
  const teamRole = new Map(team.map((m) => [m.user_id, m.role]))
  // Which clients each person is a member of, and their role at each.
  const memberOf = new Map<string, string[]>()
  const companyRole = new Map<string, string>()
  for (const row of memberRows.data) {
    pushTo(memberOf, row.user_id, row.company_id)
    if (!companyRole.has(row.user_id)) companyRole.set(row.user_id, row.role)
  }
  const peopleIds = [...new Set([...teamRole.keys(), ...memberOf.keys()])]

  // Keys: the live keys of these people, and the service accounts' keys homed at a client.
  const [personKeys, accountKeys, accounts] = await Promise.all([
    readInSlices<KeyRow>(peopleIds, async (slice) => ({
      data: await fetchAllRows<KeyRow>(({ from, to }) =>
        service
          .from('api_keys')
          .select(KEY_SELECT)
          .in('user_id', slice)
          .is('service_account_id', null)
          .is('revoked_at', null)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    })),
    readInSlices<KeyRow>(companyIds, async (slice) => ({
      data: await fetchAllRows<KeyRow>(({ from, to }) =>
        service
          .from('api_keys')
          .select(KEY_SELECT)
          .in('company_id', slice)
          .not('service_account_id', 'is', null)
          .is('revoked_at', null)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    })),
    readInSlices<{ id: string; name: string; sponsor_user_id: string; company_id: string }>(companyIds, (slice) =>
      service.from('service_accounts').select('id, name, sponsor_user_id, company_id').in('company_id', slice).is('revoked_at', null),
    ),
  ])
  if (personKeys.error) throw personKeys.error
  if (accountKeys.error) throw accountKeys.error
  if (accounts.error) throw accounts.error

  const accountById = new Map(accounts.data.map((a) => [a.id, a]))
  const keys = [...personKeys.data, ...accountKeys.data.filter((k) => k.service_account_id && accountById.has(k.service_account_id))]
  const keyIds = keys.map((k) => k.id)
  const identityIds = [...new Set(keys.map((k) => k.agent_identity_id).filter((id): id is string => !!id))]

  const partnerSlugs = keys.map((k) => partnerSlugOf(k.client)).filter((slug): slug is string => slug !== null)
  const [lists, identities, partnerNames, limitSets] = await Promise.all([
    readInSlices<{ api_key_id: string; company_id: string; access: string }>(keyIds, async (slice) => ({
      data: await fetchAllRows<{ api_key_id: string; company_id: string; access: string }>(({ from, to }) =>
        service
          .from('api_key_companies')
          .select('api_key_id, company_id, access')
          .in('api_key_id', slice)
          .order('api_key_id', { ascending: true })
          .order('company_id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    })),
    readInSlices<{ id: string; paused_at: string | null }>(identityIds, (slice) => service.from('agent_identities').select('id, paused_at').in('id', slice)),
    // A partner's connection is named by the partner (a failed read names it as an AI connection).
    partnerSlugs.length > 0 ? partnerClientNames(service, partnerSlugs) : Promise.resolve(new Map<string, string>()),
    loadLimitSets(service, teamId),
  ])
  if (lists.error) throw lists.error
  if (identities.error) throw identities.error

  const allowlist = new Map<string, string[]>()
  const access = new Map<string, Map<string, 'read' | 'write'>>()
  for (const row of lists.data) {
    pushTo(allowlist, row.api_key_id, row.company_id)
    const perKey = access.get(row.api_key_id) ?? new Map<string, 'read' | 'write'>()
    perKey.set(row.company_id.toLowerCase(), row.access === 'read' ? 'read' : 'write')
    access.set(row.api_key_id, perKey)
  }
  const paused = new Set(identities.data.filter((i) => i.paused_at).map((i) => i.id))

  const names = await resolvePersonNames(service, [...peopleIds, ...accounts.data.map((a) => a.sponsor_user_id)])
  const nameOf = (id: string) => names.get(id) ?? null
  const sideOf = (id: string): AccessSide => (teamRole.has(id) ? 'byra' : 'client')

  const people: AccessPerson[] = peopleIds
    .filter((id) => teamRole.has(id) || (memberOf.get(id)?.length ?? 0) > 0)
    .map((id) => ({
      userId: id,
      name: nameOf(id) ?? '',
      side: sideOf(id),
      role: teamRole.get(id) ?? companyRole.get(id) ?? 'member',
      companyIds: memberOf.get(id) ?? [],
    }))

  const connections: AccessConnection[] = []
  for (const key of keys) {
    const account = key.service_account_id ? (accountById.get(key.service_account_id) ?? null) : null
    const reach = account ? [account.company_id] : keyReach(memberOf.get(key.user_id) ?? [], allowlist.get(key.id))
    if (reach.length === 0) continue
    const actor = credentialActor({
      apiKeyName: key.name,
      client: key.client,
      clientName: partnerNames.get(partnerSlugOf(key.client) ?? '') ?? null,
      serviceAccount: account ? { id: account.id, name: account.name } : null,
    })
    const readOnly = readOnlyEverywhere(reach, access.get(key.id) ?? null)
    const limits = (key.agent_identity_id && limitSets?.get(key.agent_identity_id)) || NO_LIMITS
    const granted = connectionPermissionStates({
      kind: actor.type === 'service_account' ? 'service_account' : actor.type === 'mcp_oauth' ? 'oauth' : 'manual',
      scopes: key.scopes,
      companyAccess: readOnly ? 'read' : 'write',
    })
    const permissions = limitedStates(granted, { paused: false, levels: limits.levels })
    const pausedByPerson = key.agent_identity_id ? paused.has(key.agent_identity_id) : false
    const person = account ? account.sponsor_user_id : key.user_id
    connections.push({
      id: key.id,
      side: sideOf(person),
      actorType: actor.type,
      actorLabel: actor.label,
      personId: person,
      personName: nameOf(person),
      companyIds: reach,
      test: key.mode === 'test',
      paused: pausedByPerson || limits.paused,
      pausedByPerson,
      readOnly,
      lastUsedAt: key.last_used_at,
      createdAt: key.created_at,
      rateLimitRpm: key.rate_limit_rpm ?? 100,
      granted,
      permissions,
      reach: connectionReach(permissions),
      limits,
      mayLimit: limitSets !== null && sideOf(person) === 'byra' && key.agent_identity_id !== null,
    })
  }

  // The team's people who run the byrå, and so may open Åtkomst.
  const managers = new Set(team.filter(runsByra).map((m) => m.user_id))
  return { people, connections, managers }
}

/** Åtkomst filtered to one client: where a byrå's owner or admin sees who reaches it. */
export function byraAccessHref(companyId: string): string {
  return `/byra/access?${new URLSearchParams({ client: companyId }).toString()}`
}

export interface ByraReach {
  teamId: string
  teamName: string
  /** The byrå's own connections (agents, API keys, service accounts) that reach the company. */
  connections: number
  /** Whether the person asking runs the byrå (runsByra), and so may open its Åtkomst. */
  viewerManagesByra: boolean
}

/**
 * Who of the byrå reaches one of its clients, for the client's own Användare:
 * how many of the byrå's own connections reach the company, the connections
 * on the byrå's side of Åtkomst filtered to that client, by the same
 * derivation (accessPicture). Null when the company is not a byrå's client.
 * Only the count leaves here: names and keys never do. SERVICE client: the
 * person asking is a member of the company, not necessarily of the byrå, and
 * every read is keyed by this company and its byrå. Throws when a read fails.
 */
export async function byraConnectionsReaching(service: SupabaseClient, companyId: string, viewerId: string): Promise<ByraReach | null> {
  const { data: company, error } = await service.from('companies').select('team_id').eq('id', companyId).maybeSingle()
  if (error) throw error
  const teamId = (company as { team_id: string | null } | null)?.team_id ?? null
  if (!teamId) return null
  const { data: team, error: teamError } = await service.from('teams').select('id, name, kind').eq('id', teamId).maybeSingle()
  if (teamError) throw teamError
  const byra = team as { id: string; name: string | null; kind: string } | null
  if (!byra || byra.kind !== 'byra') return null

  const { connections, managers } = await accessPicture(service, service, byra.id, [companyId])
  return {
    teamId: byra.id,
    teamName: byra.name ?? '',
    connections: connections.filter((c) => c.side === 'byra' && c.companyIds.includes(companyId)).length,
    viewerManagesByra: managers.has(viewerId),
  }
}
