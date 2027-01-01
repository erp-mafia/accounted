import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ membership: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))

import { BOOKED_CAP, loadByraActivity } from '../activity'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
/** The table mock stands in for a client: only from() is read. */
const asClient = (mock: { supabase: unknown }) => mock.supabase as SupabaseClient
const NOW = new Date('2026-12-18T12:00:00Z')

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member', teamRole: 'member' })
  session.setTable('companies', { data: [{ id: 'c1', name: 'Hamnens Plåt AB' }, { id: 'c2', name: 'Sjöbris' }] })
  session.setTable('company_settings', { data: [{ company_id: 'c2', company_name: 'Sjöbris Frisör AB' }] })
  session.setTable('team_members', { data: [{ user_id: 'anna' }] })
  session.setTable('journal_entries', {
    data: [
      {
        id: 'e1',
        company_id: 'c1',
        voucher_series: 'A',
        voucher_number: 412,
        entry_date: '2026-12-17',
        description: 'Telia',
        commit_method: 'pending_operation',
        committed_at: '2026-12-18T10:00:00Z',
        committed_actor_type: 'mcp_oauth',
        committed_actor_label: 'Claude (Anthropic)',
        committed_by: 'anna',
        user_id: 'anna',
        lines: [{ debit_amount: 1000 }, { debit_amount: 250 }, { debit_amount: 0 }],
      },
      {
        id: 'e2',
        company_id: 'c2',
        voucher_series: 'A',
        voucher_number: 9,
        entry_date: '2026-12-16',
        description: 'Kassa',
        commit_method: 'manual',
        committed_at: '2026-12-17T09:00:00Z',
        committed_actor_type: 'user',
        committed_actor_label: null,
        committed_by: 'lina',
        user_id: 'lina',
        lines: [{ debit_amount: 300 }],
      },
    ],
  })
  session.setTable('pending_operations', {
    data: [{ id: 'op1', company_id: 'c1', operation_type: 'create_voucher', title: 'Verifikat: Plåtgrossen', title_i18n: null, preview_data: { total_debit: 1480 }, created_at: '2026-12-18T11:00:00Z', actor_type: 'mcp_oauth', actor_label: 'ChatGPT (OpenAI)', user_id: 'johan' }],
  })
  session.setTable('event_log', {
    data: [
      { sequence: 30, created_at: '2026-12-18T11:30:00Z', company_id: 'c1', user_id: 'johan', tool: 'gnubok_create_voucher', scope: 'bookkeeping:write', error_code: 'PERIOD_LOCKED', error_kind: 'execution', message: 'Perioden är låst.', request_id: '7', actor_type: 'mcp_oauth', actor_id: 'k2', actor_label: 'ChatGPT (OpenAI)' },
      { sequence: 29, created_at: '2026-12-18T11:29:00Z', company_id: 'c1', user_id: 'johan', tool: 'gnubok_create_voucher', scope: 'bookkeeping:write', error_code: 'PERIOD_LOCKED', error_kind: 'execution', message: 'Perioden är låst.', request_id: '6', actor_type: 'mcp_oauth', actor_id: 'k2', actor_label: 'ChatGPT (OpenAI)' },
      { sequence: 28, created_at: '2026-12-18T11:28:00Z', company_id: 'c1', user_id: 'johan', tool: 'gnubok_create_voucher', scope: 'bookkeeping:write', error_code: 'RATE_LIMITED', error_kind: 'rate_limited', message: null, request_id: '5', actor_type: 'mcp_oauth', actor_id: 'k2', actor_label: 'ChatGPT (OpenAI)' },
      { sequence: 27, created_at: '2026-12-18T11:27:00Z', company_id: 'c1', user_id: 'johan', tool: 'gnubok_get_trial_balance', scope: 'reports:read', error_code: 'VALIDATION_ERROR', error_kind: 'execution', message: null, request_id: '4', actor_type: 'mcp_oauth', actor_id: 'k2', actor_label: 'ChatGPT (OpenAI)' },
    ],
  })
  session.setTable('rpc:list_verifikat_missing_underlag', { data: { ok: true, total_count: 1, ids: ['e2'] } })
  service.setTable('profiles', {
    data: [
      { id: 'anna', email: 'anna@byra.test', full_name: 'Anna Ek' },
      { id: 'johan', email: 'johan@byra.test', full_name: 'Johan Berg' },
      { id: 'lina', email: 'lina@sjobris.test', full_name: 'Lina Sjöberg' },
    ],
  })
})

