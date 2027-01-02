import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createPagedMockSupabase, createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn, info: vi.fn(), error: vi.fn() }) }))

import { OAUTH_MCP_KEY_NAME } from '@/lib/auth/api-keys'
import {
  hasAgentWorked,
  loadAiClientsBoundTo,
  loadAiConnection,
  loadConnectedAiClients,
  readAiConnection,
  readConnectedAiClients,
  readFirstTaskClient,
} from '../ai-clients.server'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const client = supabase as unknown as SupabaseClient

/** A key an MCP sign-in minted. */
const signIn = (named: string | null) => ({ id: `signin-${named}`, name: OAUTH_MCP_KEY_NAME, client: named, created_at: '2026-09-01T10:00:00Z' })
/** A key the person created under Settings and named themselves. */
const manual = (id: string, createdAt = '2026-12-01T10:00:00Z') => ({ id, name: 'My agent', client: null, created_at: createdAt })

describe('connected AI clients read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('reads the connected clients', async () => {
    enqueue({ data: [signIn('chatgpt'), signIn('claude')], error: null })
    await expect(readConnectedAiClients(client, 'user-1')).resolves.toEqual(['claude', 'chatgpt'])
  })

  it('reads a key with no known client as a connected agent that names no client', async () => {
    enqueue({ data: [signIn(null), signIn('cursor')], error: null })
    await expect(readAiConnection(client, 'user-1')).resolves.toEqual({ connected: true, clients: [] })
  })

  it('reads no live key as not connected', async () => {
    enqueue({ data: [], error: null })
    await expect(readAiConnection(client, 'user-1')).resolves.toEqual({ connected: false, clients: [] })
  })

  it('throws from the connection read when the database fails, never answering "not connected"', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })
    await expect(readAiConnection(client, 'user-1')).rejects.toThrow('connection reset')
  })

  it('keeps the verified-only readout for handoff surfaces', async () => {
    enqueue({ data: [signIn(null), signIn('claude')], error: null })
    await expect(readConnectedAiClients(client, 'user-1')).resolves.toEqual(['claude'])
  })

  it('throws from the strict read when the database fails', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })
    await expect(readConnectedAiClients(client, 'user-1')).rejects.toThrow('connection reset')
  })

  it('answers none from the lenient read, and logs the failure', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })
    await expect(loadConnectedAiClients(client, 'user-1')).resolves.toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toMatchObject({ userId: 'user-1' })
  })

  it('answers no connection from the lenient connection read, and logs the failure', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })
    await expect(loadAiConnection(client, 'user-1')).resolves.toEqual({ connected: false, clients: [] })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('keeps an unknown-client key connected in the lenient connection read', async () => {
    enqueue({ data: [signIn(null)], error: null })
    await expect(loadAiConnection(client, 'user-1')).resolves.toEqual({ connected: true, clients: [] })
  })
})

