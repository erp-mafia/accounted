import type Anthropic from '@anthropic-ai/sdk'
import { StructuredAnswerError } from '../structured-answer-error'
import { createAiClient, toProviderModelId, type AiClient } from '../provider'
import type { ResolvedAiConfig } from '../config'
import { capabilitiesFor } from '../config'
import type {
  AiChatTurn,
  AiDocumentInput,
  AiService,
  AiTier,
  AiToolDef,
  AiUsage,
  ExtractFromDocumentRequest,
  ExtractFromDocumentResult,
  GenerateStructuredRequest,
  GenerateStructuredResult,
  GenerateTextRequest,
  GenerateTextResult,
} from '../types'

const DEFAULT_MAX_STEPS = 4

// Bound a serialized tool result before it enters the model context. Mirrors
// boundToolResultText in lib/agent/chat/run-turn.ts: same 40k-char ceiling
// (~10k tokens, well under the ~25k-token practical ceiling for a single tool
// return). Unbounded, one large read (full OCR text, a big ledger report) is
// re-sent on every later loop turn and can eat the whole max_tokens budget
// before the model produces any visible text.
const MAX_TOOL_RESULT_CHARS = 40_000

function boundToolResult(raw: string): string {
  if (raw.length <= MAX_TOOL_RESULT_CHARS) return raw
  const head = raw.slice(0, MAX_TOOL_RESULT_CHARS)
  return `${head}\n\n[avkortat: resultatet var ${raw.length} tecken, visar de första ${MAX_TOOL_RESULT_CHARS}. Be om en smalare sökning (limit, datumintervall, specifikt id eller fält) för att se mer.]`
}

// The user-turn text of the final no-tools turn. Without it the model gets a
// transcript that ends on tool results (or on a turn it already ended without
// text) and nothing that says "answer now", so the forced turn can come back
// empty too. Anthropic's stop-reason guide for an empty end_turn says exactly
// this: add a continuation prompt as a new user message, never resend the
// request unchanged (the model already decided it was done). Text after tool
// results is only harmful as a recurring pattern in the history; here it
// closes the conversation.
const FINAL_ANSWER_REQUEST =
  'Answer the question now, in plain text, from what you have already gathered. Do not call any more tools. If that is not enough to answer, say what is missing. Keep to the reply language your instructions set.'

/**
 * The transcript plus the final answer request. Appended to the closing user
 * turn (tool results, or the question itself): the API merges consecutive
 * user messages into one turn anyway, and one explicit turn is valid on every
 * backend.
 */
function withFinalAnswerRequest(
  messages: Anthropic.Messages.MessageParam[],
): Anthropic.Messages.MessageParam[] {
  const ask: Anthropic.Messages.TextBlockParam = { type: 'text', text: FINAL_ANSWER_REQUEST }
  const last = messages[messages.length - 1]
  if (last?.role !== 'user') return [...messages, { role: 'user', content: [ask] }]
  const blocks: Anthropic.Messages.ContentBlockParam[] =
    typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content
  return [...messages.slice(0, -1), { role: 'user', content: [...blocks, ask] }]
}

const EMPTY_USAGE: AiUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
}

/**
 * Earlier turns as real message turns, then the prompt as the final user
 * message. With no history this is exactly the single-message array every
 * non-chat caller sent before (hosted stays byte-identical for them).
 */
function messagesFor(
  prompt: string,
  history: AiChatTurn[] | undefined,
): Anthropic.Messages.MessageParam[] {
  const prior: Anthropic.Messages.MessageParam[] = (history ?? []).map((t) => ({
    role: t.role,
    content: t.text,
  }))
  return [...prior, { role: 'user', content: prompt }]
}

/** Sum usage across the turns of a tool loop so the reported cost is truthful. */
function addUsage(a: AiUsage, b: AiUsage): AiUsage {
  const s = (x: number | null, y: number | null) => (x ?? 0) + (y ?? 0)
  return {
    inputTokens: s(a.inputTokens, b.inputTokens),
    outputTokens: s(a.outputTokens, b.outputTokens),
    cacheCreationInputTokens: s(a.cacheCreationInputTokens, b.cacheCreationInputTokens),
    cacheReadInputTokens: s(a.cacheReadInputTokens, b.cacheReadInputTokens),
  }
}