describe('loadByraActivity', () => {
  it('is null outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    expect(await loadByraActivity(asClient(session), asClient(service), 'anna', NOW)).toBeNull()
  })

  it('reads nothing more for a byrå without clients', async () => {
    session.setTable('companies', { data: [] })
    const data = await loadByraActivity(asClient(session), asClient(service), 'anna', NOW)
    expect(data?.rows).toEqual([])
    expect(session.calls.some((c) => c.table === 'journal_entries')).toBe(false)
  })

  it('lists booked, waiting and stopped lines newest first, with names, totals and the client’s own marked', async () => {
    const data = await loadByraActivity(asClient(session), asClient(service), 'anna', NOW)
    expect(data?.clients.map((c) => c.name)).toEqual(['Hamnens Plåt AB', 'Sjöbris Frisör AB'])
    expect(data?.rows.map((r) => r.key)).toEqual(['stopped:30', 'waiting:op1', 'booked:e1', 'booked:e2'])

    const [stopped, waiting, booked, clientOwn] = data!.rows
    expect(stopped).toEqual(expect.objectContaining({ state: 'stopped', count: 2, errorCode: 'PERIOD_LOCKED', personName: 'Johan Berg', who: 'client' }))
    expect(waiting).toEqual(expect.objectContaining({ state: 'waiting', operationId: 'op1', companyName: 'Hamnens Plåt AB', amount: 1480, currency: null }))
    expect(booked).toEqual(expect.objectContaining({ voucher: 'A412', amount: 1250, missingUnderlag: false, who: 'agent', personName: 'Anna Ek' }))
    expect(clientOwn).toEqual(expect.objectContaining({ who: 'client', personName: 'Lina Sjöberg', missingUnderlag: true, companyName: 'Sjöbris Frisör AB' }))
  })

  it('reads only the window, without imports, and only refused calls', async () => {
    await loadByraActivity(asClient(session), asClient(service), 'anna', NOW)
    const entryCalls = session.calls.filter((c) => c.table === 'journal_entries')
    expect(entryCalls).toContainEqual(expect.objectContaining({ method: 'gte', args: ['committed_at', '2026-12-11T12:00:00.000Z'] }))
    expect(entryCalls).toContainEqual(expect.objectContaining({ method: 'neq', args: ['source_type', 'import'] }))
    expect(entryCalls).toContainEqual(expect.objectContaining({ method: 'limit', args: [BOOKED_CAP] }))
    const logCalls = session.calls.filter((c) => c.table === 'event_log')
    expect(logCalls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['data->>isError', 'true'] }))
    expect(logCalls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['event_type', 'mcp.tool_called'] }))
  })

  it('asks each client for its missing underlag over the dates its own lines span, and names the Swedish day', async () => {
    const data = await loadByraActivity(asClient(session), asClient(service), 'anna', new Date('2026-12-17T23:30:00Z'))
    expect(data?.today).toBe('2026-12-18')
    const asked = session.calls.filter((c) => c.table === 'rpc:list_verifikat_missing_underlag').map((c) => c.args[0])
    expect(asked).toEqual([
      expect.objectContaining({ p_company_id: 'c1', p_date_from: '2026-12-17', p_date_to: '2026-12-17' }),
      expect.objectContaining({ p_company_id: 'c2', p_date_from: '2026-12-16', p_date_to: '2026-12-16' }),
    ])
  })

  it('throws when a read fails, so the page shows its error boundary', async () => {
    session.setTable('pending_operations', { data: null, error: { message: 'boom' } })
    await expect(loadByraActivity(asClient(session), asClient(service), 'anna', NOW)).rejects.toBeTruthy()
  })
})
