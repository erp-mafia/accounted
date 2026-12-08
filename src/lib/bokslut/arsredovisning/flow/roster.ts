/**
 * The signer roster the Underskrifter step shows and locks (steg 8), read
 * from what GET .../arsredovisning/signatures answers (listSignatureRequests)
 * and from what a lock does with it (prepare_annual_report_signature_slots).
 */
import type { SignatureRequest } from '../signature-service'

type Person = Pick<SignatureRequest, 'id' | 'role' | 'signer_name'>
type Slot = Person & Pick<SignatureRequest, 'annual_report_version_id' | 'status' | 'created_at'>

/** One person on the roster, as a lock tells them apart: role and name, trimmed, in any case. */
function personKey(slot: Person): string {
  return JSON.stringify([slot.role.trim().toLowerCase(), slot.signer_name.trim().toLowerCase()])
}

/**
 * The roster a lock binds. The unbound pending slots, when there are any: a
 * lock binds those. With none (a year reopened after a lock), the GET
 * answers with the slots of the version locked last, and a lock copies that
 * roster to the new version, one slot per role and name, so those are the
 * roster.
 */
export function rosterToLock<S extends Slot>(slots: readonly S[]): S[] {
  const unbound = slots.filter((slot) => slot.annual_report_version_id === null && slot.status === 'pending')
  if (unbound.length > 0) return unbound
  const bound = slots.filter((slot) => slot.annual_report_version_id !== null)
  // The lock keeps the newest slot of each person. A copied roster's slots
  // share one created_at; the first of them then stands for the person.
  const newest = new Map<string, S>()
  for (const slot of bound) {
    const key = personKey(slot)
    const kept = newest.get(key)
    if (!kept || slot.created_at > kept.created_at) newest.set(key, slot)
  }
  const kept = new Set(newest.values())
  // In the order the GET answers with.
  return bound.filter((slot) => kept.has(slot))
}

/**
 * The choices made on screen for each slot (who signs as whom, by mail or
 * here), carried to the slots `to`: a lock that copied the roster gave every
 * slot a new id, and each person keeps the choice made for them. A slot that
 * already has a choice keeps it.
 */
export function carryAssignments<A>(
  from: readonly Person[],
  to: readonly Person[],
  assignments: Readonly<Record<string, A>>,
): Record<string, A> {
  const byPerson = new Map<string, A>()
  for (const slot of from) {
    const assignment = assignments[slot.id]
    const key = personKey(slot)
    if (assignment !== undefined && !byPerson.has(key)) byPerson.set(key, assignment)
  }
  const carried: Record<string, A> = { ...assignments }
  for (const slot of to) {
    if (carried[slot.id] !== undefined) continue
    const assignment = byPerson.get(personKey(slot))
    if (assignment !== undefined) carried[slot.id] = assignment
  }
  return carried
}
