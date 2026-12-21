import { describe, it, expect, vi } from 'vitest'
import { usageRow, withAiMeter, withMetering, recordAiUsage, aiRefusedFor, AiSwitchedOffError, isAiSwitchedOffError, type AiUsageRow } from '../meter'
import { forgetAiSwitch } from '@/lib/legal/data-choices-store'
import { createTableMockSupabase } from '@/tests/helpers'
import type { AiService } from '../types'

const usage = { inputTokens: 1200, outputTokens: 300, cacheCreationInputTokens: null, cacheReadInputTokens: 800 }

function fakeService(): AiService {
  return {
    provider: 'bedrock',
    capabilities: {} as AiService['capabilities'],
    modelFor: () => 'eu.anthropic.claude-haiku-4-5',
    generateText: vi.fn(async () => ({ text: 'ok', model: 'eu.anthropic.claude-sonnet-5', usage })),
    generateStructured: vi.fn(async () => ({ value: {}, model: 'eu.anthropic.claude-haiku-4-5', usage })),
    extractFromDocument: vi.fn(async () => ({ ok: true as const, text: 't', model: 'eu.anthropic.claude-sonnet-5', usage })),
  }
}

describe('the AI meter: every model call leaves a row with its tokens', () => {
  it('records each call with the label on the request', async () => {
    const rows: AiUsageRow[] = []
    const ai = withMetering(fakeService(), async (r) => { rows.push(r) })
    await ai.generateStructured({ tier: 'cheap', prompt: 'p', maxTokens: 10, schema: { name: 's', jsonSchema: {} }, meter: { feature: 'arkiv_classify', companyId: 'co-1' } })
    expect(rows).toEqual([{ company_id: 'co-1', feature: 'arkiv_classify', tier: 'cheap', model: 'eu.anthropic.claude-haiku-4-5', input_tokens: 1200, output_tokens: 300, cache_read_tokens: 800, cache_write_tokens: 0 }])
  })

  it('takes the label from the surrounding scope when the request has none, and records unlabelled calls too', async () => {
    const rows: AiUsageRow[] = []
    const ai = withMetering(fakeService(), async (r) => { rows.push(r) })
    await withAiMeter({ feature: 'document_read', companyId: 'co-2' }, () => ai.extractFromDocument({ document: { kind: 'text', text: 'x' }, system: 's', instruction: 'i', maxTokens: 10 }))
    await ai.generateText({ tier: 'assistant', prompt: 'p', maxTokens: 10 })
    expect(rows.map((r) => [r.feature, r.company_id, r.tier])).toEqual([['document_read', 'co-2', 'extraction'], ['unlabeled', null, 'assistant']])
  })

  it('does not record a skipped document read, and a failing meter never fails the call', async () => {
    const service = fakeService()
    service.extractFromDocument = vi.fn(async () => ({ ok: false as const, skipped: 'ai_unconfigured' as const }))
    const record = vi.fn(async () => undefined)
    await withMetering(service, record).extractFromDocument({ document: { kind: 'text', text: 'x' }, system: 's', instruction: 'i', maxTokens: 10 })
    expect(record).not.toHaveBeenCalled()
    const failing = { from: () => ({ insert: async () => { throw new Error('down') } }) }
    await expect(recordAiUsage(usageRow(undefined, 'cheap', 'm', usage), failing as never)).resolves.toBeUndefined()
  })
})

describe('the AI meter keeps the company switch: a company that switched AI off never reaches the model', () => {
  const off = (companyId: string) => async (id: string) => id === companyId

  it('refuses generateText and generateStructured for that company, before the model is called', async () => {
    const service = fakeService()
    const record = vi.fn(async () => undefined)
    const ai = withMetering(service, record, off('co-off'))
    await expect(ai.generateText({ tier: 'assistant', prompt: 'p', maxTokens: 10, meter: { feature: 'ask', companyId: 'co-off' } })).rejects.toBeInstanceOf(AiSwitchedOffError)
    await expect(
      ai.generateStructured({ tier: 'cheap', prompt: 'p', maxTokens: 10, schema: { name: 's', jsonSchema: {} }, meter: { feature: 'arkiv_classify', companyId: 'co-off' } }),
    ).rejects.toSatisfy(isAiSwitchedOffError)
    expect(service.generateText).not.toHaveBeenCalled()
    expect(service.generateStructured).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  it('answers a document read as skipped, and reads the company from the surrounding scope', async () => {
    const service = fakeService()
    const ai = withMetering(service, async () => undefined, off('co-off'))
    const out = await withAiMeter({ feature: 'document_read', companyId: 'co-off' }, () =>
      ai.extractFromDocument({ document: { kind: 'text', text: 'x' }, system: 's', instruction: 'i', maxTokens: 10 }),
    )
    expect(out).toEqual({ ok: false, skipped: 'ai_switched_off' })
    expect(service.extractFromDocument).not.toHaveBeenCalled()
  })

  it('lets every other company and an unlabelled call through', async () => {
    const service = fakeService()
    const switchedOff = vi.fn(off('co-off'))
    const ai = withMetering(service, async () => undefined, switchedOff)
    await ai.generateText({ tier: 'assistant', prompt: 'p', maxTokens: 10, meter: { feature: 'ask', companyId: 'co-on' } })
    await ai.generateText({ tier: 'assistant', prompt: 'p', maxTokens: 10 })
    expect(service.generateText).toHaveBeenCalledTimes(2)
    // No company, nothing to ask.
    expect(switchedOff).toHaveBeenCalledTimes(1)
  })
})

describe('aiRefusedFor: the answer the meter asks before every labelled call', () => {
  const COMPANY = '00000000-0000-4000-8000-00000000c0de'

  function db(settings: { data: unknown; error?: unknown }, aiConfig: { data: unknown; error?: unknown } = { data: null }) {
    forgetAiSwitch()
    const mock = createTableMockSupabase()
    mock.setTable('company_settings', settings)
    mock.setTable('company_capability_config', aiConfig)
    return mock
  }

  it('refuses a sandbox company, whatever door the call came through, and when the sandbox flag cannot be read', async () => {
    expect(await aiRefusedFor(db({ data: { is_sandbox: true } }).supabase as never, COMPANY)).toBe(true)
    expect(await aiRefusedFor(db({ data: null, error: { message: 'boom' } }).supabase as never, COMPANY)).toBe(true)
  })

  it('lets a real company through unless it switched AI off', async () => {
    expect(await aiRefusedFor(db({ data: { is_sandbox: false } }).supabase as never, COMPANY)).toBe(false)
    expect(await aiRefusedFor(db({ data: null }).supabase as never, COMPANY)).toBe(false)
    expect(await aiRefusedFor(db({ data: { is_sandbox: false } }, { data: { enabled: false } }).supabase as never, COMPANY)).toBe(true)
  })

  it('reads no sandbox flag for a label that is no company id', async () => {
    const mock = db({ data: { is_sandbox: true } })
    expect(await aiRefusedFor(mock.supabase as never, 'not-a-company')).toBe(false)
    expect(mock.tables()).not.toContain('company_settings')
  })
})
