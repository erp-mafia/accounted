/**
 * What the K3 disclosure editor shows and sends, pure so the rules are
 * tested once (the component renders them).
 */
import type { EquityMovementKind } from '../equity-kinds'
import type { EquitySpecificationYear, LossCoverTransfer, UnclassifiedEquityEntry } from '../equity-specification'
import type { DisclosureAnswer, DisclosureAnswers, DisclosureEvaluation, DisclosureProducer } from './types'

/**
 * The requirement whose verifikat the editor's equity section classifies:
 * the specification of changes in equity shows each kind of change apart
 * (K3 punkt 6.3 a-e), so a verifikat the ledger cannot classify waits for
 * the person's choice there.
 */
export const EQUITY_CLASSIFICATION_REQUIREMENT_ID = 'fb.eget_kapital'

/**
 * Whether the person answers the requirement in the editor: one of its
 * questions or texts (not met by a field of its own, and typed, confirmed
 * or a generated one with a question whether it applies, as
 * editableDisclosures lists them), or the equity verifikat its equity
 * section classifies. Any other requirement is met from the books or a
 * register, or is not supported.
 */
export function answeredInK3Editor(requirement: {
  id: string
  existing?: string | null
  producer: DisclosureProducer
  question?: string | null
}): boolean {
  if (requirement.id === EQUITY_CLASSIFICATION_REQUIREMENT_ID) return true
  return !requirement.existing && (requirement.producer !== 'generated' || Boolean(requirement.question))
}

/**
 * The requirements the user answers: not met by a field of its own
 * (existing), not ruled out by the books, and with something to say (a
 * generated requirement only when its applicability is a question).
 */
export function editableDisclosures(evaluations: readonly DisclosureEvaluation[]): DisclosureEvaluation[] {
  return evaluations.filter(
    (e) =>
      !e.existing
      && e.applicability !== 'not_applicable'
      && (e.producer !== 'generated' || e.applicability === 'ask'),
  )
}

/** Whether the requirement's content inputs show: it applies, or the user said it does. */
export function contentApplies(evaluation: DisclosureEvaluation, answer: DisclosureAnswer | undefined): boolean {
  return evaluation.applicability === 'applies' || answer?.applies === true
}

/** Whether the requirement takes typed text for the given answer. */
export function takesText(evaluation: DisclosureEvaluation, answer: DisclosureAnswer | undefined): boolean {
  if (evaluation.producer !== 'typed') return false
  if (evaluation.choices.length === 0) return true
  const choice = evaluation.choices.find((c) => c.value === answer?.choice)
  return choice !== undefined && choice.text === null
}

