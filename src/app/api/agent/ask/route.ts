import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { checkAgentRateLimit, agentRateLimitResponseBody } from '@/lib/rate-limits/agent'
import { guardSandbox } from '@/lib/sandbox/guard'
import { requireCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { getAiStatus } from '@/lib/ai'
import { createLogger } from '@/lib/logger'
import { answerAssistantQuestion } from '@/lib/agent/ask/ask-service'
import {
  EmptyModelAnswerError,
  emptyAnswerMessage,
  isAiProviderUnavailable,
  providerUnavailableMessage,
} from '@/lib/agent/ask/errors'
import {
  resolveChatConversation,
  loadChatHistory,
  persistUserTurn,
  persistAssistantTurn,
} from '@/lib/agent/ask/persist'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { assistantChatEnabledFor, assistantChatOffForEveryone } from '@/lib/env/assistant-chat-switch'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { SUPPORTED_LOCALES, type Locale } from '@/i18n/config'

const log = createLogger('api.agent.ask')

// A tool-loop answer can take minutes (several model turns, each preceded by
// real report reads). The plan default cap would kill the function mid-answer
// and the client would see a silent empty stop; 300 s matches the other
// long-running model surfaces (app/api/receipt-hunt/run).
export const maxDuration = 300

/**
 * The response for a failed answer. AskConsole's !res.ok branch renders
 * `error` verbatim, so each case says what happened and what to do.
 */
function failedAnswer(
  err: unknown,
  ctx: { companyId: string; persist: boolean; locale: Locale | undefined },
): Response {
  if (err instanceof EmptyModelAnswerError) {
    // Already logged with model, usage and stop reason by ask-service.
    return NextResponse.json(
      { error: emptyAnswerMessage(err, ctx.locale), code: 'empty_model_answer' },
      { status: 502 },
    )
  }
  if (isAiProviderUnavailable(err)) {
    // The provider's outage, not our bug (Bedrock "503 unable to process your
    // request" bursts, throttling), and the SDK already retried: warn, not
    // error, and tell the user to wait. 502, never 503: AskConsole reads a
    // 503 as "no AI backend configured on this installation".
    const { status, statusCode } = err as { status?: unknown; statusCode?: unknown }
    log.warn('assistant provider unavailable', {
      companyId: ctx.companyId,
      persist: ctx.persist,
      status: status ?? statusCode ?? null,
    })
    return NextResponse.json(
      { error: providerUnavailableMessage(ctx.locale), code: 'ai_provider_unavailable' },
      { status: 502 },
    )
  }
  log.error('assistant ask failed', err, { companyId: ctx.companyId, persist: ctx.persist })
  return NextResponse.json({ error: getUserErrorMessage(err) }, { status: 500 })
}

/**
 * POST /api/agent/ask: a single-call, provider-agnostic assistant answer over a
 * bounded read-only tool loop.
 *
 * Unlike POST /api/agent/invoke (the streaming Anthropic chat runtime, which
 * is gated on `assistantAvailable` and only runs on the Anthropic family),
 * this endpoint answers through getAiService().generateText, so it runs on ANY
 * configured backend, including an OpenAI-compatible local model. It is
 * therefore gated on `configured`, not `assistantAvailable`. The service
 * attaches the read-only MCP tools so it can fetch real figures (audit Option
 * A / rip): a page posts its context and a question, gets one answer back.
 */

const Schema = z.object({
  question: z.string().min(1).max(4000),
  context: z.string().max(24_000).optional(),
  tier: z.enum(['assistant', 'heavy']).optional(),
  company_id: z.string().uuid().optional(),
  // Chat-console persistence (opt-in). When `persist` is true, the turn is
  // written to agent_conversations/agent_messages so the /chat sidebar keeps
  // working. Page-scoped one-off actions (a report page asking a question)
  // omit it and stay stateless. `conversation_id` resumes an existing
  // general.help thread; omitted means "create one". `context_ref` binds a
  // fresh thread to a page ("report:vat:2026-07") for the context chip.
  persist: z.boolean().optional(),
  conversation_id: z.string().uuid().nullable().optional(),
  context_ref: z.string().max(200).nullable().optional(),
  // The page the question was asked from (AskConsole sends usePathname()),
  // named in the prompt and resolved against the real menu. A path, never a
  // URL: it starts with a slash and carries no whitespace.
  route: z.string().max(300).regex(/^\/\S*$/).optional(),
  // The UI locale, so the menu the model is given uses the labels on screen.
  locale: z.enum(SUPPORTED_LOCALES).optional(),
})

export async function POST(request: Request): Promise<Response> {
  const { user, supabase, error } = await requireAuth()
  if (error) return error

  // The built-in assistant switched off (ASSISTANT_CHAT_ENABLED) with no
  // company keeping it: every question this route answers is the chat's
  // question box, so none runs, and nothing is read or counted first.
  if (assistantChatOffForEveryone(todayIsoStockholm())) return errorResponseFromCode('ASSISTANT_CHAT_OFF', log)

  const rate = await checkAgentRateLimit(supabase, user.id)
  if (!rate.ok) return NextResponse.json(agentRateLimitResponseBody(rate), { status: 429 })

  let body: unknown
  try {
    body = await request.json()
  } catch {
    // A body that cannot be read as JSON is the caller's error: answered as a 400.
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const parsed = Schema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Ogiltig fråga.', type: 'validation_error' }, { status: 400 })
  }

  const companyId = parsed.data.company_id ?? (await getActiveCompanyId(supabase, user.id))
  if (!companyId) return NextResponse.json({ error: 'No active company' }, { status: 400 })

  const { data: membership } = await supabase
    .from('company_members')
    .select('user_id, role')
    .eq('company_id', companyId)
    .eq('user_id', user.id)
    .maybeSingle()
  if (!membership) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  // The invoicing-only role (lib/auth/invoicer-role.ts) never reaches the
  // assistant: it runs as the service role and reads the whole company.
  if (isInvoicerRole(membership.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  // Switched off with some companies keeping it: this company's own answer,
  // asked once the company is known and the caller is a member of it.
  if (!assistantChatEnabledFor(companyId, todayIsoStockholm())) {
    return errorResponseFromCode('ASSISTANT_CHAT_OFF', log)
  }

  const blocked = await guardSandbox(supabase, companyId)
  if (blocked) return blocked

  const capBlocked = await requireCapability(supabase, companyId, CAPABILITY.ai)
  if (capBlocked) return capBlocked

  // Distinct from the paywall: no AI backend configured at all. Unlike the
  // chat loop, ANY provider works here, so we gate on `configured`.
  if (!getAiStatus().configured) {
    return NextResponse.json(
      { error: 'Assistenten är inte konfigurerad på den här installationen.', code: 'ai_unconfigured' },
      { status: 503 },
    )
  }

  // Stateless page-scoped ask: one answer, nothing written.
  if (parsed.data.persist !== true) {
    try {
      const result = await answerAssistantQuestion({
        supabase,
        companyId,
        userId: user.id,
        question: parsed.data.question,
        pageContext: parsed.data.context,
        route: parsed.data.route,
        locale: parsed.data.locale,
        tier: parsed.data.tier,
      })
      return NextResponse.json({ data: result })
    } catch (err) {
      return failedAnswer(err, { companyId, persist: false, locale: parsed.data.locale })
    }
  }

  // Persisted chat-console turn: resolve/create the thread, write the question,
  // answer once, write the answer. Resolve BEFORE the model call so a bad
  // conversation id 404s without spending a request; the user turn is written
  // before the answer so a mid-call failure still leaves the question in the
  // thread (the user can retry), matching the streaming runtime's semantics.
  try {
    const resolved = await resolveChatConversation(
      supabase,
      user.id,
      companyId,
      parsed.data.conversation_id,
      parsed.data.question,
      parsed.data.context_ref,
    )
    if (!resolved.ok) {
      return NextResponse.json({ error: 'Konversationen hittades inte.' }, { status: 404 })
    }
    const { conversationId } = resolved

    // A resumed thread carries its earlier turns into the model call; read
    // them BEFORE the new question is written so it is not sent twice. A
    // thread created just now has nothing to load.
    const history = resolved.created ? [] : await loadChatHistory(supabase, conversationId)

    await persistUserTurn(supabase, conversationId, parsed.data.question)

    const result = await answerAssistantQuestion({
      supabase,
      companyId,
      userId: user.id,
      conversationId,
      question: parsed.data.question,
      pageContext: parsed.data.context,
      route: parsed.data.route,
      locale: parsed.data.locale,
      tier: parsed.data.tier,
      history,
    })

    // answerAssistantQuestion throws EmptyModelAnswerError on an empty answer,
    // so an empty assistant turn is never persisted: the thread keeps the
    // question (retryable) but records no blank reply.
    await persistAssistantTurn(supabase, conversationId, result.answer)

    return NextResponse.json({ data: { ...result, conversation_id: conversationId } })
  } catch (err) {
    return failedAnswer(err, { companyId, persist: true, locale: parsed.data.locale })
  }
}
