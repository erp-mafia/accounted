/**
 * gnubok_remember_fact: where a fact came from (origin, the MCP client),
 * updating an older fact (replaces), which retires it so agents stop seeing
 * it, and what its description says memory is for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { isDefaultCatalogTool, tools } from '../server'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const tool = tools.find((t) => t.name === 'gnubok_remember_fact')!
const actor = { type: 'api_key' as const, id: 'key-1', client: 'claude' }

const saved = (id: string, content: string) => ({ id, kind: 'fact', content, created_at: '2026-10-29T08:00:00Z' })

beforeEach(() => reset())

describe('gnubok_remember_fact', () => {
  it('records origin conversation and the MCP client when the agent passes no origin', async () => {
    enqueue({ data: [] }) // dedup read: nothing similar
    enqueue({ data: { agent_memory_requires_approval: false } }) // the company saves at once
    enqueue({ data: saved('fact-1', 'Bolaget har två anställda sedan september.') })
    const result = await tool.execute({ content: 'Bolaget har två anställda sedan september.' }, 'company-a', 'user-1', supabase as never, actor)

    expect(result).toMatchObject({ fact_id: 'fact-1' })
    expect(result).not.toHaveProperty('replaced_fact_id')
    expect(findCalls('agent_memory', 'insert')[0][0]).toMatchObject({
      company_id: 'company-a',
      content: 'Bolaget har två anställda sedan september.',
      source: 'agent_learned',
      origin: 'conversation',
      client: 'claude',
    })
  })

  it('records the origin the agent names', async () => {
    enqueue({ data: [] })
    enqueue({ data: { agent_memory_requires_approval: false } }) // the company saves at once
    enqueue({ data: saved('fact-2', 'Ägaren tar lön, ingen utdelning.') })
    await tool.execute({ content: 'Ägaren tar lön, ingen utdelning.', origin: 'onboarding_import' }, 'company-a', 'user-1', supabase as never, actor)
    expect(findCalls('agent_memory', 'insert')[0][0]).toMatchObject({ origin: 'onboarding_import' })
  })

  it('refuses an unknown origin before reading anything', async () => {
    await expect(
      tool.execute({ content: 'Hyran är 12 000 kr.', origin: 'gossip' }, 'company-a', 'user-1', supabase as never, actor),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field: 'origin' }] })
    expect(findCalls('agent_memory', 'select')).toEqual([])
  })

  it('saves the update and retires the fact it replaces, without the duplicate check', async () => {
    enqueue({ data: { id: '0f0f0f0f-0000-4000-8000-000000000001', content: 'Hyran är 12 000 kr.' } }) // the fact to replace: active, this company
    enqueue({ data: { agent_memory_requires_approval: false } }) // the company saves at once
    enqueue({ data: saved('fact-new', 'Hyran höjs till 14 000 kr från januari 2027.') })
    enqueue({ data: null }) // retire
    const result = await tool.execute(
      { content: 'Hyran höjs till 14 000 kr från januari 2027.', replaces: '0f0f0f0f-0000-4000-8000-000000000001' },
      'company-a', 'user-1', supabase as never, actor,
    )

    expect(result).toMatchObject({ fact_id: 'fact-new', replaced_fact_id: '0f0f0f0f-0000-4000-8000-000000000001' })
    // The lookup is scoped to the company and to active facts.
    expect(findCalls('agent_memory', 'eq').slice(0, 3)).toEqual([['id', '0f0f0f0f-0000-4000-8000-000000000001'], ['company_id', 'company-a'], ['is_active', true]])
    // One read (the target), no dedup scan over the company's facts.
    expect(findCalls('agent_memory', 'limit')).toEqual([])
    const update = findCalls('agent_memory', 'update')[0][0] as Record<string, unknown>
    expect(update).toMatchObject({ is_active: false, superseded_by: 'fact-new' })
    expect(findCalls('agent_memory', 'eq').slice(-2)).toEqual([['id', '0f0f0f0f-0000-4000-8000-000000000001'], ['company_id', 'company-a']])
  })

  it('refuses to replace a fact that is not an active fact of this company, and writes nothing', async () => {
    enqueue({ data: null }) // not found in this company (another company's, retired or made up)
    await expect(
      tool.execute({ content: 'Hyran är 14 000 kr.', replaces: 'fact-of-another-company' }, 'company-a', 'user-1', supabase as never, actor),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field: 'replaces' }] })
    expect(findCalls('agent_memory', 'insert')).toEqual([])
    expect(findCalls('agent_memory', 'update')).toEqual([])
  })

  it('saves without origin and client while the migration that adds them has not run', async () => {
    enqueue({ data: [] })
    enqueue({ data: { agent_memory_requires_approval: false } }) // the company saves at once
    enqueue({ data: null, error: { code: 'PGRST204', message: "Could not find the 'client' column" } })
    enqueue({ data: saved('fact-3', 'Kunder i Tyskland sedan i våras.') })
    const result = await tool.execute({ content: 'Kunder i Tyskland sedan i våras.' }, 'company-a', 'user-1', supabase as never, actor)

    expect(result).toMatchObject({ fact_id: 'fact-3' })
    const inserts = findCalls('agent_memory', 'insert').map((args) => args[0] as Record<string, unknown>)
    expect(inserts).toHaveLength(2)
    expect(inserts[0]).toHaveProperty('origin', 'conversation')
    expect(inserts[1]).not.toHaveProperty('origin')
    expect(inserts[1]).not.toHaveProperty('client')
  })

  it('stores no client outside MCP', async () => {
    enqueue({ data: [] })
    enqueue({ data: { agent_memory_requires_approval: false } }) // the company saves at once
    enqueue({ data: saved('fact-4', 'Bokslut görs av byrån.') })
    await tool.execute({ content: 'Bokslut görs av byrån.' }, 'company-a', 'user-1', supabase as never, { type: 'user' })
    expect(findCalls('agent_memory', 'insert')[0][0]).toMatchObject({ client: null })
  })
})

describe('gnubok_remember_fact where the company reviews what agents learn', () => {
  /** Table-keyed answers: the staging reads and writes several tables in its own order. */
  function reviewing(memory: unknown[]) {
    const db = createTableMockSupabase({
      company_settings: { data: { agent_memory_requires_approval: true } },
      agent_memory: memory as never,
      pending_operations: [{ data: { id: 'op-1', operation_number: 7, status: 'pending' } }, { data: [] }] as never,
    })
    return db
  }

  it('writes the fact inactive, stages its approval and still answers every key the tool always has', async () => {
    const db = reviewing([{ data: [] }, { data: saved('fact-5', 'Bolaget hyr lager av AB Foo.') }])
    const result = (await tool.execute({ content: 'Bolaget hyr lager av AB Foo.' }, 'company-a', 'user-1', db.supabase as never, actor)) as Record<string, unknown>

    expect(db.findCalls('agent_memory', 'insert')[0]![0]).toMatchObject({ content: 'Bolaget hyr lager av AB Foo.', is_active: false, client: 'claude' })
    // The required keys stay: a connection's copy of the outputSchema demands them.
    expect(result).toMatchObject({ id: 'fact-5', fact_id: 'fact-5', kind: 'fact', content: 'Bolaget hyr lager av AB Foo.', staged: true, operation_id: 'op-1' })
    expect(String(result.message)).toContain('Att godkänna')
    const pending = db.findCalls('pending_operations', 'insert')[0]![0] as Record<string, unknown>
    expect(pending).toMatchObject({ operation_type: 'remember_fact', params: { fact_id: 'fact-5', replaces: null, answers_question_id: null, client: 'claude' } })
    expect(pending.preview_data).toMatchObject({ memory: 'Bolaget hyr lager av AB Foo.' })
  })

  it('retires nothing before the approval, and shows the approver the fact it would replace', async () => {
    const db = reviewing([
      { data: { id: '0f0f0f0f-0000-4000-8000-000000000001', content: 'Hyran är 12 000 kr.' } },
      { data: saved('fact-6', 'Hyran är 14 000 kr från januari 2027.') },
    ])
    await tool.execute({ content: 'Hyran är 14 000 kr från januari 2027.', replaces: '0f0f0f0f-0000-4000-8000-000000000001' }, 'company-a', 'user-1', db.supabase as never, actor)

    expect(db.findCalls('agent_memory', 'update')).toEqual([])
    const pending = db.findCalls('pending_operations', 'insert')[0]![0] as Record<string, unknown>
    expect(pending).toMatchObject({ params: { fact_id: 'fact-6', replaces: '0f0f0f0f-0000-4000-8000-000000000001' } })
    expect(pending.preview_data).toMatchObject({ memory: 'Hyran är 14 000 kr från januari 2027.', replaces_memory: 'Hyran är 12 000 kr.' })
  })

  it('stages nothing for a fact the company already knows in other words', async () => {
    const db = reviewing([
      { data: [{ id: 'fact-known', kind: 'fact', content: 'Bolaget hyr lager av AB Foo.', created_at: '2026-10-01T08:00:00Z', relevance_score: 0.5 }] },
      { data: null },
    ])
    const result = await tool.execute({ content: 'Bolaget hyr lager av AB Foo' }, 'company-a', 'user-1', db.supabase as never, actor)
    expect(result).toMatchObject({ fact_id: 'fact-known' })
    expect(db.findCalls('agent_memory', 'insert')).toEqual([])
    expect(db.findCalls('pending_operations', 'insert')).toEqual([])
  })
})

