import type { AiClient } from '@/lib/onboarding/ai-clients'

/**
 * Hem's next step: where the company stands in the one way work runs here
 * (it comes in, the person's AI prepares it, the person approves), and the
 * one thing that moves it on. Hem says it in a line under the headline and
 * makes it the page's one button.
 *
 * Pure: it orders counts Hem already has and judges no bookkeeping. Null
 * means Hem as it is, with its own button.
 */

/** Below this many rows, connecting an AI is more work than booking them. */
export const CONNECT_AI_MIN_ROWS = 5

/** An AI that prepared something this recently is not asked again: what it left is the person's. */
export const JUST_PREPARED_HOURS = 24

/** The days an AI's work is looked back over, and how many days with work in it count as a rhythm. */
export const RHYTHM_WINDOW_DAYS = 28
export const RHYTHM_MIN_DAYS = 3

/** How long an answer to the weekly offer, yes or no, keeps Hem from asking again. */
export const WEEKLY_ANSWER_DAYS = 60

/**
 * What the next step is picked from besides the counts, read on the server
 * where the next step is switched on (lib/worklist/next-step-facts.ts): Hem
 * and the Inkorg read the same, so they name the same step.
 */
export interface HemNextStepFacts {
  /** The client a chat can be opened in for this company. */
  client: AiClient | null
  preparation: AgentPreparation
  /** Where this company approves proposals: Inkorg's Godkänn, or Att godkänna. */
  approveHref: string
  /** When this person last answered the offer of a weekly run (ISO). */
  weeklyAnsweredAt: string | null
  /** When the page was read (ISO). */
  now: string
}

/** When the company's agents last prepared proposals (lib/worklist/agent-preparation.ts). */
export interface AgentPreparation {
  /** The newest proposal an agent prepared inside the window; null when there is none. */
  lastPreparedAt: string | null
  /** An agent prepared something on RHYTHM_MIN_DAYS days or more of the window. */
  regular: boolean
}

export interface HemStepInput {
  /** Things on Hem that cannot wait: they keep Hem's own button (urgent first). */
  urgent: number
  /** Proposals waiting in Att godkänna. */
  proposals: number
  /** Open bank rows, and how many of them a waiting proposal would already book. */
  bankRows: number
  preparedRows: number
  /** The client a chat can be opened in for this company; null when there is none. */
  client: AiClient | null
  /** Any agent is connected, also one no chat can be opened in. */
  agentConnected: boolean
  preparation: AgentPreparation
  /** When this person last answered the weekly offer for the company (ISO); null when never. */
  weeklyAnsweredAt: string | null
  now: Date
  /** A read-only member approves, prepares and connects nothing. */
  canWrite: boolean
  /** A count could not be read and answered zero: nothing is picked from counts that may be wrong. */
  incomplete: boolean
  /** Kom igång is open: it has its own step for connecting an AI. */
  setupOpen: boolean
  /** Nothing is booked yet, or no bank row can arrive. */
  notStarted: boolean
}

export type HemStep =
  /** Prepared work waits for a yes. */
  | { kind: 'approve'; proposals: number }
  /** Rows nobody has prepared, and an AI that can. `weekly`: also offer to do it every week. */
  | { kind: 'prepare'; client: AiClient; rows: number; weekly: boolean }
  /** Rows nobody has prepared, and no AI connected. */
  | { kind: 'connect_ai'; rows: number }
  /** Nothing to prepare or approve, and the AI only runs when somebody remembers to ask it. */
  | { kind: 'weekly'; client: AiClient }

/**
 * Whether to offer the weekly run: only where it can be scheduled (Claude,
 * lib/agent-skills/routine.ts), for an AI that does not work regularly
 * already, and not again for a while once the person has answered. A run
 * just scheduled takes weeks to show as a rhythm.
 */
function offersWeekly({ client, preparation, weeklyAnsweredAt, now }: HemStepInput): boolean {
  if (client !== 'claude' || preparation.regular) return false
  return !weeklyAnsweredAt || now.getTime() - Date.parse(weeklyAnsweredAt) > WEEKLY_ANSWER_DAYS * 86_400_000
}

export function pickHemStep(input: HemStepInput): HemStep | null {
  if (input.incomplete || !input.canWrite || input.urgent > 0) return null
  if (input.proposals > 0) return { kind: 'approve', proposals: input.proposals }

  const rows = Math.max(0, input.bankRows - input.preparedRows)
  const { lastPreparedAt } = input.preparation
  if (rows > 0) {
    if (input.client) {
      const hoursSince = lastPreparedAt ? (input.now.getTime() - Date.parse(lastPreparedAt)) / 3_600_000 : Infinity
      if (hoursSince < JUST_PREPARED_HOURS) return null
      return { kind: 'prepare', client: input.client, rows, weekly: offersWeekly(input) }
    }
    if (!input.setupOpen && !input.agentConnected && rows >= CONNECT_AI_MIN_ROWS) return { kind: 'connect_ai', rows }
    return null
  }

  // Everything is handled, and an AI did it lately: the moment to make it a habit.
  if (!input.notStarted && lastPreparedAt && input.client && offersWeekly(input)) return { kind: 'weekly', client: input.client }
  return null
}
