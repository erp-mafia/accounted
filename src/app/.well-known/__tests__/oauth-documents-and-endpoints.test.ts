/**
 * What the server says about itself, held to what its endpoints do. An OAuth
 * client reads the discovery document and the answer to its registration and
 * never tries anything they leave out: a grant the token endpoint honours and
 * no document names is a connection that drops when its first token runs out.
 */
import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: null }, error: null }) } }),
}))

import { GET as authorize } from '@/app/api/mcp-oauth/authorize/route'
import { POST as register } from '@/app/api/mcp-oauth/register/route'
import { POST as exchange } from '@/app/api/mcp-oauth/token/route'
import { GET as discover } from '../oauth-authorization-server/route'

const CALLBACK = 'http://127.0.0.1:8080/callback'

interface Discovery {
  issuer: string
  grant_types_supported: string[]
  response_types_supported: string[]
  code_challenge_methods_supported: string[]
  token_endpoint_auth_methods_supported: string[]
}

let document: Discovery
beforeAll(async () => {
  document = (await (await discover(new Request('http://localhost/.well-known/oauth-authorization-server'))).json()) as Discovery
})

async function errorOf(answer: Response): Promise<string | null> {
  if (answer.status < 400) return null
  return ((await answer.json()) as { error: string }).error
}

describe('the OAuth documents and the endpoints', () => {
  it('names endpoints that exist', () => {
    const named = Object.entries(document).filter(([key]) => key.endsWith('_endpoint'))
    expect(named.length).toBeGreaterThan(3)
    for (const [key, address] of named) {
      const route = path.join(process.cwd(), 'src/app', String(address).slice(document.issuer.length), 'route.ts')
      expect(fs.existsSync(route), `${key} is ${String(address)}, which no route answers`).toBe(true)
    }
  })

  it('registers a client for everything the document offers', async () => {
    const answer = await register(
      new Request('http://localhost/api/mcp-oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'A client', redirect_uris: [CALLBACK] }),
      }),
    )
    expect(answer.status).toBe(201)
    const registered = await answer.json()
    expect([...registered.grant_types].sort()).toEqual([...document.grant_types_supported].sort())
    expect([...registered.response_types].sort()).toEqual([...document.response_types_supported].sort())
    expect(document.token_endpoint_auth_methods_supported).toContain(registered.token_endpoint_auth_method)
  })

  it('exchanges every grant the document offers, and no other', async () => {
    const KNOWN = ['authorization_code', 'refresh_token', 'client_credentials', 'password', 'urn:ietf:params:oauth:grant-type:device_code']
    const honoured: string[] = []
    for (const grant of KNOWN) {
      const answer = await exchange(
        new Request('http://localhost/api/mcp-oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: grant }).toString(),
        }),
      )
      if ((await errorOf(answer)) !== 'unsupported_grant_type') honoured.push(grant)
    }
    expect(honoured.sort()).toEqual([...document.grant_types_supported].sort())
  })

  it('takes every response type and challenge method the document offers, and no other', async () => {
    const ask = async (type: string, method: string) => {
      const query = new URLSearchParams({ response_type: type, code_challenge_method: method, code_challenge: 'x', redirect_uri: CALLBACK })
      return errorOf(await authorize(new Request(`http://localhost/api/mcp-oauth/authorize?${query}`)))
    }
    const taken = async (values: string[], one: (value: string) => Promise<string | null>) => {
      const answers = await Promise.all(values.map(one))
      return values.filter((_, at) => answers[at] === null)
    }
    expect(await taken(['code', 'token', 'id_token'], (type) => ask(type, 'S256'))).toEqual(document.response_types_supported)
    expect(await taken(['S256', 'plain'], (method) => ask('code', method))).toEqual(document.code_challenge_methods_supported)
  })
})