describe("gnubok_remember_fact's description", () => {
  /** The sentence that says where a note about one purchase belongs. */
  const PURCHASE_NOTE_PLACE =
    "A note about one purchase or verifikat (who took part, what a receipt was for) goes on that verifikat with gnubok_set_voucher_note or in the booking's description, not here."

  it('says memory is for what holds over time, and that the fact is saved at once', () => {
    expect(tool.description).toMatch(/^Save unprompted what the user says holds over time: /)
    expect(tool.description).toMatch(/ Saves at once\.$/)
  })

  it('tells the agent to save what the user says without waiting to be asked', () => {
    // The agent read "saves at once" as "saves when the user asks", so a
    // fact stated in passing was never kept and had to be told again.
    expect(tool.description).toContain('unprompted')
    expect(tool.description).toContain('what the user says')
  })

  it('says a note about one purchase goes on its verifikat or in the booking, not into memory', () => {
    expect(tool.description).toContain(PURCHASE_NOTE_PLACE)
  })

  it('stays within the description limit, and sends the agent to a tool that tools/list carries', () => {
    expect(tool.description.length).toBeLessThanOrEqual(280)
    const noteTool = tools.find((t) => t.name === 'gnubok_set_voucher_note')
    expect(noteTool).toBeDefined()
    expect(isDefaultCatalogTool(noteTool!)).toBe(true)
  })
})
