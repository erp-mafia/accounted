/**
 * What the K3 disclosure editor shows and sends, pure so the rules are
 * tested once (the component renders them).
 */
import { parseAmountInput } from '@/lib/money'
import type { EquityMovementKind } from '../equity-kinds'
import type {
  BalanceFileEquityPost,
  EquitySpecificationYear,
  LossCoverTransfer,
  UnclassifiedEquityEntry,
} from '../equity-specification'
import {
  STATED_EQUITY_KINDS,
  mergePreviousYearEquityMovements,
  statedEquityAmountIssue,
  statedEquityRowsSum,
  statedEquityRowsTie,
  type PreviousYearEquityMovements,
  type StatedEquityPost,
  type StatedEquityRows,
  type StatedEquityTarget,
} from '../balance-file-equity'
import type {
  DisclosureAnswer,
  DisclosureAnswers,
  DisclosureEvaluation,
  DisclosurePlacement,
  DisclosureProducer,
} from './types'

/**
 * The step of the nine-step årsredovisning that asks a question of the
 * editor: the one that prints its answer. Förvaltningsberättelse for what
 * the förvaltningsberättelse prints, the equity classifications included;
 * Noter for the principles in note 1 and for the notes. The one-page view
 * asks them all in the editor itself.
 */
export function k3QuestionStep(placement: DisclosurePlacement): 'directors_report' | 'notes' {
  return placement === 'management_report' ? 'directors_report' : 'notes'
}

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
 * (existing), not ruled out by the books, not answered by the books or a
 * register (from_facts), and with something to say (a generated
 * requirement only when its applicability is a question).
 */
export function editableDisclosures(evaluations: readonly DisclosureEvaluation[]): DisclosureEvaluation[] {
  return evaluations.filter(
    (e) =>
      !e.existing
      && !e.from_facts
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

/**
 * An amount field of a requirement (its `amounts`) as the editor shows it:
 * the text being typed while there is one, else the stated amount, '' for
 * none.
 */
export function amountFieldText(answer: DisclosureAnswer | undefined, key: string, typed: string | undefined): string {
  if (typed !== undefined) return typed
  const amount = answer?.amounts?.[key]
  return typeof amount === 'number' ? String(amount) : ''
}

/**
 * The answer with one amount set from what the person typed: a blank field
 * removes it. Null while the text is not one amount of zero or more (the
 * answer keeps what it had).
 */
export function withAmountText(answer: DisclosureAnswer | undefined, key: string, text: string): DisclosureAnswer | null {
  const amounts: Record<string, number> = { ...(answer?.amounts ?? {}) }
  if (text.trim() === '') {
    delete amounts[key]
  } else {
    const amount = parseAmountInput(text)
    if (amount === null || amount < 0) return null
    amounts[key] = amount
  }
  const { amounts: _previous, ...rest } = answer ?? {}
  return Object.keys(amounts).length > 0 ? { ...rest, amounts } : rest
}

/**
 * The amount texts still shown as typed once the answers are read again
 * (keyed `${requirement id}|${amount key}`): a text that does not read as an
 * amount is the person's unfinished edit and stays; one that reads as the
 * amount the answer now holds stays; one the read replaced (an amount stored
 * elsewhere, adopted by answersAfterRead) goes, so the field shows the
 * amount the report uses.
 */
export function typedAmountsAfterRead(
  typed: Readonly<Record<string, string>>,
  draft: Readonly<Record<string, DisclosureAnswer | undefined>>,
): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const [field, text] of Object.entries(typed)) {
    const split = field.lastIndexOf('|')
    const id = field.slice(0, split)
    const key = field.slice(split + 1)
    const read = withAmountText(draft[id], key, text)
    if (read === null || read.amounts?.[key] === draft[id]?.amounts?.[key]) kept[field] = text
  }
  return kept
}

