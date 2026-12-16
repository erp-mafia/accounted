import type { AiMeter } from './meter'
// Job-shaped AI service interface.
//
// Call sites describe WHAT they need (a text answer, a schema-shaped object,
// the fields read out of a document) rather than HOW a particular backend is
// spoken to. The Anthropic-family service (Bedrock and the direct API) keeps
// hosted byte-identical by delegating to the existing client factory in
// lib/ai/provider.ts; the OpenAI-compatible service talks to any endpoint
// that implements the chat-completions API (the Swedish inference providers a
// sovereign self-host points at) through the Vercel AI SDK.
//
// Streaming members (the chat loop) are deliberately absent until the chat
// runtime decision is taken: see the Sovereign plan, alignment rule R3.

export type AiProviderKind = 'bedrock' | 'anthropic' | 'openai-compatible'

/**
 * Model tiers. `assistant` is the conversational/default tier, `heavy` the
 * deep-reasoning tier (supplier-invoice review, VAT review, bokslut), and
 * `extraction` the document-reading tier (a vision model on OpenAI-compatible
 * endpoints; Claude reads PDFs natively). `cheap` is the high-volume,
 * low-stakes tier (naming a bank string, yes/no checks): the smallest Claude,
 * read once per distinct string and cached, so cost stays near zero.
 */
export type AiTier = 'assistant' | 'heavy' | 'extraction' | 'cheap'

export interface AiCapabilities {
  /** PDF bytes can be sent as a native document part, no rasterization. */
  pdfNative: boolean
  /** Images (and therefore scanned receipts) can be read at all. */
  imageInput: boolean
  toolUse: boolean
  /** The backend can be forced to answer with one named tool. */
  forcedToolChoice: boolean
  /** The backend enforces a JSON schema on the output (response_format). */
  strictJsonSchema: boolean
}

export type AiImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'

export type AiDocumentInput =
  | { kind: 'pdf'; data: Buffer; fileName?: string }
  | { kind: 'image'; data: Buffer; mediaType: AiImageMediaType }
  /** Plain text already extracted by the caller (HTML mail invoices). Works on every model, vision or not. */
  | { kind: 'text'; text: string }

export interface AiUsage {
  inputTokens: number | null
  outputTokens: number | null
  cacheCreationInputTokens: number | null
  cacheReadInputTokens: number | null
}

/**
 * A tool the model may call during a bounded generateText loop.
 *
 * Provider-agnostic by construction: the OpenAI-compatible service maps it to
 * a Vercel AI SDK `tool()` and lets the SDK drive the loop; the Anthropic-
 * family service maps it to a Messages `tool` block and runs the loop by hand.
 * `execute` runs the tool and returns any JSON-serialisable value, which is
 * fed back to the model as the tool result. Only ever pass READ-only tools:
 * this path has no approval-card surface for staged writes.
 */
export interface AiToolDef {
  name: string
  description: string
  /** JSON Schema (draft-07 subset) for the tool's arguments. */
  jsonSchema: Record<string, unknown>
  execute: (args: Record<string, unknown>) => Promise<unknown>
}

/**
 * One earlier turn of a conversation, text only. Sent to the model as a real
 * message turn (not inlined into the prompt), so the answer can refer back
 * to what was said without the caller re-describing it.
 */
export interface AiChatTurn {
  role: 'user' | 'assistant'
  text: string
}

export interface GenerateTextRequest {
  tier: AiTier
  /** Who is calling, for ai_usage_events. */
  meter?: AiMeter
  system?: string
  prompt: string
  maxTokens: number
  /**
   * Earlier turns of the same conversation, oldest first, placed before
   * `prompt` (which stays the final user message). Callers must hand over a
   * clean alternation that starts with a user turn (see
   * lib/agent/ask/persist.ts loadChatHistory); the services do not repair it.
   * Absent or empty leaves the request exactly as a single-turn call.
   */
  history?: AiChatTurn[]
  /**
   * Read-only tools the model may call to gather data before answering. When
   * present AND the backend supports tool use (capabilities.toolUse), the
   * service runs a bounded tool loop of up to `maxSteps` model turns; a
   * backend without tool support ignores them and answers from the prompt
   * alone (so a snapshot in the prompt is the fallback grounding).
   */
  tools?: AiToolDef[]
  /**
   * Max model turns in the tool loop (default 4). Ignored when `tools` is
   * absent. A loop that ends without a text answer (budget spent, or a turn
   * with no visible text) gets one more turn that may not call tools.
   */
  maxSteps?: number
  /** Ends the call when it fires: every model turn of it is aborted and not retried. */
  signal?: AbortSignal
  /**
   * Reasoning depth, for a backend that takes one (the Anthropic family:
   * output_config.effort). Absent leaves the model's own default, and the
   * request exactly as it was. Ignored by the other backends.
   */
  effort?: AiEffort
  /**
   * Mark the prompt for the backend's prompt cache (the Anthropic family):
   * the tool definitions and the system prompt as one prefix every caller
   * with the same ones shares, and the conversation so far on each turn of a
   * tool loop, so a later turn reads at the cached price what an earlier turn
   * sent. Absent leaves the request exactly as it was. Ignored by the other
   * backends.
   */
  cachePrompt?: boolean
  /**
   * Told what happens while the answer is produced, for a caller that shows
   * it as it comes. A backend that cannot stream never calls it: the result
   * is the answer either way, and the caller must not depend on the events.
   */
  onProgress?: (event: AiProgressEvent) => void
}

export type AiEffort = 'low' | 'medium' | 'high'

