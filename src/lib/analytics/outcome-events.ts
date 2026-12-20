import type { JournalEntry, JournalEntrySourceType } from '@/types'
import type { PendingOperationResolvedPayload } from '@/lib/events/types'
import { getPostHogServer } from './posthog-server'

/**
 * The outcomes product analytics judges the work pages on: a verifikat
 * posted, and a proposal approved or rejected. Page views and clicks say
 * where people are; these say whether the work got done, the same way for
 * the old pages (Att bokföra, Att godkänna, Inkommande) and the Inkorg, so a
 * rollout can be compared with the companies that keep the old pages.
 *
 * Captured on the server from the event bus (product-outcomes in
 * lib/composition/event-consumers.ts), per company and never per person:
 * the company is the distinct id and the group, the properties are kinds
 * only (source type, who posted it, the proposal's type and risk), never an
 * amount, a name or an id. Without a PostHog token it is a no-op, and a
 * capture failure is swallowed: analytics never gets to break a booking.
 */
export type OutcomeEvent = 'outcome_entry_posted' | 'outcome_proposal_decided'

export interface Outcome {
  event: OutcomeEvent
  properties: Record<string, string | null>
}

/**
 * Verifikat that are not a decision made in the books' daily work: a whole
 * import, the year's opening and closing, a storno's own reversing half
 * (its correction is counted), and what the system books by itself.
 */
const NOT_DAILY_WORK: ReadonlySet<JournalEntrySourceType> = new Set<JournalEntrySourceType>([
  'import',
  'opening_balance',
  'year_end',
  'result_appropriation',
  'storno',
  'system',
  'currency_revaluation',
])

/** Who posted a verifikat, from its committed actor (NULL on older rows and for a person in the app). */
export function postedBy(actorType: string | null): 'person' | 'agent' | 'system' {
  if (actorType === null || actorType === 'user') return 'person'
  if (actorType === 'cron' || actorType === 'system') return 'system'
  return 'agent'
}

/** A posted verifikat as an outcome; null for one that is not daily work. */
export function entryOutcome(entry: Pick<JournalEntry, 'source_type' | 'committed_actor_type'>): Outcome | null {
  if (NOT_DAILY_WORK.has(entry.source_type)) return null
  return {
    event: 'outcome_entry_posted',
    properties: { source_type: entry.source_type, posted_by: postedBy(entry.committed_actor_type ?? null) },
  }
}

/** A proposal approved or rejected, as an outcome. */
export function proposalOutcome(
  decision: 'approved' | 'rejected',
  payload: Pick<PendingOperationResolvedPayload, 'operationType' | 'actorType' | 'riskLevel' | 'rejectionCategory'>,
): Outcome {
  return {
    event: 'outcome_proposal_decided',
    properties: {
      decision,
      operation_type: payload.operationType,
      staged_by: payload.actorType ?? null,
      risk_level: payload.riskLevel ?? null,
      rejection_category: decision === 'rejected' ? (payload.rejectionCategory ?? null) : null,
    },
  }
}

/** Sends an outcome for the company. Never throws and never waits. */
export function captureOutcome(companyId: string, outcome: Outcome | null): void {
  if (!outcome) return
  try {
    const posthog = getPostHogServer()
    if (!posthog) return
    posthog.capture({
      distinctId: `company:${companyId}`,
      event: outcome.event,
      properties: { ...outcome.properties, company_id: companyId },
      groups: { company: companyId },
    })
  } catch {
    // Analytics never gets to break the booking that reported it.
  }
}
