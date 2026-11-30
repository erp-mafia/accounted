'use client'

import { appendWalkDecision, type WalkDecision } from '@/lib/pending-operations/walk-streak'

/**
 * What the person approved and rejected in the review walk, newest last, per
 * company, kept in memory for as long as the app is open in the tab: the
 * walk's streak reads it (lib/pending-operations/walk-streak.ts). In memory
 * only, never in the browser's storage: a reload starts the streak over,
 * which is all a streak needs. Every mount of the queue reads the same list
 * through useSyncExternalStore, whichever mount recorded the decision.
 */

const NO_DECISIONS: readonly WalkDecision[] = Object.freeze([])
const decisionsByCompany = new Map<string, readonly WalkDecision[]>()
const listeners = new Set<() => void>()

export function readWalkDecisions(companyId: string | null): readonly WalkDecision[] {
  return (companyId && decisionsByCompany.get(companyId)) || NO_DECISIONS
}

export function storeWalkDecision(companyId: string, decision: WalkDecision): void {
  decisionsByCompany.set(companyId, appendWalkDecision(readWalkDecisions(companyId), decision))
  for (const listener of listeners) listener()
}

export function subscribeWalkDecisions(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The server render and hydration read none. */
export function serverWalkDecisions(): readonly WalkDecision[] {
  return NO_DECISIONS
}