function cleanAnswer(answer: DisclosureAnswer | undefined): DisclosureAnswer | null {
  if (!answer) return null
  const out: DisclosureAnswer = {}
  if (typeof answer.applies === 'boolean') out.applies = answer.applies
  if (answer.text?.trim()) out.text = answer.text
  if (answer.choice) out.choice = answer.choice
  if (answer.confirmed === true) out.confirmed = true
  return Object.keys(out).length > 0 ? out : null
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * The narrative patch for the answers: only the ids that changed, null for
 * an answer cleared (the server merges, workflow-service.ts).
 */
export function disclosureAnswersPatch(
  saved: Readonly<Record<string, DisclosureAnswer | undefined>>,
  draft: Readonly<Record<string, DisclosureAnswer | undefined>>,
): Record<string, DisclosureAnswer | null> {
  const patch: Record<string, DisclosureAnswer | null> = {}
  for (const id of new Set([...Object.keys(saved), ...Object.keys(draft)])) {
    const before = cleanAnswer(saved[id])
    const after = cleanAnswer(draft[id])
    if (!same(before, after)) patch[id] = after
  }
  return patch
}

/** The narrative patch for the equity classifications, the same way. */
export function equityOverridesPatch(
  saved: Readonly<Record<string, EquityMovementKind | undefined>>,
  draft: Readonly<Record<string, EquityMovementKind | undefined>>,
): Record<string, EquityMovementKind | null> {
  const patch: Record<string, EquityMovementKind | null> = {}
  for (const id of new Set([...Object.keys(saved), ...Object.keys(draft)])) {
    const after = draft[id] ?? null
    if ((saved[id] ?? null) !== after) patch[id] = after
  }
  return patch
}

/** The stored values, with the ids the person changed taken from the draft instead. */
function withChanged<V>(
  stored: Readonly<Record<string, V>>,
  draft: Readonly<Record<string, V | undefined>>,
  changed: readonly string[],
): Record<string, V | undefined> {
  if (changed.length === 0) return stored
  const next: Record<string, V | undefined> = { ...stored }
  for (const id of changed) next[id] = draft[id]
  return next
}

/**
 * The answers on screen once the stored ones are read again: the refresh
 * after a save, or any later read of the page. An answer changed since
 * `base` (what the last save sent, or the answers last read) stays as the
 * person left it; every other answer reads as stored. So a refresh that
 * lands while they type takes nothing typed after Spara, and what the save
 * sent shows as the server stored it.
 */
export function answersAfterRead(
  stored: DisclosureAnswers,
  draft: Readonly<Record<string, DisclosureAnswer | undefined>>,
  base: Readonly<Record<string, DisclosureAnswer | undefined>>,
): Record<string, DisclosureAnswer | undefined> {
  return withChanged(stored, draft, Object.keys(disclosureAnswersPatch(base, draft)))
}

/**
 * What the answers count as read once a save is stored: the ids it sent as
 * the draft held them when sent, every other id as last read. A read that
 * landed while the save was out stays the base of what the save did not
 * carry, so an answer stored elsewhere is not taken for the person's own.
 */
export function baseAfterSave<V>(
  base: Readonly<Record<string, V | undefined>>,
  sentDraft: Readonly<Record<string, V | undefined>>,
  patch: Readonly<Record<string, unknown>>,
): Record<string, V | undefined> {
  return withChanged(base, sentDraft, Object.keys(patch))
}

/** The equity classifications on screen once the stored ones are read again, the same way. */
export function overridesAfterRead(
  stored: Readonly<Record<string, EquityMovementKind>>,
  draft: Readonly<Record<string, EquityMovementKind | undefined>>,
  base: Readonly<Record<string, EquityMovementKind | undefined>>,
): Record<string, EquityMovementKind | undefined> {
  return withChanged(stored, draft, Object.keys(equityOverridesPatch(base, draft)))
}

/**
 * The equity verifikat the editor lists. A transfer the user may state as
 * täckning av förlust (loss_cover_transfers) gets that choice against the
 * kind the ledger reads, unless a classification of another kind is saved
 * for it (through the API): it is then listed with the rest, the verifikat
 * the ledger could not classify and those the user classified.
 */
export function equityEditorEntries(
  year: Pick<EquitySpecificationYear, 'unclassified' | 'user_classified' | 'loss_cover_transfers'> | null,
  saved: Readonly<Record<string, EquityMovementKind | undefined>>,
): { classify: UnclassifiedEquityEntry[]; lossCover: LossCoverTransfer[] } {
  const lossCover = (year?.loss_cover_transfers ?? []).filter((entry) => {
    const kind = saved[entry.journal_entry_id]
    return kind === undefined || kind === 'tackning_forlust'
  })
  const listed = new Set(lossCover.map((entry) => entry.journal_entry_id))
  const classify = [...(year?.unclassified ?? []), ...(year?.user_classified ?? [])].filter(
    (entry) => !listed.has(entry.journal_entry_id),
  )
  return { classify, lossCover }
}

/** A loss-cover transfer's choice: täckning av förlust, or the kind the ledger reads it as. */
export type LossCoverChoice = 'tackning_forlust' | 'as_booked'

export function lossCoverChoice(
  draft: Readonly<Record<string, EquityMovementKind | undefined>>,
  id: string,
): LossCoverChoice {
  return draft[id] === 'tackning_forlust' ? 'tackning_forlust' : 'as_booked'
}

/** The draft with a loss-cover transfer's choice: täckning av förlust is a classification, as booked is none. */
export function withLossCoverChoice(
  draft: Readonly<Record<string, EquityMovementKind | undefined>>,
  id: string,
  choice: LossCoverChoice,
): Record<string, EquityMovementKind | undefined> {
  return { ...draft, [id]: choice === 'tackning_forlust' ? 'tackning_forlust' : undefined }
}
