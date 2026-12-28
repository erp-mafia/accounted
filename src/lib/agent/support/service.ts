import type { SupabaseClient } from '@supabase/supabase-js'
import { getAiService, type AiChatTurn, type AiProgressEvent, type AiToolDef } from '@/lib/ai'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { companyProfileLine } from '@/lib/agent/ask/ask-service'
import { EmptyModelAnswerError, truncatedAnswerNote } from '@/lib/agent/ask/errors'
import { buildLedgerTools, LEDGER_READ_TOOLS } from '@/lib/agent/ask/ledger-tools'
import { buildAssistantSnapshot } from '@/lib/agent/ask/snapshot'
import { loadNavGateContext, loadUiLabels, renderUiGrounding, type UiMapInput } from '@/lib/agent/ask/ui-map'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import type { Locale } from '@/i18n/config'
import { buildAppTools, handoffTool, HANDOFF_TOOL_NAME, type HandoffOffer } from './app-tools'
import { loadBankSwitchLines } from './bank-switch'
import { digitalFilingLines } from './digital-filing'
import { loadMessageTree, loadPageTextIndex, stripRoleMarks } from './page-texts'
import { SEND_TO_SUPPORT_LABEL, supportSystemPrompt } from './prompt'
import { supportAssistantEffort } from './rollout'
import { loadSpendNotOfferedLines } from './spend-offer'
import { loadSubscriptionLines } from './subscription'

const log = createLogger('agent.support')

/**
 * The support assistant's answer to one question.
 *
 * The same engine as the old question box (lib/agent/ask): one metered call
 * through the provider-agnostic AI layer, a bounded read-only tool loop, the
 * company's gated menu in the prompt. What it adds is what a support answer
 * needs: the texts on the pages (read_page, find_in_app), a way to say "a
 * person should take this" (offer_human_support), the answer streamed while
 * it is written, and a prompt the prompt cache can share between companies.
 *
 * It never books: no write or staging tool is attached, here or in
 * buildLedgerTools.
 */

export interface SupportAskRequest {
  supabase: SupabaseClient
  companyId: string
  userId: string
  question: string
  /** The app path the user asked from. */
  route?: string
  locale?: Locale
  /** The conversation the turn belongs to: the tool actor id, for the audit trail. */
  conversationId?: string
  /** Earlier turns of the conversation, oldest first (lib/agent/ask/persist.ts loadChatHistory). */
  history?: AiChatTurn[]
  /** The answer as it is written, and which tools the assistant reaches for. */
  onProgress?: (event: AiProgressEvent) => void
}

export interface SupportAskResult {
  answer: string
  model: string
  /** Set when the assistant itself said a person should take over. */
  handoff: HandoffOffer | null
}

// A ceiling for thinking and the answer together (lib/agent/ask/ask-service.ts
// has the history of why it is this high), and for the tool loop: a page read,
// a search and a couple of ledger reads fit in six turns.
const MAX_TOKENS = 16_000
const MAX_STEPS = 6
const MAX_QUESTION_CHARS = 4000
// How much of an answer written before an offer is looked for in the turn
// after it, to tell a closing sentence from the same answer written twice.
const KEPT_TEXT_PROBE = 80

const BUTTON_SENTENCE = /[^.!?\n]*\b(?:knappen|button)\b[^.!?\n]*/gi

/** Whether a text points the user to the button that sends the conversation to a person, by its label or in other words. */
export function pointsToSupportButton(text: string, locale: Locale): boolean {
  if (text.includes(SEND_TO_SUPPORT_LABEL[locale])) return true
  return (text.match(BUTTON_SENTENCE) ?? []).some((sentence) => /support/i.test(sentence))
}

/**
 * The readers of the skill library (the same Swedish accounting texts a
 * connected agent works from). A question about a rule is answered from the
 * skill that covers it, not from what the model happens to remember: the old
 * tool-loop chat had the same two for the same reason.
 */
export const SUPPORT_SKILL_TOOLS: readonly string[] = ['gnubok_list_skills', 'gnubok_load_skill']

