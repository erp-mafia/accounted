/**
 * The x-accounted-company header: what a session client that acts in one
 * company tells the database (migration 20261220171500). The database's side
 * is tests/pg/request-company-pin.pg.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMPANY_HEADER, withCompanyHeader } from '../company-pin'

const { cookiesMock, headersMock } = vi.hoisted(() => ({ cookiesMock: vi.fn(), headersMock: vi.fn() }))
vi.mock('next/headers', () => ({ cookies: cookiesMock, headers: headersMock }))

const URL_BASE = 'https://project.supabase.co'
const COMPANY = '3f2a9c1e-5b7d-4e8f-9a01-23456789abcd'

function capturingFetch() {
  const calls: { url: string; headers: Headers }[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)) })
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  return { fetch: fn as unknown as typeof fetch, calls }
}

describe('withCompanyHeader', () => {
  it('names the company to PostgREST and keeps the other headers', async () => {
    const { fetch, calls } = capturingFetch()
    for (const path of ['/rest/v1/invoices?id=eq.1', '/rest/v1/rpc/commit_journal_entry']) {
      await withCompanyHeader(COMPANY, fetch)(`${URL_BASE}${path}`, { method: 'POST', headers: { Authorization: 'Bearer person' } })
    }
    expect(calls.map((c) => c.headers.get(COMPANY_HEADER))).toEqual([COMPANY, COMPANY])
    expect(calls.map((c) => c.headers.get('authorization'))).toEqual(['Bearer person', 'Bearer person'])
  })

  it('tells storage, auth and edge functions nothing', async () => {
    const { fetch, calls } = capturingFetch()
    for (const path of ['/storage/v1/object/documents/a.pdf', '/auth/v1/user', '/functions/v1/x']) await withCompanyHeader(COMPANY, fetch)(`${URL_BASE}${path}`)
    expect(calls.map((c) => c.headers.has(COMPANY_HEADER))).toEqual([false, false, false])
  })
})

describe('createClient({ actsInCompany })', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', URL_BASE)
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
    if (!('WebSocket' in globalThis)) vi.stubGlobal('WebSocket', class {})
    cookiesMock.mockResolvedValue({ getAll: () => [], set: vi.fn() })
    headersMock.mockResolvedValue(new Headers())
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('is the session client with the header; the plain one sends none', async () => {
    const { fetch, calls } = capturingFetch()
    vi.stubGlobal('fetch', fetch)
    const { createClient } = await import('../server')

    await (await createClient({ actsInCompany: COMPANY })).from('invoices').select('id')
    await (await createClient()).from('invoices').select('id')

    const rest = calls.filter((c) => c.url.includes('/rest/v1/'))
    expect(rest.map((c) => c.headers.get(COMPANY_HEADER))).toEqual([COMPANY, null])
    // Never the service role: the anon key, under the person's own session.
    expect(rest.map((c) => c.headers.get('apikey'))).toEqual(['anon-key', 'anon-key'])
  })
})
