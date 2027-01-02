import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readAiConfig } from '../config'
import { createOpenAICompatibleService } from '../services/openai-compatible'
import { StructuredAnswerError } from '../structured-answer-error'
import { THINKING_ROOM_TOKENS } from '../tokens'

// A chat-completions endpoint over real HTTP, asked through the real AI SDK.
// What the model thinks counts toward max_tokens, so a budget smaller than
// the thinking comes back as an empty answer with finish_reason "length", as
// Ollama answers it. One token is one character of the answer here.
let model = { thinks: 0, writes: '' }
let server: Server
let budgets: number[] = []
const savedEnv = { ...process.env }

beforeEach(async () => {
  budgets = []
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const request = JSON.parse(body) as { max_tokens: number; model: string }
      budgets.push(request.max_tokens)
      const content = model.writes.slice(0, Math.max(0, request.max_tokens - model.thinks))
      const whole = content === model.writes
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 1,
          model: request.model,
          choices: [{ index: 0, finish_reason: whole ? 'stop' : 'length', message: { role: 'assistant', content, reasoning: 'hm' } }],
          usage: { prompt_tokens: 20, completion_tokens: whole ? model.thinks + content.length : request.max_tokens, total_tokens: 0 },
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  for (const key of Object.keys(process.env)) if (/^(AI_|AWS_|ANTHROPIC_|BEDROCK_)/.test(key)) delete process.env[key]
  process.env.AI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  process.env.AI_MODEL = 'a-model'
})
afterEach(async () => {
  process.env = { ...savedEnv }
  await new Promise((resolve) => server.close(resolve))
})

const question = {
  tier: 'cheap' as const,
  prompt: 'Hej?',
  maxTokens: 700,
  schema: { name: 'answer', jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } },
}

describe.each([{ strict: 'false' }, { strict: 'true' }])('a structured answer with AI_STRICT_JSON=$strict', ({ strict }) => {
  beforeEach(() => {
    process.env.AI_STRICT_JSON = strict
  })

  it('is asked for again with room when the model spent the budget thinking, and with the room at once the next time', async () => {
    model = { thinks: 1_500, writes: '{"answer":"hej"}' }
    const svc = createOpenAICompatibleService(readAiConfig())
    const first = await svc.generateStructured(question)
    expect(first.value).toEqual({ answer: 'hej' })
    expect(budgets).toEqual([700, 700 + THINKING_ROOM_TOKENS])
    // Both calls are paid for.
    expect(first.usage).toMatchObject({ inputTokens: 40, outputTokens: 700 + 1_516 })

    expect((await svc.generateStructured(question)).value).toEqual({ answer: 'hej' })
    expect(budgets.slice(2)).toEqual([700 + THINKING_ROOM_TOKENS])
  })

  it('is one call at the caller budget when the model answers within it', async () => {
    model = { thinks: 0, writes: '{"answer":"hej"}' }
    const svc = createOpenAICompatibleService(readAiConfig())
    expect((await svc.generateStructured(question)).value).toEqual({ answer: 'hej' })
    expect(budgets).toEqual([700])
  })

  it('that never comes fails as one, with the stop reason and without the text', async () => {
    model = { thinks: 50_000, writes: '{"answer":"hej"}' }
    const svc = createOpenAICompatibleService(readAiConfig())
    const err = await svc.generateStructured(question).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StructuredAnswerError)
    expect(err).toMatchObject({ stopReason: 'length', message: expect.stringContaining('output budget of 8700 tokens') })
    expect(budgets).toEqual([700, 700 + THINKING_ROOM_TOKENS])
  })
})

describe('a structured answer cut off after it began', () => {
  it('is not read as the object nested in it', async () => {
    model = { thinks: 0, writes: `{"seller":{"answer":"inner"},"note":"${'x'.repeat(900)}","answer":"hej"}` }
    const svc = createOpenAICompatibleService(readAiConfig())
    expect((await svc.generateStructured(question)).value).toMatchObject({ answer: 'hej', seller: { answer: 'inner' } })
    expect(budgets).toEqual([700, 700 + THINKING_ROOM_TOKENS])
  })

  it('is taken as it is when the object was finished and only the talk after it is missing', async () => {
    model = { thinks: 0, writes: `Here: {"answer":"hej"} ${'and so on '.repeat(2_000)}` }
    const svc = createOpenAICompatibleService(readAiConfig())
    expect((await svc.generateStructured(question)).value).toEqual({ answer: 'hej' })
    expect(budgets).toEqual([700])
  })
})

it('a text answer says when it was cut off', async () => {
  model = { thinks: 1_500, writes: 'hej' }
  const svc = createOpenAICompatibleService(readAiConfig())
  expect(await svc.generateText({ tier: 'assistant', prompt: 'Hej?', maxTokens: 32 })).toMatchObject({ text: '', truncated: true, stopReason: 'length' })
  const whole = await svc.generateText({ tier: 'assistant', prompt: 'Hej?', maxTokens: 16_000 })
  expect(whole).toMatchObject({ text: 'hej', stopReason: 'stop' })
  expect(whole.truncated).toBeUndefined()
})

it('a document reading cut off under AI_STRICT_JSON comes back marked truncated, so the reader can ask for more', async () => {
  process.env.AI_STRICT_JSON = 'true'
  model = { thinks: 0, writes: `{"lines":"${'x'.repeat(200)}"}` }
  const svc = createOpenAICompatibleService(readAiConfig())
  const read = (maxTokens: number) =>
    svc.extractFromDocument({ document: { kind: 'text', text: 'Total 100' }, system: 'S', instruction: 'I', maxTokens, jsonSchema: { type: 'object' } })
  expect(await read(100)).toMatchObject({ ok: true, truncated: true, text: model.writes.slice(0, 100) })
  expect(await read(1_000)).toMatchObject({ ok: true, text: model.writes })
})
