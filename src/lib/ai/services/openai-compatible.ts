import type { OpenAICompatibleProvider } from '@ai-sdk/openai-compatible'
import type { ModelMessage, ToolSet, UserContent } from 'ai'
import { capabilitiesFor, type ResolvedAiConfig } from '../config'
import { extractJsonObject, holdsWholeJsonObject } from '../json'
import { rasterizePdf } from '../rasterize-pdf'
import { StructuredAnswerError } from '../structured-answer-error'
import { addUsage, THINKING_ROOM_TOKENS } from '../tokens'
import type {
  AiChatTurn,
  AiDocumentInput,
  AiService,
  AiTier,
  AiToolDef,
  AiUsage,
  ExtractFromDocumentRequest,
  ExtractFromDocumentResult,
  ExtractionSkipReason,
  GenerateStructuredRequest,
  GenerateStructuredResult,
  GenerateTextRequest,
  GenerateTextResult,
} from '../types'

const DEFAULT_MAX_STEPS = 4

/** Earlier turns as message turns, then the prompt as the final user message. */
function messagesWithHistory(prompt: string, history: AiChatTurn[]): ModelMessage[] {
  const prior: ModelMessage[] = history.map((t) =>
    t.role === 'assistant'
      ? { role: 'assistant', content: t.text }
      : { role: 'user', content: t.text },
  )
  return [...prior, { role: 'user', content: prompt }]
}

/**
 * Map our provider-agnostic tool defs onto the AI SDK's tool() shape. The SDK
 * runs the loop itself (calls execute, feeds the result back) up to the
 * stopWhen bound. Returns undefined when there is nothing to attach.
 */
async function toSdkTools(defs: AiToolDef[] | undefined): Promise<ToolSet | undefined> {
  if (!defs || defs.length === 0) return undefined
  const { jsonSchema, tool } = await import('ai')
  const out: ToolSet = {}
  for (const def of defs) {
    out[def.name] = tool({
      description: def.description,
      inputSchema: jsonSchema<Record<string, unknown>>(def.jsonSchema),
      execute: async (args) => {
        const result = await def.execute((args ?? {}) as Record<string, unknown>)
        // The SDK serialises whatever we return as the tool result; null is a
        // valid "nothing" that a model reads fine, undefined is not.
        return result ?? null
      },
    })
  }
  return out
}

/**
 * Any endpoint speaking the OpenAI chat-completions API, through the Vercel
 * AI SDK's openai-compatible provider. This is the sovereign self-host path:
 * the operator points AI_BASE_URL + AI_API_KEY at a Swedish inference
 * provider (Berget AI, evroc, ...) and names the models per tier.
 *
 * Scope discipline: the AI SDK is used ONLY here. The hosted Bedrock /
 * direct-API path stays on the Anthropic SDK (services/anthropic-family.ts)
 * and no call site imports `ai` directly (antipattern guard direct-ai-client).
 *
 * Provider quirks this has to absorb, by design choice:
 *   - PDFs: most such endpoints have no PDF part; the default is to rasterize
 *     the first pages with poppler (AI_PDF_MODE=rasterize). Operators whose
 *     provider accepts the OpenAI `file` part can set AI_PDF_MODE=native.
 *   - Vision: AI_VISION=false declares a text-only model; images and PDFs are
 *     then skipped honestly (`ai_no_vision`) instead of failing with a 400.
 *     HTML mail invoices arrive as text and extract on every model.
 *   - JSON: the default is JSON-in-prose plus the caller's extraction + Zod,
 *     which works everywhere; AI_STRICT_JSON=true opts into response_format
 *     json_schema for providers that enforce it.
 *   - Thinking: nothing says from the outside whether a model thinks before it
 *     answers, and what it thinks counts toward max_tokens. A structured
 *     answer cut off at the caller's budget is asked for once more with room
 *     for it (THINKING_ROOM_TOKENS). Not sent from the start: an endpoint may
 *     refuse a budget its context window cannot hold.
 */

