/**
 * Writes the load test's request plan (README.md in this folder): every hot
 * endpoint with many different requests, so a cache cannot win by repetition,
 * and the malformed requests the contract lock sends. Run after prepare.ts,
 * with the production server answering on the stack's app URL:
 *
 *   npx tsx scripts/perf/load/plan.ts
 *
 * The endpoints are production's hottest by invocations (Vercel, a week to
 * 2026-12-21), read paths only: the MCP endpoint, by far the busiest, split into
 * the protocol calls and the tools agents call most, the session routes the
 * app polls, and the v1 reads integrations make. weight is each one's share; the
 * load test's mixed run weighs the endpoints by it.
 *
 * Every id is chosen by md5 order from the seeded data, so the same database
 * gives the same plan.
 */
import { Client } from 'pg'
import type { LoadSecrets } from './prepare'
import { PLAN_FILE, readJson, readLocalStack, SECRETS_FILE, writeJson } from './stack'

export type User = 'a' | 'b'
export type Auth = 'key' | 'session'

export interface PlannedRequest {
  method: 'GET' | 'POST'
  path: string
  body?: unknown
  user: User
  auth: Auth
}

export interface PlannedEndpoint {
  name: string
  /** The production route this endpoint stands for. */
  route: string
  /**
   * The endpoint's share of the planned endpoints' production traffic, in
   * parts per thousand (Vercel invocations over a week; for the MCP endpoint,
   * its methods and tools). The mixed phase shares its rate by it.
   */
  weight: number
  /**
   * Requests a second in the solo phase when the default would saturate the
   * stack rather than measure the endpoint (a request that makes 80 calls).
   */
  soloRate?: number
  requests: PlannedRequest[]
  /** Malformed variants for the contract lock: an id that is not one, a date that is not one, a missing argument. */
  badInput: PlannedRequest[]
}

export interface Plan {
  createdAt: string
  endpoints: PlannedEndpoint[]
}

const MCP = '/api/extensions/ext/mcp-server/mcp'
const BAD_UUID = 'not-a-uuid'

let rpcId = 1
function rpc(method: string, params?: unknown): unknown {
  return { jsonrpc: '2.0', id: rpcId++, method, ...(params === undefined ? {} : { params }) }
}
function tool(name: string, args: Record<string, unknown>): unknown {
  return rpc('tools/call', { name, arguments: args })
}

/** Months, quarters, years and year-to-date inside both users' data (2024 to the bench day 2026-10-22). */
function dateRanges(): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = []
  for (const year of [2024, 2025, 2026]) {
    out.push({ from: `${year}-01-01`, to: year === 2026 ? '2026-10-22' : `${year}-12-31` })
    for (const [q, end] of [
      ['01', '03-31'],
      ['04', '06-30'],
      ['07', '09-30'],
      ['10', '12-31'],
    ] as const) {
      if (year === 2026 && q === '10') continue
      out.push({ from: `${year}-${q}-01`, to: `${year}-${end}` })
    }
    for (let m = 1; m <= 12; m++) {
      if (year === 2026 && m > 9) break
      const last = new Date(Date.UTC(year, m, 0)).getUTCDate()
      const mm = String(m).padStart(2, '0')
      out.push({ from: `${year}-${mm}-01`, to: `${year}-${mm}-${last}` })
    }
  }
  return out
}

/** Deterministic pick: the i-th item of a list, cycling. */
function pick<T>(list: readonly T[], i: number): T {
  return list[i % list.length]
}

/**
 * Ids the API accepts: RFC 4122 shape (version and variant nibbles), as every
 * id production mints. The benchmark seed's ids are md5 values, most of which
 * a strict UUID check refuses, so only those that pass are planned.
 */
const RFC_UUID = "'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'"

async function ids(db: Client, sql: string, companyId: string, n: number): Promise<string[]> {
  const res = await db.query<{ id: string }>(`${sql} AND id::text ~ ${RFC_UUID} ORDER BY md5(id::text) LIMIT ${n}`, [companyId])
  return res.rows.map((r) => r.id)
}