// The 5-minute cache both backends keep. No ttl: Bedrock ignores the longer
// one (lib/agent/composer/client.ts), and an entry only has to outlive the
// tool loop that wrote it or the next question a few minutes later.
const CACHE_MARK = { type: 'ephemeral' as const }

/**
 * The system prompt as one cached block. Tools render before it, so the mark
 * covers the tool definitions too: one prefix for every caller that sends the
 * same tools and the same prompt.
 */
function cachedSystem(system: string): Anthropic.Messages.TextBlockParam[] {
  return [{ type: 'text', text: system, cache_control: CACHE_MARK }]
}

/**
 * The transcript with a cache mark on the last block of its last message, on
 * a copy: the transcript itself stays unmarked, so a tool loop moves one mark
 * forward turn by turn and never collects more than the four a request may
 * carry. Each turn then reads what the turn before it sent.
 */
function withCacheMark(messages: Anthropic.Messages.MessageParam[]): Anthropic.Messages.MessageParam[] {
  const last = messages[messages.length - 1]
  if (!last) return messages
  const blocks: Anthropic.Messages.ContentBlockParam[] =
    typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : [...last.content]
  const tail = blocks[blocks.length - 1]
  // Only the blocks this service itself puts last: the prompt text and tool results.
  if (!tail || (tail.type !== 'text' && tail.type !== 'tool_result')) return messages
  if (tail.type === 'text' && tail.text.length === 0) return messages
  blocks[blocks.length - 1] = { ...tail, cache_control: CACHE_MARK }
  return [...messages.slice(0, -1), { ...last, content: blocks }]
}

/**
 * The Anthropic family (AWS Bedrock and the direct API) behind the job-shaped
 * interface. Delegates to the existing client factory and builds the EXACT
 * request literals the call sites built before the abstraction existed, so
 * hosted stays byte-identical on the wire: the request-shape tests in
 * lib/ai/__tests__ deep-equal those literals.
 */

type MessageCreateParams = Anthropic.Messages.MessageCreateParamsNonStreaming

function usageOf(resp: { usage?: unknown }): AiUsage {
  const usage = (resp.usage ?? {}) as {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number | null
    cache_read_input_tokens?: number | null
  }
  return {
    inputTokens: usage.input_tokens ?? null,
    outputTokens: usage.output_tokens ?? null,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? null,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? null,
  }
}

function textOf(resp: { content: Array<{ type: string; text?: string }> }): string {
  return resp.content
    .flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    .join('')
    .trim()
}

/** How the last turn ended, for the caller: cut off at max_tokens, and the raw reason for logs. */
function endOf(resp: { stop_reason?: string | null }): Pick<GenerateTextResult, 'truncated' | 'stopReason'> {
  return {
    ...(resp.stop_reason === 'max_tokens' ? { truncated: true as const } : {}),
    ...(resp.stop_reason ? { stopReason: resp.stop_reason } : {}),
  }
}

/** User content blocks for one document + trailing instruction. Same literals the inbox extractor sent. */
export function buildAnthropicDocumentContent(
  document: AiDocumentInput,
  instruction: string
): Anthropic.Messages.ContentBlockParam[] {
  const tail = { type: 'text' as const, text: instruction }
  if (document.kind === 'text') {
    return [{ type: 'text' as const, text: document.text }, tail]
  }
  const base64 = document.data.toString('base64')
  if (document.kind === 'pdf') {
    return [
      {
        type: 'document' as const,
        source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: base64 },
      },
      tail,
    ]
  }
  return [
    {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: document.mediaType, data: base64 },
    },
    tail,
  ]
}

// Claude Sonnet 5.5, Opus 5.5, and Fable and Mythos from 5.1 answer a forced
// tool_choice, and thinking switched off with {type: 'disabled'}, with a 400.
// They get the same question as structured outputs instead. A bare id, a
// Bedrock profile id, either way.
const NO_FORCED_TOOL = /claude-(?:(?:sonnet|opus)-5-5|(?:fable|mythos)-5-[12])(?!\d)/
const TAKES_BETWEEN_TOOLS = /claude-sonnet-5-5(?!\d)/