function cleanAnswer(answer: DisclosureAnswer | undefined): DisclosureAnswer | null {
  if (!answer) return null
  const out: DisclosureAnswer = {}
  if (typeof answer.applies === 'boolean') out.applies = answer.applies
  if (answer.text?.trim()) out.text = answer.text
  if (answer.choice) out.choice = answer.choice
  if (answer.confirmed === true) out.confirmed = true
  // In one key order, so an amount cleared and typed again compares as the same answer.
  const amounts = Object.entries(answer.amounts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (amounts.length > 0) out.amounts = Object.fromEntries(amounts)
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

/**
 * A row of the comparison year's movements in equity as the editor holds
 * it (balance-file-equity.ts): the kind chosen and the amount as typed.
 */
export interface StatedEquityDraftRow {
  kind: EquityMovementKind | ''
  amount: string
}

/** The editor's rows per equity post (concept). */
export type StatedEquityDraft = Readonly<Record<string, readonly StatedEquityDraftRow[] | undefined>>

/** The stored rows as the editor's rows. */
export function statedEquityDraft(saved: PreviousYearEquityMovements): Record<string, StatedEquityDraftRow[]> {
  return Object.fromEntries(
    Object.entries(saved).map(([post, rows]) => [
      post,
      Object.entries(rows ?? {}).map(([kind, amount]) => ({ kind: kind as EquityMovementKind, amount: String(amount) })),
    ]),
  )
}

/**
 * A post's editor rows as stated rows, a blank row skipped and a zero
 * amount left out; null while a row cannot be read: a kind without a
 * whole-krona amount, an amount without a kind, or a kind twice.
 */
export function statedEquityRowsOf(rows: readonly StatedEquityDraftRow[] | undefined): StatedEquityRows | null {
  const out: StatedEquityRows = {}
  const seen = new Set<string>()
  for (const row of rows ?? []) {
    if (!row.kind && row.amount.trim() === '') continue
    const amount = parseAmountInput(row.amount)
    if (!row.kind || amount === null || statedEquityAmountIssue(amount) || seen.has(row.kind)) return null
    seen.add(row.kind)
    if (amount !== 0) out[row.kind] = amount
  }
  return out
}

/**
 * The posts the editor offers a dividend on (statedEquityKindsFor). In its
 * row Utdelning, K3's eget kapital matrix
 * (forandring-eget-kapital-k3-k3k-20211031-ab_rev20260831.xlsx, sheet
 * Förändring EK K3 ÅR) has a cell for Fri överkursfond ("Minskning av fri
 * överkursfond vid utdelning"), Balanserat resultat ("Minskning av
 * balanserat resultat vid utdelning") and Årets resultat ("Minskning av
 * periodens resultat vid utdelning"), besides the column that joins the
 * last two and the total. The editor offers the first two.
 */
const DIVIDEND_POSTS: ReadonlySet<string> = new Set(['Overkursfond', 'BalanseratResultat'])

/**
 * The kinds the editor offers for a post's rows. A dividend is not offered
 * on Årets resultat: the K3 example årsredovisningar on taxonomier.se
 * balance last year's result in ny räkning and pay the dividend from
 * Balanserat resultat (Exempel 1 and 1c), and the comparison year's
 * balansering is read from the file (equity-specification.ts). A kind a row
 * already holds stays offered, so a row stated through the API, which takes
 * a dividend on any post, still shows what it is.
 */
export function statedEquityKindsFor(
  post: string,
  rows: readonly StatedEquityDraftRow[] | undefined,
): EquityMovementKind[] {
  return STATED_EQUITY_KINDS.filter(
    (kind) => kind !== 'utdelning' || DIVIDEND_POSTS.has(post) || (rows ?? []).some((row) => row.kind === kind),
  )
}

/**
 * The posts the editor asks about: each that the file leaves a krona or more
 * of its change unshown (no rows tie to it: balance-file-equity.ts
 * statedEquityRowsTie), and each with rows saved, so they can be changed or
 * taken away. Less than a krona is rounding, with nothing to state.
 */
export function statedEquityPostsAsked(
  posts: readonly BalanceFileEquityPost[],
  saved: PreviousYearEquityMovements,
): BalanceFileEquityPost[] {
  return posts.filter((post) => saved[post.concept as StatedEquityPost] !== undefined || !statedEquityRowsTie(post, undefined))
}

/**
 * How a post's rows stand against what the file does not show of its
 * change: they tie (balance-file-equity.ts statedEquityRowsTie), they do not
 * yet (with their sum), or a row cannot be read.
 */
export function statedEquityPostStatus(
  target: StatedEquityTarget,
  rows: readonly StatedEquityDraftRow[] | undefined,
): { status: 'ties' | 'open' | 'unreadable'; sum: number } {
  const stated = statedEquityRowsOf(rows)
  if (!stated) return { status: 'unreadable', sum: 0 }
  return { status: statedEquityRowsTie(target, stated) ? 'ties' : 'open', sum: statedEquityRowsSum(stated) }
}

/** Whether a post's editor rows say something else than `saved` (an unreadable row always does). */
function statedPostChanged(saved: StatedEquityRows | undefined, rows: readonly StatedEquityDraftRow[] | undefined): boolean {
  const stated = statedEquityRowsOf(rows)
  return stated === null || !same(sortedRows(stated), sortedRows(saved ?? {}))
}

function sortedRows(rows: StatedEquityRows): Array<[string, number | undefined]> {
  return Object.entries(rows).sort(([a], [b]) => a.localeCompare(b))
}

/**
 * What a save of the stated rows sends, and what keeps it from being sent.
 * Each post whose rows changed is sent whole: every row it has, null for
 * each saved row it no longer has, or null when none is left, so the server
 * ties the post as the editor shows it (workflow-service.ts). A changed post
 * whose rows cannot be read, or do not sum to what the file does not show
 * of its change, blocks the save.
 */
export function previousYearEquityEdit(
  saved: PreviousYearEquityMovements,
  draft: StatedEquityDraft,
  posts: readonly BalanceFileEquityPost[],
): { patch: Record<string, Record<string, number | null> | null>; blocked: string[] } {
  const patch: Record<string, Record<string, number | null> | null> = {}
  const blocked: string[] = []
  for (const post of new Set([...Object.keys(saved), ...Object.keys(draft)])) {
    const before = saved[post as StatedEquityPost]
    const rows = draft[post]
    if (!statedPostChanged(before, rows)) continue
    const stated = statedEquityRowsOf(rows)
    const target = posts.find((p) => p.concept === post)
    if (!stated || (Object.keys(stated).length > 0 && !statedEquityRowsTie(target, stated))) {
      blocked.push(post)
      continue
    }
    if (Object.keys(stated).length === 0) {
      patch[post] = null
      continue
    }
    const sent: Record<string, number | null> = {}
    for (const kind of Object.keys(before ?? {})) sent[kind] = null
    Object.assign(sent, stated)
    patch[post] = sent
  }
  return { patch, blocked }
}

/**
 * The stated rows on screen once the stored ones are read again, as
 * answersAfterRead: a post changed since `base` (what the last save sent,
 * or the rows last read) stays as the person left it; every other post
 * reads as stored.
 */
export function statedEquityAfterRead(
  stored: PreviousYearEquityMovements,
  draft: StatedEquityDraft,
  base: PreviousYearEquityMovements,
): Record<string, readonly StatedEquityDraftRow[] | undefined> {
  const next: Record<string, readonly StatedEquityDraftRow[] | undefined> = statedEquityDraft(stored)
  for (const post of new Set([...Object.keys(base), ...Object.keys(draft)])) {
    if (statedPostChanged(base[post as StatedEquityPost], draft[post])) next[post] = draft[post]
  }
  return next
}

/** What the stated rows count as read once a save is stored: the posts it sent as sent, the rest as last read. */
export function statedEquityBaseAfterSave(
  base: PreviousYearEquityMovements,
  patch: Readonly<Record<string, Record<string, number | null> | null>>,
): PreviousYearEquityMovements {
  return Object.keys(patch).length > 0 ? mergePreviousYearEquityMovements(base, patch) : base
}