export type AiProgressEvent =
  /** Visible answer text, as it is generated. */
  | { type: 'text'; delta: string }
  /**
   * The model turn ended in tool calls. Text received since the last such
   * event was a remark before the calls ("Jag hämtar..."), not the answer:
   * the result never contains it, so a caller showing text drops it here.
   */
  | { type: 'tools'; names: string[] }

export interface GenerateTextResult {
  text: string
  model: string
  usage: AiUsage
  /**
   * The last model turn hit the output ceiling (max_tokens): `text` is cut
   * off, or empty when the whole budget went to reasoning. Absent when the
   * answer ended on its own.
   */
  truncated?: true
  /** The provider's raw stop reason for the last model turn. Diagnostics (logs) only. */
  stopReason?: string
  /**
   * Set when the tool loop had to ask for the answer in a final no-tools turn:
   * 'step_limit' when the step budget ran out, 'no_text' when a turn ended
   * without visible text (an empty end_turn, or max_tokens spent on reasoning
   * or on a tool call that was cut off).
   */
  forcedFinal?: 'step_limit' | 'no_text'
}

export interface GenerateStructuredRequest {
  tier: AiTier
  /** Who is calling, for ai_usage_events. */
  meter?: AiMeter
  system?: string
  prompt: string
  maxTokens: number
  schema: {
    name: string
    description?: string
    /** JSON Schema (draft-07 subset) for the expected object. Hand-maintained by the caller. */
    jsonSchema: Record<string, unknown>
    /**
     * Grammar-constrained tool input on the Anthropic family (strict tool
     * use): the answer follows jsonSchema, a refusal or a cut-off answer
     * aside, though an enum value may still differ in case. The schema must
     * then stay inside the structured-outputs subset (additionalProperties
     * false on every object, no minimum/maximum or length constraints), or
     * the request is refused. The OpenAI-compatible service ignores it and
     * follows AI_STRICT_JSON. A model that refuses a forced tool
     * (Sonnet 5.5, Opus 5.5) is always asked for JSON that follows the schema.
     */
    strict?: boolean
  }
  /**
   * Reasoning depth on the Anthropic family (output_config.effort). Absent
   * leaves the request exactly as it was, except on a model that refuses a
   * forced tool (Sonnet 5.5, Opus 5.5), which then answers at 'low'. Ignored
   * by the other backends.
   */
  effort?: AiEffort
  /**
   * Ends the call when it fires: the request is aborted and not retried. A
   * caller that sets none gets the service's own limit (lib/ai/call-limit.ts).
   */
  signal?: AbortSignal
}

export interface GenerateStructuredResult {
  /** The model's object, NOT validated: callers run their own Zod parse. */
  value: unknown
  model: string
  usage: AiUsage
}

export interface ExtractFromDocumentRequest {
  document: AiDocumentInput
  /** Who is calling, for ai_usage_events. */
  meter?: AiMeter
  /** Byte-stable system prompt. The Anthropic-family service marks it as a prompt-cache breakpoint. */
  system: string
  /** Trailing user instruction placed after the document part(s). */
  instruction: string
  maxTokens: number
  /**
   * Optional JSON schema for the answer. Used only when strict JSON mode is
   * on AND the backend supports it; otherwise the model answers in prose and
   * the caller's JSON extraction + Zod parse do the work (works everywhere).
   */
  jsonSchema?: Record<string, unknown>
  /** Which model reads the document; the extraction tier unless the caller has a cheaper job (Arkiv reads history with the cheap tier). */
  tier?: AiTier
  /**
   * Ends the call when it fires: the request is aborted and not retried. For a
   * caller with a deadline of its own, e.g. work that runs after the response
   * inside a route's 300 s. A caller that sets none gets the service's own
   * limit (lib/ai/call-limit.ts).
   */
  signal?: AbortSignal
}

export type ExtractionSkipReason =
  | 'ai_unconfigured'
  | 'ai_no_vision'
  /** The company switched AI off (lib/ai/meter.ts refuses before the model is called). */
  | 'ai_switched_off'
  | 'pdf_rasterizer_missing'
  | 'pdf_rasterize_failed'

export type ExtractFromDocumentResult =
  | {
      ok: true
      text: string
      model: string
      usage: AiUsage
      pagesRasterized?: number
      /**
       * The model stopped because it hit maxTokens, so `text` is cut mid-answer
       * (Anthropic stop_reason 'max_tokens', OpenAI finish_reason 'length').
       * Callers that parse the text should retry with a higher cap instead of
       * treating the truncated output as a failed parse.
       */
      truncated?: boolean
    }
  | { ok: false; skipped: ExtractionSkipReason }

export interface AiService {
  readonly provider: AiProviderKind
  readonly capabilities: AiCapabilities
  /** Provider-form model id for a tier (Bedrock inference-profile prefix applied, etc.). */
  modelFor(tier: AiTier): string
  generateText(req: GenerateTextRequest): Promise<GenerateTextResult>
  generateStructured(req: GenerateStructuredRequest): Promise<GenerateStructuredResult>
  extractFromDocument(req: ExtractFromDocumentRequest): Promise<ExtractFromDocumentResult>
}

export type AiPdfMode = 'native' | 'rasterize'

export interface AiStatus {
  provider: AiProviderKind
  /** Credentials AND (for OpenAI-compatible) a model id are present. */
  configured: boolean
  reason: 'ok' | 'no_credentials' | 'no_model'
  capabilities: AiCapabilities
  models: Record<AiTier, string | null>
  pdfMode: AiPdfMode
  /**
   * Whether the in-app assistant (chat loop) can run. The loop still speaks
   * the Anthropic messages surface directly, so it needs the Anthropic family
   * until its streaming port lands; extraction and single-call jobs do not.
   */
  assistantAvailable: boolean
}