/**
 * Room for thinking on top of the caller's maxTokens, on a model that always
 * thinks (all of those but Sonnet 5.5). Thinking counts toward max_tokens, and a caller's number
 * is the size of the answer: 700 for an account choice would be spent before
 * the answer began. Only what is used is billed.
 */
const THINKING_ROOM_TOKENS = 8_000

/** Whether the model refuses a forced tool_choice, so generateStructured asks it for JSON output instead. */
export function refusesForcedTool(model: string): boolean {
  return NO_FORCED_TOOL.test(model)
}

/** The max_tokens generateStructured sends this model for an answer of maxTokens. */
export function structuredMaxTokens(model: string, maxTokens: number): number {
  return refusesForcedTool(model) && !TAKES_BETWEEN_TOOLS.test(model) ? maxTokens + THINKING_ROOM_TOKENS : maxTokens
}

// What the API's schema compiler refuses and a caller here may write. Leaving
// one out loses nothing: the answer is never taken as valid, callers check it.
const UNCOMPILED_KEYWORDS: ReadonlySet<string> = new Set([
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'uniqueItems',
])

/**
 * A caller's schema as output_config.format takes it: without the keywords
 * above, every object closed. Not the SDK's own helper
 * (helpers/json-schema): in the installed version it moves `enum` into the
 * description, and a closed choice would no longer be one.
 */
function compilableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (UNCOMPILED_KEYWORDS.has(key)) continue
    if (key === 'items') out.items = compilableSchema(value as Record<string, unknown>)
    else if (key === 'properties') {
      out.properties = Object.fromEntries(
        Object.entries(value as Record<string, Record<string, unknown>>).map(([name, property]) => [name, compilableSchema(property)]),
      )
    } else out[key] = value
  }
  if ([out.type].flat().includes('object')) out.additionalProperties = false
  return out
}

/**
 * The structured question for a model that refuses a forced tool: the schema
 * as output_config.format, so the answer is JSON text that follows it.
 *
 * Sonnet 5.5 is asked with 'between_tools', its way of turning thinking off,
 * so the caller's maxTokens stays the size of the answer. The others always
 * think: effort limits how much, and they get room for it. Effort is 'low'
 * unless the caller says otherwise.
 */
function jsonOutputParams(model: string, req: GenerateStructuredRequest): MessageCreateParams {
  return {
    model,
    max_tokens: structuredMaxTokens(model, req.maxTokens),
    ...(req.system ? { system: req.system } : {}),
    // The installed SDK's types do not list between_tools yet; the API takes it.
    ...(TAKES_BETWEEN_TOOLS.test(model)
      ? { thinking: { type: 'between_tools' } as unknown as Anthropic.Messages.ThinkingConfigParam }
      : {}),
    output_config: { effort: req.effort ?? 'low', format: { type: 'json_schema', schema: compilableSchema(req.schema.jsonSchema) } },
    messages: [{ role: 'user', content: req.prompt }],
  }
}

/** The object in a JSON-output answer, or undefined when the text is not one (a refusal, an answer cut off at max_tokens). */
function jsonOutputOf(resp: Anthropic.Messages.Message): unknown {
  if (resp.stop_reason === 'refusal' || resp.stop_reason === 'max_tokens') return undefined
  try {
    return JSON.parse(textOf(resp))
  } catch {
    // Not JSON is no answer: generateStructured throws on undefined, with the stop reason.
    return undefined
  }
}

