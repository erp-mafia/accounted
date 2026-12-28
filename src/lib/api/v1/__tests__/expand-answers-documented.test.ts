/**
 * What a v1 read embeds with ?expand= is in its documented answer.
 *
 * The parameter was documented on every endpoint that takes it, and the
 * answer on none: each response schema was written by hand without the
 * embeds. The spec publishes `additionalProperties: false`, so a strict
 * generated client even refused the keys the parameter asks for.
 *
 * defineExpand (../expand.ts) makes the parameter and the answer out of one
 * declaration. This is the net under it. It asks the handlers themselves, so
 * it holds for an endpoint that is written without the helper too:
 *   1. every key the handler accepts is in the documented answer, optional,
 *      and says which expand it comes with;
 *   2. an embedded row has the fields the documented row has, no more and no
 *      fewer: the rows below carry exactly the columns the handler selects.
 * The types and the nulls of those columns are held against the database in
 * expand-row-types.pg.test.ts.
 */
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ZodObject } from 'zod'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { parseSelectSpec } from '@/tests/schema/schema-guard'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(),
}))
vi.mock('@supabase/supabase-js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@supabase/supabase-js')>()),
  createClient: vi.fn().mockReturnValue({}),
}))

import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import {
  dataEnvelope,
  listEndpoints,
  queryParameters,
  responseJsonSchema,
  type EndpointDefinition,
  type JsonSchema,
} from '../registry'
// Side-effect import: populates the ENDPOINTS registry from every route file.
import '../load-routes'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RECORD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const endpoints = listEndpoints().filter((ep) => queryParameters(ep).some((p) => p.name === 'expand'))

/** The record an endpoint documents: `data`, or one element of it on a list. */
function documentedRecord(ep: Pick<EndpointDefinition, 'operation' | 'response'>): JsonSchema {
  const data = responseJsonSchema(ep).properties!.data!
  return data.items ?? data
}

/** Everything the documentation of these embeds lacks, one line each. */
function undocumented(ep: EndpointDefinition, accepted: string[]): string[] {
  const record = documentedRecord(ep)
  const parameter = queryParameters(ep).find((p) => p.name === 'expand')!
  const problems: string[] = []
  if (!parameter.description?.includes(`: ${accepted.join(', ')}.`)) {
    problems.push(`the expand parameter does not name ${accepted.join(', ')}`)
  }
  for (const key of accepted) {
    const embed = record.properties?.[key]
    if (!embed) {
      problems.push(`${key} is not in the documented answer`)
      continue
    }
    if (record.required?.includes(key)) problems.push(`${key} is documented as always present`)
    if (!embed.description?.startsWith(`Only with ?expand=${key}.`)) {
      problems.push(`${key} does not say it comes with ?expand=${key}`)
    }
  }
  return problems
}

/**
 * Not a selected row, so null under the parent here, which has none:
 * lib/parties/party-api.ts composes a party, lib/documents/reading a reading.
 * deduction_buyers is left out unless buyers share the skattereduktion.
 */
const COMPOSED = new Set(['party', 'reading', 'deduction_buyers'])

/** The tables whose rows an embed is one of; any other embed is a list. */
const TO_ONE = new Set(['customers', 'suppliers'])

/** Values a handler computes with. Every other column answers null. */
const VALUES: Record<string, unknown> = { currency: 'SEK', total: 1250, remaining_amount: 1250, ore_rounding: false }

/** The row PostgREST answers a select with: a key for each column and embed it names. */
function rowFor(select: string): Record<string, unknown> {
  const { columns, embeds } = parseSelectSpec(select)
  return {
    ...Object.fromEntries(columns.map((column) => [column, VALUES[column] ?? null])),
    ...Object.fromEntries(
      embeds.map((e) => [e.alias ?? e.name, TO_ONE.has(e.name) ? rowFor(e.inner) : [rowFor(e.inner)]]),
    ),
  }
}

const answerSelect: TableMockResolver = (chain) => {
  const row = rowFor(chain.find((c) => c.method === 'select')!.args[0] as string)
  return { data: chain.some((c) => c.method === 'maybeSingle' || c.method === 'single') ? row : [row] }
}

async function get(ep: EndpointDefinition, expand: string) {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    // A document's reading takes the document's scope as well.
    scopes: [ep.scope, 'documents:read'],
    mode: 'live',
  } as never)
  const params = Object.fromEntries(
    [...ep.path.matchAll(/:([^/]+)/g)].map(([, name]) => [name!, name === 'companyId' ? COMPANY_ID : RECORD_ID]),
  )
  const file = join(process.cwd(), 'src', 'app', ep.path.replace(/:([^/]+)/g, '[$1]'), 'route.ts')
  const route = (await import(file)) as { GET: (req: Request, ctx: unknown) => Promise<Response> }
  const res = await route.GET(
    new Request(`https://x.test${ep.path.replace(/:([^/]+)/g, (_, name: string) => params[name]!)}?expand=${expand}`, {
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
    }),
    { params: Promise.resolve(params) },
  )
  return { status: res.status, body: await res.json() }
}

/** The keys the handler takes, from its own refusal of one it does not. */
async function acceptedKeys(ep: EndpointDefinition): Promise<string[]> {
  const { status, body } = await get(ep, 'no_such_key')
  expect(status, `${ep.operation} refuses an unknown expand key`).toBe(400)
  return body.error.details.allowed
}

beforeEach(() => {
  vi.mocked(createServiceClientNoCookies).mockReturnValue(
    createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
      customers: answerSelect,
      suppliers: answerSelect,
      invoices: answerSelect,
      supplier_invoices: answerSelect,
    }).supabase as never,
  )
})

describe('an endpoint that takes ?expand= documents what comes back', () => {
  it('finds the endpoints that take it (the walk is not vacuous)', () => {
    expect(endpoints.map((ep) => ep.operation)).toEqual(
      expect.arrayContaining(['customers.get', 'invoices.get', 'invoices.list', 'supplier-invoices.get', 'suppliers.get']),
    )
  })

  it.each(endpoints.map((ep) => [ep.operation, ep] as const))('%s documents every key it accepts', async (_name, ep) => {
    expect(undocumented(ep, await acceptedKeys(ep))).toEqual([])
  })

  it.each(endpoints.map((ep) => [ep.operation, ep] as const))('%s answers the fields it documents', async (_name, ep) => {
    const accepted = await acceptedKeys(ep)
    const { status, body } = await get(ep, accepted.join(','))
    expect(status).toBe(200)
    const record = Array.isArray(body.data) ? body.data[0] : body.data
    const documented = documentedRecord(ep).properties!
    // With the ones that come unasked: the customer of GET /invoices/{id}.
    const embedded = Object.keys(documented).filter((key) => (documented[key]!.items ?? documented[key]!).properties)
    for (const key of new Set([...accepted, ...embedded])) {
      const embed = documented[key]
      const row = Array.isArray(record[key]) ? record[key][0] : record[key]
      if (COMPOSED.has(key)) expect(row ?? null).toBeNull()
      else expect(Object.keys((embed?.items ?? embed)?.properties ?? {}).sort(), key).toEqual(Object.keys(row).sort())
    }
  })

  it('fails when one key is taken out of a documented answer', () => {
    const ep = endpoints.find((e) => e.operation === 'supplier-invoices.get')!
    const documented = (ep.response.success as ZodObject<{ data: ZodObject }>).shape.data
    const without = { ...ep, response: { success: dataEnvelope(documented.omit({ items: true })) } }
    expect(undocumented(without, ['supplier', 'items', 'payments', 'reading'])).toEqual(['items is not in the documented answer'])
  })
})