/** The company's gated menu, loaded once for the prompt and for the page tools. Null when it cannot be resolved. */
async function loadUi(supabase: SupabaseClient, companyId: string, locale: Locale | undefined): Promise<UiMapInput | null> {
  try {
    const [ctx, labels] = await Promise.all([loadNavGateContext(supabase, companyId), loadUiLabels(locale)])
    if (!ctx) return null
    return { ctx, labels, hasMcpExtension: ENABLED_EXTENSION_IDS.has('mcp-server') }
  } catch (err) {
    log.warn('menu unavailable', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

export async function answerSupportQuestion(req: SupportAskRequest): Promise<SupportAskResult> {
  const question = req.question.slice(0, MAX_QUESTION_CHARS).trim()
  const locale = req.locale ?? 'sv'
  const index = loadPageTextIndex()

  const [readTools, profile, snapshot, bankSwitch, spendNotOffered, subscription, ui, messages] = await Promise.all([
    buildLedgerTools(req.supabase, req.companyId, req.userId, req.conversationId, [
      ...LEDGER_READ_TOOLS,
      ...SUPPORT_SKILL_TOOLS,
    ]),
    companyProfileLine(req.supabase, req.companyId),
    buildAssistantSnapshot(req.supabase, req.companyId),
    loadBankSwitchLines(req.supabase, req.companyId),
    loadSpendNotOfferedLines(req.supabase, req.companyId, req.userId),
    loadSubscriptionLines(req.supabase, req.companyId),
    loadUi(req.supabase, req.companyId, locale),
    index ? loadMessageTree(locale) : Promise.resolve(null),
  ])

  let handoff: HandoffOffer | null = null
  const onHandoff = (offer: HandoffOffer) => {
    handoff = offer
  }
  // The page tools need the gated menu: without it they could not tell a page
  // this company has from one it does not.
  const hasPageTexts = Boolean(index && messages && ui)
  const appTools: AiToolDef[] =
    index && messages && ui
      ? buildAppTools({ index, messages, locale, ui, onHandoff })
      : [handoffTool(onHandoff)]
  // The assistant's own tools first, then the ledger's and the skill
  // readers: one order for every company, so the cached prefix (tools and
  // system prompt) is shared.
  const tools = [...appTools, ...readTools]
  const hasSkillTools = readTools.some((tool) => tool.name === 'gnubok_load_skill')
  const hasLedgerTools = readTools.some((tool) => !SUPPORT_SKILL_TOOLS.includes(tool.name))

  const promptParts: string[] = []
  if (profile) promptParts.push(profile)
  // "I år", "senaste perioden" and every date a tool answers with are read
  // against this; without it the model reasons from a date of its own.
  promptParts.push(`Dagens datum: ${todayIsoStockholm()}.`)
  if (snapshot) {
    promptParts.push('Företagets nuläge (grunddata, inte hela bokföringen):')
    promptParts.push(snapshot)
    promptParts.push('')
  }
  // The banks still on the old connection: "why has my bank stopped" is
  // answered from the company's own connections, not from a page text.
  if (bankSwitch) {
    promptParts.push(bankSwitch)
    promptParts.push('')
  }
  // A company with a connection keeps its row on Kopplingar whatever Connect offers.
  if (spendNotOffered && ui && !ui.ctx.hasSpend) {
    promptParts.push(spendNotOffered)
    promptParts.push('')
  }
  // Abonnemang's texts hold the buttons of every state: which one this company sees.
  if (subscription) {
    promptParts.push(subscription)
    promptParts.push('')
  }
  // The filing page's texts hold "not turned on" beside the button that files: which one holds today.
  const digitalFiling = ui ? digitalFilingLines(ui.ctx.entityType) : null
  if (digitalFiling) {
    promptParts.push(digitalFiling)
    promptParts.push('')
  }
  if (ui) {
    promptParts.push(renderUiGrounding({ ...ui, route: req.route }))
    promptParts.push('')
  }
  promptParts.push(`Fråga: ${question}`)

  // The AI layer takes what a turn wrote before a tool call for a remark
  // ("Jag hämtar..."): it is not part of the result, and the panel clears it
  // when the call is announced. That is wrong for one call. The assistant
  // often writes its whole answer and offers a person last, and the turn
  // after the offer holds only a closing sentence. What was written before
  // an offer is therefore kept, in the answer and on screen (the call is not
  // announced, the stream goes on in a new paragraph).
  let turnText = ''
  let keptText = ''
  // The kept answer already pointed to the button: the sentence the turn
  // after the offer adds would say it a second time, and is left out.
  let closed = false
  const onProgress = (event: AiProgressEvent) => {
    if (event.type === 'text') {
      turnText += event.delta
      if (!closed) req.onProgress?.(event)
      return
    }
    const written = turnText.trim()
    turnText = ''
    const onlyOffer = event.names.every((name) => name === HANDOFF_TOOL_NAME)
    if (onlyOffer && written) {
      keptText = keptText ? `${keptText}\n\n${written}` : written
      closed = pointsToSupportButton(keptText, locale)
      if (!closed) req.onProgress?.({ type: 'text', delta: '\n\n' })
      return
    }
    // A lookup after the offer: whatever follows is written anew.
    if (!onlyOffer) {
      keptText = ''
      closed = false
    }
    req.onProgress?.(event)
  }

  const effort = supportAssistantEffort()
  const result = await getAiService().generateText({
    tier: 'assistant',
    meter: { feature: 'support_ask', companyId: req.companyId },
    system: supportSystemPrompt({ locale, hasLedgerTools, hasPageTexts, hasSkillTools }),
    prompt: promptParts.join('\n'),
    ...(req.history && req.history.length > 0 ? { history: req.history } : {}),
    maxTokens: MAX_TOKENS,
    tools,
    maxSteps: MAX_STEPS,
    cachePrompt: true,
    ...(effort ? { effort } : {}),
    onProgress,
  })

  const diagnostics = {
    companyId: req.companyId,
    model: result.model,
    usage: result.usage,
    toolCount: tools.length,
    hasPageTexts,
    stopReason: result.stopReason ?? null,
    truncated: result.truncated === true,
    forcedFinal: result.forcedFinal ?? null,
  }

  // No visible answer is a failure, never a result (ask-service.ts has the history).
  if (result.text.trim().length === 0) {
    log.error('model returned an empty answer', diagnostics)
    throw new EmptyModelAnswerError(result.model, { truncated: result.truncated === true })
  }
  if (result.forcedFinal) log.warn('answer needed the final answer turn', diagnostics)

  // The kept part first, unless the last turn wrote the answer again after
  // all; the kept part alone when it had already pointed to the button.
  const repeated = keptText.length > 0 && result.text.includes(keptText.slice(0, KEPT_TEXT_PROBE))
  const written = !keptText || repeated ? result.text : closed ? keptText : `${keptText}\n\n${result.text}`
  const answer = stripRoleMarks(result.truncated ? `${written}\n\n${truncatedAnswerNote(locale)}` : written)
  // An answer that points to the button without the offer behind it (a turn
  // that ran out of steps cannot call the tool any more) would point at
  // nothing: the button is shown then, with the question as its summary.
  const offered: HandoffOffer | null =
    handoff ?? (pointsToSupportButton(answer, locale) ? { reason: 'cannot_answer', summary: question.slice(0, 600) } : null)
  return { answer, model: result.model, handoff: offered }
}