export function createAnthropicFamilyService(cfg: ResolvedAiConfig): AiService {
  let client: AiClient | null = null
  const getClient = async (): Promise<AiClient> => {
    if (!client) client = await createAiClient()
    return client
  }
  const modelFor = (tier: AiTier): string =>
    // The Anthropic family always has a model (Claude default), so the null
    // branch is unreachable; keep the fallback so the type stays honest.
    toProviderModelId(cfg.models[tier] ?? 'claude-sonnet-5', cfg.provider)

  return {
    provider: cfg.provider,
    capabilities: capabilitiesFor(cfg),
    modelFor,

    async generateText(req: GenerateTextRequest): Promise<GenerateTextResult> {
      const model = modelFor(req.tier)
      // A request option, never a body field: the request on the wire is unchanged.
      const options = req.signal ? { signal: req.signal } : undefined

      // The opt-in parts of a request (types.ts: effort, cachePrompt,
      // onProgress). A caller that sets none of them sends exactly the
      // literals below, as before they existed.
      const system = req.system ? (req.cachePrompt ? cachedSystem(req.system) : req.system) : undefined
      const effort = req.effort ? { output_config: { effort: req.effort } } : {}
      const marked = (messages: Anthropic.Messages.MessageParam[]) =>
        req.cachePrompt ? withCacheMark(messages) : messages
      // One model turn. With onProgress the same request is streamed and its
      // text handed on as it arrives; the assembled message is what the loop
      // reads either way, so both paths decide alike.
      const onProgress = req.onProgress
      const send = async (params: MessageCreateParams): Promise<Anthropic.Messages.Message> => {
        const client = await getClient()
        if (!onProgress) return client.messages.create(params, options)
        const stream = client.messages.stream(params, options)
        stream.on('text', (delta) => onProgress({ type: 'text', delta }))
        return stream.finalMessage()
      }

      // Fast path (unchanged: keeps hosted byte-identical for every non-tool
      // caller, which is all of them today): one turn, no tools.
      if (!req.tools || req.tools.length === 0) {
        const params: MessageCreateParams = {
          model,
          max_tokens: req.maxTokens,
          ...(system ? { system } : {}),
          ...effort,
          messages: messagesFor(req.prompt, req.history),
        }
        const resp = await send(params)
        return { text: textOf(resp), model, usage: usageOf(resp), ...endOf(resp) }
      }

      // Bounded read-only tool loop. The same dispatch shape run-turn.ts uses,
      // minus streaming and staging: the model asks for a report, we run it,
      // feed the JSON back, repeat up to maxSteps model turns, then answer.
      const tools: Anthropic.Messages.Tool[] = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.jsonSchema as Anthropic.Messages.Tool['input_schema'],
      }))
      const byName = new Map<string, AiToolDef>(req.tools.map((t) => [t.name, t]))
      const messages: Anthropic.Messages.MessageParam[] = messagesFor(req.prompt, req.history)
      const maxSteps = req.maxSteps ?? DEFAULT_MAX_STEPS
      let usage = EMPTY_USAGE
      let forcedFinal: 'step_limit' | 'no_text' = 'step_limit'

      for (let step = 0; step < maxSteps; step++) {
        const resp = await send({
          model,
          max_tokens: req.maxTokens,
          ...(system ? { system } : {}),
          ...effort,
          tools,
          messages: marked(messages),
        })
        usage = addUsage(usage, usageOf(resp))
        const toolUses = resp.content.filter(
          (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use',
        )
        // Tool calls, complete or cut off: whatever text this turn streamed
        // was a remark before them, never the answer.
        if (toolUses.length > 0) onProgress?.({ type: 'tools', names: toolUses.map((b) => b.name) })

        if (resp.stop_reason !== 'tool_use' || toolUses.length === 0) {
          // A tool call cut off at max_tokens has incomplete input: never run
          // it, and its text is at most a preamble ("Jag hämtar..."), not an
          // answer. Any other turn's text is the answer, cut off or not.
          const text = toolUses.length > 0 ? '' : textOf(resp)
          // A refusal is the model's answer: never re-ask around it.
          if (text || resp.stop_reason === 'refusal') {
            return { text, model, usage, ...endOf(resp) }
          }
          // No visible text: an end_turn with nothing in it, or a turn whose
          // whole max_tokens budget went to (empty-text) thinking blocks or to
          // the cut-off tool call. Returning '' here was the "Assistenten gav
          // inget svar" bug. The turn is dropped (its blocks cannot be replayed:
          // a cut-off tool_use has no result) and the model is asked for the
          // answer below.
          forcedFinal = 'no_text'
          break
        }

        messages.push({ role: 'assistant', content: resp.content })
        const results: Anthropic.Messages.ContentBlockParam[] = []
        for (const block of toolUses) {
          const def = byName.get(block.name)
          let content: string
          let isError = false
          try {
            if (!def) {
              isError = true
              content = JSON.stringify({ error: `Verktyget ${block.name} är inte tillgängligt.` })
            } else {
              const out = await def.execute((block.input ?? {}) as Record<string, unknown>)
              content = JSON.stringify(out ?? null)
            }
          } catch (err) {
            isError = true
            content = JSON.stringify({ error: err instanceof Error ? err.message : 'Tool failed' })
          }
          results.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: boundToolResult(content),
            is_error: isError,
          })
        }
        messages.push({ role: 'user', content: results })
      }

      // No answer yet (step budget spent, or a turn without visible text):
      // force one more turn that cannot call tools and is told to answer. The
      // tools param MUST stay in the request: the transcript above holds
      // tool_use/tool_result blocks, and the Messages API rejects a request
      // that replays those without declaring the tools they refer to.
      // tool_choice none is the sanctioned "answer in text" knob. One turn
      // only: if this one is empty too, the caller fails it honestly.
      const final = await send({
        model,
        max_tokens: req.maxTokens,
        ...(system ? { system } : {}),
        ...effort,
        tools,
        tool_choice: { type: 'none' },
        messages: marked(withFinalAnswerRequest(messages)),
      })
      return {
        text: textOf(final),
        model,
        usage: addUsage(usage, usageOf(final)),
        ...endOf(final),
        forcedFinal,
      }
    },

    async generateStructured(req: GenerateStructuredRequest): Promise<GenerateStructuredResult> {
      const model = modelFor(req.tier)
      const options = req.signal ? { signal: req.signal } : undefined
      if (refusesForcedTool(model)) {
        const resp = await (await getClient()).messages.create(jsonOutputParams(model, req), options)
        const value = jsonOutputOf(resp)
        if (value === undefined) {
          throw new StructuredAnswerError(`Model answered without the JSON "${req.schema.name}"`, model, usageOf(resp), resp.stop_reason)
        }
        return { value, model, usage: usageOf(resp) }
      }
      // Forced tool choice is the reliable way to get schema-shaped output
      // from Claude (mirrors receipt-hunt's adjudicate/mail-intelligence).
      const params: MessageCreateParams = {
        model,
        max_tokens: req.maxTokens,
        ...(req.system ? { system: req.system } : {}),
        tools: [
          {
            name: req.schema.name,
            ...(req.schema.description ? { description: req.schema.description } : {}),
            input_schema: req.schema.jsonSchema as Anthropic.Messages.Tool['input_schema'],
            // Opt-in per caller, so every other request stays byte-identical on the wire.
            ...(req.schema.strict ? { strict: true } : {}),
          },
        ],
        tool_choice: { type: 'tool', name: req.schema.name },
        ...(req.effort ? { output_config: { effort: req.effort } } : {}),
        messages: [{ role: 'user', content: req.prompt }],
      }
      const resp = await (await getClient()).messages.create(params, options)
      const toolUse = resp.content.find(
        (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use' && b.name === req.schema.name
      )
      if (!toolUse) {
        // The stop reason tells a safety refusal (Haiku 5.5 declines some
        // requests and has no server-side fallback) from a cut-off answer.
        throw new StructuredAnswerError(`Model answered without the forced tool "${req.schema.name}"`, model, usageOf(resp), resp.stop_reason)
      }
      return { value: toolUse.input, model, usage: usageOf(resp) }
    },

    async extractFromDocument(req: ExtractFromDocumentRequest): Promise<ExtractFromDocumentResult> {
      if (!cfg.configured) return { ok: false, skipped: 'ai_unconfigured' }
      const model = modelFor(req.tier ?? 'extraction')
      // The system prompt is byte-stable per deploy and a few KB: marking it
      // ephemeral lets the backend reuse the prompt cache on rapid sequential
      // extractions (a user uploading a stack of receipts within minutes).
      // Bedrock honours the short default TTL; the direct API the same.
      const params: MessageCreateParams = {
        model,
        max_tokens: req.maxTokens,
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: buildAnthropicDocumentContent(req.document, req.instruction) }],
      }
      const resp = await (await getClient()).messages.create(params, req.signal ? { signal: req.signal } : undefined)
      return {
        ok: true,
        text: textOf(resp),
        model,
        usage: usageOf(resp),
        ...(resp.stop_reason === 'max_tokens' ? { truncated: true } : {}),
      }
    },
  }
}