export function createOpenAICompatibleService(cfg: ResolvedAiConfig): AiService {
  // The AI SDK is imported on first call, not at module load: lib/ai is
  // reached from every route, and only a deployment on this backend calls it.
  let cachedProvider: OpenAICompatibleProvider | null = null
  const getProvider = async (): Promise<OpenAICompatibleProvider> => {
    if (!cachedProvider) {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible')
      cachedProvider = createOpenAICompatible({
        name: 'accounted-byo',
        baseURL: cfg.baseUrl ?? '',
        // Only send a key when one is configured: a keyless local server would
        // reject or ignore an empty Bearer, and omitting it means no auth header.
        ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
        supportsStructuredOutputs: cfg.strictJson,
      })
    }
    return cachedProvider
  }
  const capabilities = capabilitiesFor(cfg)
  // Models seen to spend a whole budget thinking and then answer when given
  // room: asked with the room from then on, so each answer is one call, not two.
  const thinksFirst = new Set<string>()
  const modelFor = (tier: AiTier): string => {
    const id = cfg.models[tier]
    if (!id) throw new Error(`No AI model configured for tier "${tier}" (set AI_MODEL or AI_${tier.toUpperCase()}_MODEL)`)
    return id
  }

  function usageOf(result: { usage: { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number } } }): AiUsage {
    const u = result.usage
    return {
      inputTokens: u.inputTokens ?? null,
      outputTokens: u.outputTokens ?? null,
      cacheCreationInputTokens: u.inputTokenDetails?.cacheWriteTokens ?? null,
      cacheReadInputTokens: u.inputTokenDetails?.cacheReadTokens ?? null,
    }
  }

  async function buildUserContent(
    document: AiDocumentInput,
    instruction: string
  ): Promise<
    | { ok: true; content: UserContent; pagesRasterized?: number }
    | { ok: false; skipped: ExtractionSkipReason }
  > {
    const tail = { type: 'text' as const, text: instruction }
    if (document.kind === 'text') {
      return { ok: true, content: [{ type: 'text', text: document.text }, tail] }
    }
    if (!capabilities.imageInput) return { ok: false, skipped: 'ai_no_vision' }
    if (document.kind === 'image') {
      return {
        ok: true,
        content: [{ type: 'image', image: document.data, mediaType: document.mediaType }, tail],
      }
    }
    // PDF
    if (capabilities.pdfNative) {
      return {
        ok: true,
        content: [
          {
            type: 'file',
            data: document.data,
            mediaType: 'application/pdf',
            ...(document.fileName ? { filename: document.fileName } : {}),
          },
          tail,
        ],
      }
    }
    const raster = await rasterizePdf(document.data, { maxPages: cfg.pdfMaxPages })
    if (!raster.ok) {
      return {
        ok: false,
        skipped: raster.reason === 'rasterizer_missing' ? 'pdf_rasterizer_missing' : 'pdf_rasterize_failed',
      }
    }
    return {
      ok: true,
      pagesRasterized: raster.pageCount,
      content: [
        ...raster.pages.map((page) => ({ type: 'image' as const, image: page, mediaType: raster.mediaType })),
        tail,
      ],
    }
  }

  return {
    provider: cfg.provider,
    capabilities,
    modelFor,

    async generateText(req: GenerateTextRequest): Promise<GenerateTextResult> {
      const model = modelFor(req.tier)
      const provider = await getProvider()
      const { generateText, stepCountIs } = await import('ai')
      // Only attach tools when the configured model advertises tool use; a
      // text-only local model still answers, just from the prompt (+ snapshot).
      const tools = capabilities.toolUse ? await toSdkTools(req.tools) : undefined
      const result = await generateText({
        model: provider(model),
        ...(req.system ? { system: req.system } : {}),
        // The SDK takes either `prompt` or `messages`, never both: a plain
        // single-turn call keeps `prompt`; a conversation sends the earlier
        // turns as real messages with the prompt as the final user turn.
        ...(req.history && req.history.length > 0
          ? { messages: messagesWithHistory(req.prompt, req.history) }
          : { prompt: req.prompt }),
        maxOutputTokens: req.maxTokens,
        ...(tools ? { tools, stopWhen: stepCountIs(req.maxSteps ?? DEFAULT_MAX_STEPS) } : {}),
        ...(req.signal ? { abortSignal: req.signal } : {}),
      })
      return {
        text: result.text.trim(),
        model,
        usage: usageOf(result),
        ...(result.finishReason === 'length' ? { truncated: true as const } : {}),
        ...(result.rawFinishReason ? { stopReason: result.rawFinishReason } : {}),
      }
    },

    async generateStructured(req: GenerateStructuredRequest): Promise<GenerateStructuredResult> {
      const model = modelFor(req.tier)
      const provider = await getProvider()
      const { generateText, jsonSchema, Output } = await import('ai')
      // Prose JSON: ask for the shape in the prompt, then pull the first
      // parseable object out of whatever the model wrapped it in.
      const schemaHint =
        `Answer with ONLY a single JSON object${req.schema.description ? ` (${req.schema.description})` : ''}` +
        ` matching this JSON Schema, no prose, no markdown fences:\n${JSON.stringify(req.schema.jsonSchema)}`
      const system = cfg.strictJson ? req.system : req.system ? `${req.system}\n\n${schemaHint}` : schemaHint
      const ask = (maxOutputTokens: number) =>
        generateText({
          model: provider(model),
          ...(system ? { system } : {}),
          prompt: req.prompt,
          maxOutputTokens,
          ...(cfg.strictJson ? { output: Output.object({ schema: jsonSchema<Record<string, unknown>>(req.schema.jsonSchema) }) } : {}),
          ...(req.signal ? { abortSignal: req.signal } : {}),
        })
      const cutOff = (r: { finishReason: string; text: string }) => r.finishReason === 'length' && !holdsWholeJsonObject(r.text)

      const withRoom = req.maxTokens + THINKING_ROOM_TOKENS
      let result = await ask(thinksFirst.has(model) ? withRoom : req.maxTokens)
      let usage = usageOf(result)
      if (cutOff(result) && !thinksFirst.has(model)) {
        const wroteNothing = result.text.trim() === ''
        result = await ask(withRoom)
        usage = addUsage(usage, usageOf(result))
        if (wroteNothing && !cutOff(result)) thinksFirst.add(model)
      }
      if (cutOff(result)) {
        throw new StructuredAnswerError(
          `Model spent its output budget of ${withRoom} tokens before the JSON "${req.schema.name}" was written`,
          model,
          usage,
          result.finishReason,
        )
      }
      const value: unknown = JSON.parse(extractJsonObject(result.text))
      return { value, model, usage }
    },

    async extractFromDocument(req: ExtractFromDocumentRequest): Promise<ExtractFromDocumentResult> {
      if (!cfg.configured) return { ok: false, skipped: 'ai_unconfigured' }
      const model = modelFor(req.tier ?? 'extraction')
      const built = await buildUserContent(req.document, req.instruction)
      if (!built.ok) return { ok: false, skipped: built.skipped }
      const provider = await getProvider()
      const { generateText, jsonSchema, Output } = await import('ai')
      const messages: ModelMessage[] = [{ role: 'user', content: built.content }]
      if (cfg.strictJson && req.jsonSchema) {
        const result = await generateText({
          model: provider(model),
          system: req.system,
          messages,
          maxOutputTokens: req.maxTokens,
          output: Output.object({ schema: jsonSchema<Record<string, unknown>>(req.jsonSchema) }),
          ...(req.signal ? { abortSignal: req.signal } : {}),
        })
        return {
          ok: true,
          // The SDK has no output for an answer that was cut off: the caller gets its text, marked truncated.
          text: result.finishReason === 'length' ? result.text.trim() : JSON.stringify(result.output),
          model,
          usage: usageOf(result),
          ...(built.pagesRasterized ? { pagesRasterized: built.pagesRasterized } : {}),
          ...(result.finishReason === 'length' ? { truncated: true } : {}),
        }
      }
      const result = await generateText({
        model: provider(model),
        system: req.system,
        messages,
        maxOutputTokens: req.maxTokens,
        ...(req.signal ? { abortSignal: req.signal } : {}),
      })
      return {
        ok: true,
        text: result.text.trim(),
        model,
        usage: usageOf(result),
        ...(built.pagesRasterized ? { pagesRasterized: built.pagesRasterized } : {}),
        ...(result.finishReason === 'length' ? { truncated: true } : {}),
      }
    },
  }
}