describe('an agent connected with a key the person created', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('reads as connected once an MCP client has used the key, and names no client', async () => {
    enqueue({ data: [manual('key-1')], error: null })
    enqueue({ data: [{ sequence: 7 }], error: null })
    await expect(readAiConnection(client, 'user-1')).resolves.toEqual({ connected: true, clients: [] })
  })

  it('reads as not connected while no MCP client has used it: it may be a REST integration', async () => {
    enqueue({ data: [manual('key-1')], error: null })
    enqueue({ data: [], error: null })
    await expect(readAiConnection(client, 'user-1')).resolves.toEqual({ connected: false, clients: [] })
  })

  it('asks only about the live keys, and only since the oldest of them was made', async () => {
    enqueue({ data: [manual('key-2', '2026-12-18T19:07:34Z'), manual('key-1', '2026-11-02T08:00:00Z')], error: null })
    enqueue({ data: [], error: null })
    await readAiConnection(client, 'user-1')
    expect(findCalls('api_keys', 'is')).toEqual([['service_account_id', null], ['revoked_at', null]])
    expect(findCalls('event_log', 'eq')).toEqual([['user_id', 'user-1']])
    expect(findCalls('event_log', 'in')).toEqual([
      ['event_type', ['mcp.tools_list_called', 'mcp.tool_called']],
      ['data->>actorId', ['key-2', 'key-1']],
    ])
    expect(findCalls('event_log', 'gte')).toEqual([['created_at', '2026-11-02T08:00:00Z']])
  })

  it('does not count a service account the person sponsors, whose key an MCP client uses', async () => {
    const answer = (serviceAccountId: string | null) => {
      const key = { ...manual('key-1'), user_id: 'user-1', revoked_at: null, service_account_id: serviceAccountId }
      const call = { sequence: 7, user_id: 'user-1', event_type: 'mcp.tool_called', 'data->>actorId': 'key-1', created_at: '2026-12-02T10:00:00Z' }
      const { supabase: rows } = createRowsMockSupabase({ api_keys: [key], event_log: [call] })
      return readAiConnection(rows as unknown as SupabaseClient, 'user-1')
    }
    await expect(answer('account-1')).resolves.toEqual({ connected: false, clients: [] })
    await expect(answer(null)).resolves.toEqual({ connected: true, clients: [] })
  })

  it('finds the sign-in behind more than a page of other keys', async () => {
    const keys = [...Array.from({ length: 1000 }, (_, i) => manual(`key-${i}`)), signIn('claude')]
    const { supabase: paged } = createPagedMockSupabase({ api_keys: keys })
    await expect(readAiConnection(paged as unknown as SupabaseClient, 'user-1')).resolves.toEqual({ connected: true, clients: ['claude'] })
  })

  it('spends no second read on a person whose agent signed in, or who has no key', async () => {
    enqueue({ data: [manual('key-1'), signIn('claude')], error: null })
    await expect(readAiConnection(client, 'user-1')).resolves.toEqual({ connected: true, clients: ['claude'] })
    enqueue({ data: [], error: null })
    await expect(readAiConnection(client, 'user-1')).resolves.toEqual({ connected: false, clients: [] })
    expect(supabase.from).not.toHaveBeenCalledWith('event_log')
  })

  it('throws from the strict read when the use of the key cannot be read, and answers none from the lenient one', async () => {
    enqueue({ data: [manual('key-1')], error: null })
    enqueue({ data: null, error: { message: 'statement timeout' } })
    await expect(readAiConnection(client, 'user-1')).rejects.toThrow('statement timeout')
    enqueue({ data: [manual('key-1')], error: null })
    enqueue({ data: null, error: { message: 'statement timeout' } })
    await expect(loadAiConnection(client, 'user-1')).resolves.toEqual({ connected: false, clients: [] })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('whether an agent has worked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('is true once a key has had a working tool call', async () => {
    enqueue({ data: [{ sequence: 1 }], error: null })
    await expect(hasAgentWorked(client, 'user-1')).resolves.toBe(true)
    expect(supabase.from).toHaveBeenCalledWith('event_log')
  })

  it('is false for a person whose connector has only listed its tools', async () => {
    enqueue({ data: [], error: null })
    await expect(hasAgentWorked(client, 'user-1')).resolves.toBe(false)
  })

  it('counts only a successful tool call by a key: a connector lists its tools by itself', async () => {
    enqueue({ data: [], error: null })
    await hasAgentWorked(client, 'user-1')
    expect(findCalls('event_log', 'eq')).toEqual([
      ['user_id', 'user-1'],
      ['event_type', 'mcp.tool_called'],
      ['data->>actorType', 'api_key'],
      ['data->>success', 'true'],
      ['data->>isError', 'false'],
    ])
  })

  it('reads as worked when the read fails: a broken read must not start asking people', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })
    await expect(hasAgentWorked(client, 'user-1')).resolves.toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('the first task client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('names the client of a person whose agent has not worked', async () => {
    enqueue({ data: [], error: null })
    await expect(readFirstTaskClient(client, 'user-1', { connected: true, clients: ['claude'] })).resolves.toBe('claude')
  })

  it('answers null once an agent has worked', async () => {
    enqueue({ data: [{ sequence: 1 }], error: null })
    await expect(readFirstTaskClient(client, 'user-1', { connected: true, clients: ['claude'] })).resolves.toBeNull()
  })

  it('spends no read on a person with no client to name', async () => {
    await expect(readFirstTaskClient(client, 'user-1', { connected: false, clients: [] })).resolves.toBeNull()
    await expect(readFirstTaskClient(client, 'user-1', { connected: true, clients: [] })).resolves.toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

describe('connected AI clients of one company', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('names the clients whose key is bound to the company or not bound yet', async () => {
    enqueue({
      data: [
        { client: 'claude', company_id: 'company-2' },
        { client: 'chatgpt', company_id: 'company-1' },
        { client: 'grok', company_id: null },
      ],
      error: null,
    })
    await expect(loadAiClientsBoundTo(client, 'user-1', 'company-1')).resolves.toEqual(['chatgpt', 'grok'])
  })

  it('answers none, and logs, when the read fails', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(loadAiClientsBoundTo(client, 'user-1', 'company-1')).resolves.toEqual([])
    expect(warn).toHaveBeenCalled()
  })
})
