/**
 * gnubok_get_task as a tool: what it records. An agent run or an analysis
 * delivers its bodies inline instead of through load_skill, so the tool emits
 * mcp.skill_loaded for them itself, in the company the task runs in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/agent-skills/catalog', () => ({ loadSkillCatalog: vi.fn(), loadCatalogSkill: vi.fn() }))
vi.mock('@/lib/agent-skills/agent-bundle', async (original) => ({ ...(await original<object>()), loadAgentBundle: vi.fn() }))

import { eventBus } from '@/lib/events/bus'
import { loadCatalogSkill, loadSkillCatalog } from '@/lib/agent-skills/catalog'
import { loadAgentBundle } from '@/lib/agent-skills/agent-bundle'
import { analysisSkills } from '@/lib/agent-skills/analyses'
import { PREPARE_INSTRUCTIONS } from '@/lib/ai-handoff/tasks'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { workflowSkills } from '../skills'
import { tools, type ActorContext } from '../server'

const tool = tools.find((t) => t.name === 'gnubok_get_task')!
const actor: ActorContext = { type: 'api_key', id: 'key-1', label: 'MCP-klient (OAuth)', sessionId: 'session-1' }

/** Answers the company name and the key's stored client; every call is recorded. */
function db(storedClient: string | null = null) {
  const calls: Array<{ table: string; args: unknown[] }> = []
  return {
    calls,
    from(table: string) {
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      chain.eq = (...args: unknown[]) => { calls.push({ table, args }); return chain }
      chain.maybeSingle = async () => ({ data: table === 'companies' ? { name: 'Arcim Technology AB' } : table === 'api_keys' ? { client: storedClient } : null, error: null })
      return chain
    },
  }
}

