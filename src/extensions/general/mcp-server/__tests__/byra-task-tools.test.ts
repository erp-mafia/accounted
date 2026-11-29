/**
 * The accounting firm's recurring tasks on MCP (#4166).
 *
 * gnubok_list_byra_tasks is hand-written and company-independent: the week
 * across the clients the key's user reaches, within the key's allowlist, or
 * the pinned client alone. The four writes are generated from
 * lib/operations/byra-tasks.ts (their behaviour is tested there and on v1);
 * here: they commit directly under tasks:write and never stage.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { DIRECT_WRITE_SCOPES, TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'

const mocks = vi.hoisted(() => ({ membership: vi.fn(), names: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/clients/fetch-client-overview')>()),
  getByraMembership: (...a: unknown[]) => mocks.membership(...a),
}))
vi.mock('@/lib/attribution/person-names', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/attribution/person-names')>()),
  resolvePersonNames: (...a: unknown[]) => mocks.names(...a),
}))

import { isStagingTool, tools } from '../server'
import { isCompanyDependentTool } from '../company-routing'

const TEAM = '2a7a9e8c-4c2e-4a68-9a1a-4f0f6f3f2a10'
const ALFA = '8fd5b1f4-0000-4000-8000-000000000001'
const BETA = '8fd5b1f4-0000-4000-8000-000000000002'
const SARA = '0d1d0000-0000-4000-8000-000000000003'

const tool = (name: string) => {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return found
}
const list = tool('gnubok_list_byra_tasks')

type Chain = Array<{ method: string; args: unknown[] }>
const inIds = (chain: Chain, column: string) =>
  (chain.find((c) => c.method === 'in' && c.args[0] === column)?.args[1] ?? []) as string[]

let db: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'member' })
  mocks.names.mockResolvedValue(new Map([[SARA, 'Sara Lind']]))
  db = createTableMockSupabase({
    'rpc:byra_task_clients_for': { data: [{ team_id: TEAM, company_id: ALFA }, { team_id: TEAM, company_id: BETA }] },
    companies: (chain: Chain) => ({
      data: [{ id: ALFA, name: 'Alfa AB' }, { id: BETA, name: 'Beta AB' }].filter((c) => inIds(chain, 'id').includes(c.id)),
    }),
    company_settings: { data: [] },
    team_members: { data: [{ user_id: SARA }] },
    company_members: { data: [] },
    byra_task_rules: { data: [] },
    byra_task_completions: { data: [] },
  })
})

const run = (args: Record<string, unknown>, actor: Record<string, unknown> = {}) =>
  list.execute(args, ALFA, SARA, db.supabase as unknown as SupabaseClient, { type: 'api_key', id: 'ak_1', label: 'Byråns agent', ...actor } as never)

describe('gnubok_list_byra_tasks', () => {
  it('is a company-independent read under companies:read, found through search', () => {
    expect(isCompanyDependentTool('gnubok_list_byra_tasks')).toBe(false)
    expect(TOOL_SCOPE_MAP.gnubok_list_byra_tasks).toBe('companies:read')
    expect(list.annotations.readOnlyHint).toBe(true)
    expect(list.catalogVisibility).toBe('search')
  })

  it("answers the week for the key's user, across the clients the database clears", async () => {
    const result = (await run({})) as { team: unknown; days: unknown[]; rules: unknown[]; people: Array<{ user_id: string; is_you: boolean }> }
    expect(result.team).toEqual({ id: TEAM, name: 'Byrån' })
    expect(result.days).toHaveLength(7)
    expect(result.people).toEqual([{ user_id: SARA, name: 'Sara Lind', is_you: true, company_ids: [] }])
    expect(db.findCall('rpc:byra_task_clients_for', 'rpc')).toEqual([{ p_user_id: SARA, p_for_write: false }])
    expect(db.findCall('companies', 'in')).toEqual(['id', [ALFA, BETA]])
  })

  it("stays within the key's allowlist, and on a pinned connection within the pinned client", async () => {
    await run({}, { allowedCompanyIds: [BETA] })
    expect(db.findCall('companies', 'in')).toEqual(['id', [BETA]])
    db.reset()
    await run({}, { allowedCompanyIds: null, pinnedCompanyId: ALFA })
    expect(db.findCall('companies', 'in')).toEqual(['id', [ALFA]])
  })

  it('refuses a week that is no date and an owner that is neither a user id nor none', async () => {
    await expect(run({ week: '2026-02-31' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [expect.objectContaining({ field: 'week' })] })
    await expect(run({ owner: 'sara' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [expect.objectContaining({ field: 'owner' })] })
    // A value of another type is refused too, not read as left out.
    await expect(run({ week: 20261126 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [expect.objectContaining({ field: 'week' })] })
    await expect(run({ owner: false })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [expect.objectContaining({ field: 'owner' })] })
    expect(mocks.membership).not.toHaveBeenCalled()
  })

  it('says so outside every byrå team, and while the database is not ready', async () => {
    mocks.membership.mockResolvedValueOnce(null)
    await expect(run({})).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/byrås team/) })
    db.setTable('rpc:byra_task_clients_for', { error: { code: 'PGRST202', message: 'Could not find the function' } })
    await expect(run({})).rejects.toMatchObject({ code: 'TRANSIENT_ERROR' })
  })
})

describe('the task writes', () => {
  const writes = ['gnubok_create_byra_task', 'gnubok_update_byra_task', 'gnubok_remove_byra_task', 'gnubok_complete_byra_task']

  it('commit directly under tasks:write, a direct-write scope, and never stage', () => {
    expect(DIRECT_WRITE_SCOPES).toContain('tasks:write')
    for (const name of writes) {
      expect(TOOL_SCOPE_MAP[name], name).toBe('tasks:write')
      expect(isStagingTool(tool(name)), name).toBe(false)
      expect(tool(name).annotations.readOnlyHint, name).not.toBe(true)
      expect(isCompanyDependentTool(name), name).toBe(true)
    }
  })
})