async function main(): Promise<void> {
  const stack = readLocalStack()
  const secrets = readJson<LoadSecrets>(SECRETS_FILE)
  const db = new Client({ connectionString: stack.databaseUrl })
  await db.connect()

  const co: Record<User, string> = { a: secrets.a.companyId, b: secrets.b.companyId }
  const users: User[] = ['a', 'b']
  type Ids = Record<'je' | 'doc' | 'customer' | 'tx' | 'inbox', string[]>
  const idsOf = async (u: User): Promise<Ids> => ({
    je: await ids(db, "SELECT id FROM journal_entries WHERE company_id = $1 AND status = 'posted'", co[u], 200),
    doc: await ids(db, 'SELECT id FROM document_attachments WHERE company_id = $1', co[u], 120),
    customer: await ids(db, 'SELECT id FROM customers WHERE company_id = $1', co[u], 80),
    tx: await ids(db, 'SELECT id FROM transactions WHERE company_id = $1', co[u], 150),
    inbox: await ids(db, 'SELECT id FROM invoice_inbox_items WHERE company_id = $1', co[u], 80),
  })
  const idx: Record<User, Ids> = { a: await idsOf('a'), b: await idsOf('b') }
  await db.end()

  // Reconciliation account keys as the API names them.
  const accountKeys: Record<User, string[]> = { a: [], b: [] }
  for (const u of users) {
    const res = await fetch(`${stack.appUrl}/api/v1/companies/${co[u]}/reconciliation/accounts`, {
      headers: { authorization: `Bearer ${secrets[u].apiKey}` },
    })
    if (!res.ok) throw new Error(`reconciliation accounts for ${u}: ${res.status} ${await res.text()}`)
    const body = (await res.json()) as { data?: { accounts?: Array<{ account_key?: string; key?: string }> } }
    accountKeys[u] = (body.data?.accounts ?? []).map((a) => a.account_key ?? a.key ?? '').filter(Boolean)
    if (accountKeys[u].length === 0) throw new Error(`no reconciliation accounts for ${u}`)
  }

  const ranges = dateRanges()
  const accountRanges = [
    ['1000', '1999'],
    ['1900', '1999'],
    ['2000', '2999'],
    ['2600', '2699'],
    ['3000', '3999'],
    ['4000', '4999'],
    ['5000', '6999'],
    ['7000', '7999'],
    ['8000', '8999'],
  ] as const
  const texts = ['hyra', 'moms', 'lön', 'faktura', 'bank', 'leverantör', 'kund', 'avgift', 'ränta', 'försäkring']
  const searchWords = ['faktura', 'hyresavtal', 'kvitto', 'leverantör', 'moms', 'avtal', 'telefon', 'el', 'resa', 'lön']
  const toolQueries = ['bokför', 'faktura', 'moms', 'lön', 'avstämning', 'kvitto', 'rapport', 'kund', 'leverantör', 'bokslut', 'verifikat', 'balansräkning']

  /** n requests from a builder, alternating users with user A (the big company) twice as often. */
  const spread = (n: number, build: (u: User, i: number) => Omit<PlannedRequest, 'user'>): PlannedRequest[] =>
    Array.from({ length: n }, (_, i) => {
      const u: User = i % 3 === 2 ? 'b' : 'a'
      return { ...build(u, i), user: u }
    })
  const mcpPost = (body: unknown, query = ''): Omit<PlannedRequest, 'user'> => ({ method: 'POST', path: MCP + query, body, auth: 'key' })
  const v1 = (u: User, rest: string): Omit<PlannedRequest, 'user'> => ({ method: 'GET', path: `/api/v1/companies/${co[u]}${rest}`, auth: 'key' })
  const session = (path: string): Omit<PlannedRequest, 'user'> => ({ method: 'GET', path, auth: 'session' })
  const qs = (params: Record<string, string | number | undefined>): string => {
    const entries = Object.entries(params).filter(([, v]) => v !== undefined) as Array<[string, string | number]>
    return entries.length === 0 ? '' : '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()
  }
  const clientNames = ['claude-ai', 'Claude Code', 'cursor', 'chatgpt', 'accounted-cli']
  const protocolVersions = ['2025-03-26', '2025-06-18', '2025-11-25']
  const ns = (i: number): string => (i % 4 === 3 ? '?tool_namespace=accounted' : '')

  const endpoints: PlannedEndpoint[] = [
    // initialize and tools/list: the MCP endpoint's calls that are not tool
    // calls (Vercel's count less PostHog's tool calls), split evenly between
    // the two, an estimate: protocol chatter writes no log line per call.
    {
      name: 'mcp.initialize',
      route: `POST ${MCP} initialize`,
      weight: 178,
      requests: spread(30, (_u, i) =>
        mcpPost(
          rpc('initialize', {
            protocolVersion: pick(protocolVersions, i),
            capabilities: {},
            clientInfo: { name: pick(clientNames, i), version: `1.${i}.0` },
          }),
          ns(i),
        ),
      ),
      badInput: [{ ...mcpPost({ jsonrpc: '1.0', id: 1, method: 'initialize' }), user: 'a' }],
    },
    {
      name: 'mcp.tools_list',
      route: `POST ${MCP} tools/list`,
      weight: 178,
      requests: spread(30, (_u, i) => mcpPost(rpc('tools/list', i % 2 ? { cursor: undefined } : {}), ns(i) + (i % 5 === 4 ? (ns(i) ? '&' : '?') + 'client=claude' : ''))),
      badInput: [{ method: 'POST', path: MCP, body: 'not json', user: 'a', auth: 'key' }],
    },
    {
      name: 'mcp.query_journal',
      route: `POST ${MCP} gnubok_query_journal`,
      weight: 16,
      // Up to a few hundred reads for a year: more a second queue on the database.
      soloRate: 2,
      requests: spread(120, (_u, i) => {
        const r = pick(ranges, i * 7)
        const [from, to] = pick(accountRanges, i)
        const args: Record<string, unknown> = { date_from: r.from, date_to: r.to }
        if (i % 3 === 0) Object.assign(args, { account_from: from, account_to: to })
        if (i % 4 === 1) args.text = pick(texts, i)
        if (i % 5 === 2) args.group_by = 'account_number'
        if (i % 6 === 3) args.limit = 500
        if (i % 7 === 4) args.amount_min = 1000
        return mcpPost(tool('gnubok_query_journal', args), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_query_journal', { date_from: 'yesterday', limit: 'many' })), user: 'a' }],
    },
    {
      name: 'mcp.list_pending_operations',
      route: `POST ${MCP} gnubok_list_pending_operations`,
      weight: 13,
      requests: spread(40, (_u, i) =>
        mcpPost(
          tool('gnubok_list_pending_operations', {
            ...(i % 3 === 0 ? {} : { status: pick(['pending', 'committed', 'rejected'], i) }),
            ...(i % 4 === 1 ? { risk_level: pick(['low', 'medium', 'high'], i) } : {}),
            limit: pick([20, 50, 100], i),
            offset: i % 5 === 2 ? 50 : 0,
          }),
          ns(i),
        ),
      ),
      badInput: [{ ...mcpPost(tool('gnubok_list_pending_operations', { status: 'sometimes', limit: -1 })), user: 'a' }],
    },
    {
      name: 'mcp.search_tools',
      route: `POST ${MCP} gnubok_search_tools`,
      weight: 10,
      requests: spread(36, (_u, i) => mcpPost(tool('gnubok_search_tools', { query: pick(toolQueries, i), ...(i % 3 === 0 ? { detail: 'full' } : {}) }), ns(i))),
      badInput: [{ ...mcpPost(tool('gnubok_search_tools', {})), user: 'a' }],
    },
    {
      name: 'mcp.get_record',
      route: `POST ${MCP} gnubok_get_record`,
      weight: 5,
      requests: spread(120, (u, i) => {
        // party: needs the company brain, off for both companies (ARKIV_NOT_ENABLED).
        const kind = pick(['journal_entry', 'document', 'journal_entry'], i)
        const id = kind === 'document' ? pick(idx[u].doc, i) : pick(idx[u].je, i)
        return mcpPost(tool('gnubok_get_record', { record_ref: `${kind}:${id}` }), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_get_record', { record_ref: `journal_entry:${BAD_UUID}` })), user: 'a' }],
    },
    {
      name: 'mcp.get_transaction',
      route: `POST ${MCP} gnubok_get_transaction`,
      weight: 5,
      requests: spread(120, (u, i) => mcpPost(tool('gnubok_get_transaction', { transaction_id: pick(idx[u].tx, i) }), ns(i))),
      badInput: [{ ...mcpPost(tool('gnubok_get_transaction', { transaction_id: BAD_UUID })), user: 'a' }],
    },
    {
      name: 'mcp.list_uncategorized_transactions',
      route: `POST ${MCP} gnubok_list_uncategorized_transactions`,
      weight: 4,
      requests: spread(40, (_u, i) => {
        const r = pick(ranges, i * 3)
        return mcpPost(
          tool('gnubok_list_uncategorized_transactions', {
            limit: pick([25, 50, 100], i),
            ...(i % 2 ? { date_from: r.from, date_to: r.to } : {}),
            ...(i % 5 === 3 ? { text: pick(texts, i) } : {}),
          }),
          ns(i),
        )
      }),
      badInput: [{ ...mcpPost(tool('gnubok_list_uncategorized_transactions', { date_from: '2026-13-45' })), user: 'a' }],
    },
    {
      name: 'mcp.get_inbox_item',
      route: `POST ${MCP} gnubok_get_inbox_item`,
      weight: 3,
      requests: spread(80, (u, i) => mcpPost(tool('gnubok_get_inbox_item', { inbox_item_id: pick(idx[u].inbox, i) }), ns(i))),
      badInput: [{ ...mcpPost(tool('gnubok_get_inbox_item', { inbox_item_id: BAD_UUID })), user: 'a' }],
    },
    {
      name: 'mcp.list_inbox_items',
      route: `POST ${MCP} gnubok_list_inbox_items`,
      weight: 3,
      requests: spread(24, (_u, i) =>
        mcpPost(tool('gnubok_list_inbox_items', { limit: pick([10, 25, 50], i), ...(i % 3 === 1 ? { unprocessed_only: true } : {}) }), ns(i)),
      ),
      badInput: [{ ...mcpPost(tool('gnubok_list_inbox_items', { status: 'archived' })), user: 'a' }],
    },
    {
      name: 'mcp.search_records',
      route: `POST ${MCP} gnubok_search_records`,
      weight: 3,
      requests: spread(30, (_u, i) => mcpPost(tool('gnubok_search_records', { query: pick(searchWords, i), ...(i % 3 === 1 ? { limit: 25 } : {}) }), ns(i))),
      badInput: [{ ...mcpPost(tool('gnubok_search_records', { query: 'x' })), user: 'a' }],
    },
    {
      name: 'mcp.list_supplier_invoices',
      route: `POST ${MCP} gnubok_list_supplier_invoices`,
      weight: 2,
      requests: spread(40, (_u, i) => {
        const r = pick(ranges, i * 5)
        return mcpPost(tool('gnubok_list_supplier_invoices', { ...(i % 2 ? { date_from: r.from, date_to: r.to } : {}), limit: pick([20, 50, 100], i) }), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_list_supplier_invoices', { supplier_id: BAD_UUID })), user: 'a' }],
    },
    {
      name: 'mcp.list_invoices',
      route: `POST ${MCP} gnubok_list_invoices`,
      weight: 2,
      requests: spread(30, (_u, i) => mcpPost(tool('gnubok_list_invoices', { limit: pick([20, 50, 100], i), offset: pick([0, 0, 50, 100], i) }), ns(i))),
      badInput: [{ ...mcpPost(tool('gnubok_list_invoices', { limit: 'all' })), user: 'a' }],
    },
    {
      name: 'mcp.get_reconciliation_status',
      route: `POST ${MCP} gnubok_get_reconciliation_status`,
      weight: 2,
      // A bank reconciliation RPC of 200 to 470 ms of database time each.
      soloRate: 2,
      requests: spread(40, (_u, i) => {
        const r = pick(ranges, i * 3)
        return mcpPost(tool('gnubok_get_reconciliation_status', i % 4 === 0 ? {} : { date_from: r.from, date_to: r.to }), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_get_reconciliation_status', { date_from: '20-20-20' })), user: 'a' }],
    },
    {
      name: 'mcp.list_reconciliation_items',
      route: `POST ${MCP} gnubok_list_reconciliation_items`,
      weight: 2,
      requests: spread(60, (u, i) => {
        const r = pick(ranges, i * 5)
        return mcpPost(tool('gnubok_list_reconciliation_items', { account_key: pick(accountKeys[u], i), date_from: r.from, date_to: r.to, limit: pick([25, 50, 100], i) }), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_list_reconciliation_items', {})), user: 'a' }],
    },
    {
      name: 'mcp.get_general_ledger',
      route: `POST ${MCP} gnubok_get_general_ledger`,
      weight: 1,
      // Dozens of account pages each: 8 a second saturate the stack (30 s timeouts).
      soloRate: 1,
      requests: spread(60, (_u, i) => {
        const r = pick(ranges, i * 7)
        const [from, to] = pick(accountRanges, i)
        return mcpPost(tool('gnubok_get_general_ledger', { from_date: r.from, to_date: r.to, account_from: from, account_to: to, limit: pick([100, 200], i) }), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_get_general_ledger', { from_date: 'soon' })), user: 'a' }],
    },
    {
      name: 'mcp.get_agent_briefing',
      route: `POST ${MCP} gnubok_get_agent_briefing`,
      weight: 1,
      // About 80 calls to Supabase each: at 8 a second the stack saturates.
      soloRate: 1,
      requests: spread(12, (_u, i) => mcpPost(tool('gnubok_get_agent_briefing', {}), ns(i))),
      badInput: [{ ...mcpPost(tool('gnubok_get_agent_briefing', { company_id: BAD_UUID })), user: 'b' }],
    },
    {
      name: 'mcp.get_income_statement',
      route: `POST ${MCP} gnubok_get_income_statement`,
      weight: 1,
      // Report reads: more a second queue on the database.
      soloRate: 2,
      requests: spread(40, (_u, i) => {
        const r = pick(ranges, i * 3)
        return mcpPost(tool('gnubok_get_income_statement', { from_date: r.from, to_date: r.to }), ns(i))
      }),
      badInput: [{ ...mcpPost(tool('gnubok_get_income_statement', { from_date: '2026-02-30' })), user: 'a' }],
    },
    {
      name: 'session.worklist_badges',
      route: 'GET /api/worklist/badges',
      weight: 156,
      requests: users.map((u) => ({ ...session('/api/worklist/badges'), user: u })),
      badInput: [],
    },
    {
      name: 'session.heartbeat',
      route: 'GET /api/auth/heartbeat',
      weight: 144,
      requests: users.map((u) => ({ ...session('/api/auth/heartbeat'), user: u })),
      badInput: [],
    },
    {
      name: 'session.company_current',
      route: 'GET /api/company/current',
      weight: 21,
      requests: users.map((u) => ({ ...session('/api/company/current'), user: u })),
      badInput: [],
    },
    {
      name: 'session.sie_holds',
      route: 'GET /api/import/sie/holds',
      weight: 18,
      requests: users.map((u) => ({ ...session('/api/import/sie/holds'), user: u })),
      badInput: [],
    },
    {
      name: 'session.pending_operations',
      route: 'GET /api/pending-operations',
      weight: 15,
      requests: spread(12, (_u, i) => session('/api/pending-operations' + qs({ status: pick([undefined, 'pending', 'committed'], i) }))),
      badInput: [{ ...session('/api/pending-operations?status=sometimes'), user: 'a' }],
    },
    {
      name: 'session.journal_entries',
      route: 'GET /api/bookkeeping/journal-entries',
      weight: 11,
      requests: spread(60, (_u, i) => {
        const r = pick(ranges, i * 7)
        return session(
          '/api/bookkeeping/journal-entries' +
            qs({
              limit: pick([50, 100], i),
              offset: pick([0, 0, 50, 200], i),
              ...(i % 2 ? { date_from: r.from, date_to: r.to } : {}),
              ...(i % 5 === 3 ? { search: pick(texts, i) } : {}),
              ...(i % 3 === 1 ? { include_counts: 'true' } : {}),
            }),
        )
      }),
      badInput: [{ ...session('/api/bookkeeping/journal-entries?limit=-5&date_from=never'), user: 'a' }],
    },
    {
      name: 'v1.supplier_invoices',
      route: 'GET /api/v1/companies/[companyId]/supplier-invoices',
      weight: 29,
      requests: spread(40, (u, i) => {
        const r = pick(ranges, i * 5)
        return v1(u, '/supplier-invoices' + qs({ status: pick([undefined, 'paid', 'registered', 'overdue'], i), ...(i % 2 ? { date_from: r.from, date_to: r.to } : {}), limit: pick([25, 50, 100], i) }))
      }),
      badInput: [{ ...v1('a', '/supplier-invoices?date_from=yesterday&limit=0'), user: 'a' }],
    },
    {
      name: 'v1.reconciliation_accounts',
      route: 'GET /api/v1/companies/[companyId]/reconciliation/accounts',
      weight: 25,
      // About 45 calls each, the bank reconciliation RPC among them.
      soloRate: 2,
      requests: spread(30, (u, i) => {
        const r = pick(ranges, i * 5)
        return v1(u, '/reconciliation/accounts' + qs({ ...(i % 3 ? { date_from: r.from, date_to: r.to } : {}), ...(i % 2 ? { with_status: 'true' } : {}) }))
      }),
      badInput: [{ ...v1('a', '/reconciliation/accounts?date_from=2026-99-01'), user: 'a' }],
    },
    {
      name: 'v1.journal_entry',
      route: 'GET /api/v1/companies/[companyId]/journal-entries/[id]',
      weight: 25,
      requests: spread(150, (u, i) => v1(u, `/journal-entries/${pick(idx[u].je, i)}`)),
      badInput: [{ ...v1('a', `/journal-entries/${BAD_UUID}`), user: 'a' }],
    },
    {
      name: 'v1.document',
      route: 'GET /api/v1/companies/[companyId]/documents/[id]',
      weight: 19,
      requests: spread(120, (u, i) => v1(u, `/documents/${pick(idx[u].doc, i)}`)),
      badInput: [{ ...v1('a', `/documents/${BAD_UUID}`), user: 'a' }],
    },
    {
      name: 'v1.inbox_items',
      route: 'GET /api/v1/companies/[companyId]/inbox-items',
      weight: 18,
      requests: spread(20, (u, i) => v1(u, '/inbox-items' + qs({ limit: pick([25, 50, 100], i), ...(i % 3 === 1 ? { status: 'received' } : {}) }))),
      badInput: [{ ...v1('a', '/inbox-items?limit=0'), user: 'a' }],
    },
    {
      name: 'v1.customer',
      route: 'GET /api/v1/companies/[companyId]/customers/[id]',
      weight: 18,
      requests: spread(80, (u, i) => v1(u, `/customers/${pick(idx[u].customer, i)}`)),
      badInput: [{ ...v1('a', `/customers/${BAD_UUID}`), user: 'a' }],
    },
    {
      name: 'v1.transactions',
      route: 'GET /api/v1/companies/[companyId]/transactions',
      weight: 16,
      requests: spread(40, (u, i) => {
        const r = pick(ranges, i * 3)
        return v1(u, '/transactions' + qs({ ...(i % 2 ? { date_from: r.from, date_to: r.to } : {}), ...(i % 5 === 3 ? { search: pick(texts, i) } : {}), limit: pick([25, 50, 100], i) }))
      }),
      badInput: [{ ...v1('a', '/transactions?date_from=nope'), user: 'a' }],
    },
    {
      name: 'v1.invoices',
      route: 'GET /api/v1/companies/[companyId]/invoices',
      weight: 16,
      requests: spread(40, (u, i) => {
        const r = pick(ranges, i * 3)
        return v1(u, '/invoices' + qs({ status: pick([undefined, 'paid', 'sent', 'overdue'], i), ...(i % 2 ? { date_from: r.from, date_to: r.to } : {}), limit: pick([25, 50, 100], i) }))
      }),
      badInput: [{ ...v1('a', '/invoices?status=lost'), user: 'a' }],
    },
    {
      name: 'v1.reconciliation_items',
      route: 'GET /api/v1/companies/[companyId]/reconciliation/accounts/[accountKey]/items',
      weight: 15,
      requests: spread(60, (u, i) => {
        const r = pick(ranges, i * 5)
        return v1(u, `/reconciliation/accounts/${encodeURIComponent(pick(accountKeys[u], i))}/items` + qs({ date_from: r.from, date_to: r.to, limit: pick([25, 50, 100], i) }))
      }),
      badInput: [{ ...v1('a', '/reconciliation/accounts/nothing/items'), user: 'a' }],
    },
    {
      name: 'v1.pending_operations',
      route: 'GET /api/v1/companies/[companyId]/pending-operations',
      weight: 14,
      requests: spread(20, (u, i) => v1(u, '/pending-operations' + qs({ status: pick([undefined, 'pending', 'committed'], i), limit: pick([25, 50, 100], i) }))),
      badInput: [{ ...v1('a', '/pending-operations?status=sometimes'), user: 'a' }],
    },
    {
      name: 'v1.companies',
      route: 'GET /api/v1/companies',
      weight: 11,
      requests: users.flatMap((u) => [undefined, 10, 50].map((limit) => ({ method: 'GET' as const, path: '/api/v1/companies' + qs({ limit }), auth: 'key' as const, user: u }))),
      badInput: [{ method: 'GET', path: '/api/v1/companies?limit=0', auth: 'key', user: 'a' }],
    },
  ]

  for (const e of endpoints) {
    if (e.requests.length === 0) throw new Error(`${e.name} has no requests`)
    if (e.requests.some((r) => r.path.includes('undefined'))) throw new Error(`${e.name} has an unresolved id`)
  }
  writeJson(PLAN_FILE, { createdAt: new Date().toISOString(), endpoints } satisfies Plan)
  const total = endpoints.reduce((s, e) => s + e.requests.length, 0)
  console.log(`plan: ${endpoints.length} endpoints, ${total} requests, written to ${PLAN_FILE}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