describe('gnubok_get_task', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('lists unattended in its wire schema and stays a read', () => {
    expect((tool.inputSchema.properties as Record<string, unknown>).unattended).toEqual({ type: 'boolean' })
    expect(tool.annotations.readOnlyHint).toBe(true)
  })

  it('names only tools and skills that exist when it prepares the whole to-do list', () => {
    const text = PREPARE_INSTRUCTIONS.join('\n')
    const registry = new Set(tools.map((t) => t.name))
    const named = [...new Set(text.match(/gnubok_[a-z_]+/g))]
    expect(named.length).toBeGreaterThan(5)
    expect(named.filter((name) => !registry.has(name))).toEqual([])
    const slugs = new Set(workflowSkills.map((s) => s.slug))
    const skills = [...PREPARE_INSTRUCTIONS[1].matchAll(/([a-z-]+) \(/g)].map((m) => m[1])
    expect(skills).toEqual(['bookkeep', 'kvittojakten', 'reconcile-month', 'quarterly-vat-review', 'payroll-monthly'])
    expect(skills.filter((slug) => !slugs.has(slug))).toEqual([])
  })

  it.each([['sv', sv], ['en', en]] as const)('answers the kind each prompt in the app sends (%s)', async (_locale, messages) => {
    vi.mocked(loadSkillCatalog).mockResolvedValue([])
    vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined as never)
    const kindIn = (prompt: string) => /kind "([a-z-]+)"/.exec(prompt)?.[1]
    expect(kindIn(messages.hem.step_prepare_prompt)).toBe('prepare')
    expect(kindIn(messages.dashboard.first_thing_book_prompt)).toBe('bookkeep')
    for (const kind of ['prepare', 'bookkeep']) {
      await expect(tool.execute({ kind }, 'company-a', 'user-1', db() as never, actor)).resolves.toMatchObject({ kind, company_id: 'company-a' })
    }
  })

  it.each([['sv', sv], ['en', en]] as const)('sends a page of one\'s own to the skill that builds it, which names only tools that exist (%s)', (_locale, { hem_overview: hem }) => {
    const slug = /kind "skill:([a-z-]+)"/.exec(hem.request)?.[1]
    const skill = workflowSkills.find((s) => s.slug === slug)
    expect(hem.request).toContain('get_task')
    expect(skill?.itemKind).toBe('analysis')
    const registry = new Set(tools.map((t) => t.name))
    expect([...new Set(skill!.body.match(/gnubok_[a-z_]+/g))].filter((name) => !registry.has(name))).toEqual([])
  })

  it.each([['sv', sv], ['en', en]] as const)("keeps Hem's own requests to one sentence and the tool that knows the rest (%s)", (_locale, { dashboard }) => {
    for (const prompt of [dashboard.first_thing_once_prompt, dashboard.first_thing_weekly_prompt]) {
      expect(prompt).toContain('get_task')
      expect(prompt).not.toMatch(/unattended|kind/)
      expect(prompt.length).toBeLessThan(100)
    }
    expect(dashboard.first_thing_weekly_prompt).toContain('{when}')
    expect(dashboard.first_thing_prompt_company).toContain('company_id {companyId}')
  })

  it('records that a run was a scheduled one, and says nothing of it on a run with the person there', async () => {
    vi.mocked(loadSkillCatalog).mockResolvedValue([])
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined as never)
    const started = async (args: Record<string, unknown>) => {
      emit.mockClear()
      await tool.execute(args, 'company-a', 'user-1', db() as never, actor)
      return emit.mock.calls.map(([event]) => event as { type: string; payload: unknown }).find((e) => e.type === 'mcp.workflow_started')?.payload
    }
    expect(await started({ kind: 'bookkeep', unattended: true })).toMatchObject({ slug: 'task/bookkeep', unattended: true, userId: 'user-1', companyId: 'company-a' })
    expect(await started({ kind: 'bookkeep' })).not.toHaveProperty('unattended')
  })

  it('records an analysis it delivered inline, as load_skill would have', async () => {
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined as never)
    vi.mocked(loadCatalogSkill).mockResolvedValue(analysisSkills[1])
    const task = await tool.execute({ kind: 'skill:analys-kassaprognos' }, 'company-a', 'user-1', db() as never, actor) as { analysis: { slug: string } }
    expect(task.analysis.slug).toBe('analys-kassaprognos')
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'mcp.skill_loaded',
      payload: expect.objectContaining({ slug: 'analys-kassaprognos', tier: 'workflow', companyId: 'company-a', actorId: 'key-1', sessionId: 'session-1' }),
    }))
  })

  it('reads the key it was called with for a missing client', async () => {
    vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined as never)
    vi.mocked(loadAgentBundle).mockResolvedValue(null)
    const supabase = db('grok')
    await expect(tool.execute({ kind: 'agent:kvittojakten', __keyScopes: ['agent:read'] }, 'company-a', 'user-1', supabase as never, actor)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // With the key's scopes, which say whether the package names an employment agreement.
    expect(loadAgentBundle).toHaveBeenCalledWith(supabase, 'company-a', 'kvittojakten', 'grok', ['agent:read'])
    expect(supabase.calls).toContainEqual({ table: 'api_keys', args: ['id', 'key-1'] })
  })

  it('records an agent run in the company it ran in', async () => {
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined as never)
    vi.mocked(loadAgentBundle).mockResolvedValue({
      agent: { id: 'quarterly-vat-review', name: 'Momsdeklaration' },
      workflow: { slug: 'quarterly-vat-review', version: 4, body: '# Moms' },
      knowledge: [{ id: 'horizontal/swedish-vat', tier: 'horizontal', source: 'default', title: 'Moms', summary: '', version: 7, reviewed_at: null, body: '# VAT' }],
      industry_sections: [], references: [], company: [], connections: [],
      company_knowledge: { name: 'Arcim', org_number: null, facts: [], remembered: [], documents: { total: 0, look_up: [] } },
    })
    await tool.execute({ kind: 'agent:quarterly-vat-review', client: 'claude' }, 'company-a', 'user-1', db() as never, actor)
    const events = emit.mock.calls.map(([event]) => event as { type: string; payload: { slug: string; companyId: string } })
    expect(events.map((e) => ({ type: e.type, ...e.payload }))).toEqual([
      expect.objectContaining({ type: 'mcp.skill_loaded', slug: 'quarterly-vat-review', companyId: 'company-a' }),
      expect.objectContaining({ type: 'mcp.skill_loaded', slug: 'horizontal/swedish-vat', companyId: 'company-a' }),
      // What the agent set out to do, from the fixed task list.
      expect.objectContaining({ type: 'mcp.workflow_started', slug: 'agent/quarterly-vat-review', companyId: 'company-a' }),
    ])
  })
})
