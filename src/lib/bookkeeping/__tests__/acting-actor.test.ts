import { describe, expect, it } from 'vitest'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { actingAuditActor, actingHistoryActor } from '../acting-actor'

describe('who a decision record names', () => {
  it('names the person for their own act, by id alone, and outside a scope', async () => {
    const inScope = await runWithActor({ type: 'user', label: 'anna@example.test', userId: 'user-1' }, async () => [
      actingAuditActor('user-1'),
      actingHistoryActor('user-1'),
    ])
    expect(inScope).toEqual([
      { user_id: 'user-1', actor_type: 'user' },
      { type: 'user', id: 'user-1' },
    ])
    expect(actingAuditActor('user-1')).toEqual({ user_id: 'user-1', actor_type: 'user' })
    expect(actingHistoryActor('user-1')).toEqual({ type: 'user', id: 'user-1' })
  })

  it('names an agent or a key, and the person it acted for', async () => {
    const read = (type: 'mcp_oauth' | 'api_key' | 'service_account', label: string) =>
      runWithActor({ type, label, userId: 'user-1' }, async () => [actingAuditActor('user-1'), actingHistoryActor('user-1')])

    expect(await read('mcp_oauth', 'Claude (Anthropic)')).toEqual([
      { user_id: 'user-1', actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)' },
      { type: 'api_key', id: 'user-1', label: 'Claude (Anthropic)' },
    ])
    expect(await read('api_key', 'Lagerskript')).toEqual([
      { user_id: 'user-1', actor_type: 'api_key', actor_label: 'Lagerskript' },
      { type: 'api_key', id: 'user-1', label: 'Lagerskript' },
    ])
    expect(await read('service_account', 'Lager')).toEqual([
      { user_id: 'user-1', actor_type: 'service_account', actor_label: 'Lager' },
      { type: 'service_account', id: 'user-1', label: 'Lager' },
    ])
  })

  it('leaves out a label the history refuses, so the record is still written', async () => {
    const actor = await runWithActor({ type: 'api_key', label: 'nyckel 000000-0000' }, async () => actingHistoryActor('user-1'))
    expect(actor).toEqual({ type: 'api_key', id: 'user-1' })
  })
})
