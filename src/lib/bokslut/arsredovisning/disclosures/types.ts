/**
 * The disclosure matrix: every requirement the årsredovisning must meet, as
 * data. A requirement names its source (ÅRL paragraph, K3 point), when it
 * applies (framework, size class, a fact in the books, or the user's answer)
 * and how it is met:
 *   - generated: from the books, nothing to answer;
 *   - typed: the user writes the text (or picks one of the given choices);
 *   - confirmed: the user confirms a statement the product prints or relies on.
 *
 * Extension points (other phases add to the matrix without rewriting it):
 *   - a requirement list per scope, concatenated in index.ts
 *     (DISCLOSURE_REQUIREMENTS): P4 adds the större företag entries with
 *     `sizes: ['larger']`;
 *   - K2's own short list (k2.ts): the notes its books ask for and only the
 *     person can write;
 *   - DisclosureFacts (facts.ts): one optional field per fact a phase can feed
 *     (P2: deferred tax movements, component and impairment figures, the
 *     development model, transition data); a requirement reads the field and
 *     a missing field means "not known from the books".
 */
import type { AccountingFramework } from '@/types'
import type { NoteFigures } from '../note-figures'
import type { DisclosureFacts } from './facts'

export type DisclosureSize = 'smaller' | 'larger'

/** Where the requirement is met in the document. */
export type DisclosurePlacement = 'management_report' | 'principles' | 'note'

export type DisclosureProducer = 'generated' | 'typed' | 'confirmed'

/**
 * - applies: the requirement applies (from the books, the form or the profile);
 * - ask: the user must say whether it applies (answer.applies);
 * - not_applicable: nothing to disclose.
 */
export type DisclosureApplicability = 'applies' | 'ask' | 'not_applicable'

/** The user's answer for one requirement (arsredovisning_narratives.disclosure_answers). */
export interface DisclosureAnswer {
  /** The answer to the requirement's question, for 'ask' requirements. */
  applies?: boolean | null
  /** Typed text. */
  text?: string | null
  /** One of the requirement's choices. */
  choice?: string | null
  /** The user confirmed the statement. */
  confirmed?: boolean
  /** Amounts in kronor, by the key of the requirement's amount field. */
  amounts?: Readonly<Record<string, number>> | null
}

export type DisclosureAnswers = Readonly<Record<string, DisclosureAnswer>>

/** An amount the user states for a requirement (its `amounts`), printed and tagged in its note. */
export interface DisclosureAmountField {
  /** Stable key of the amount in the answer, never renamed once shipped. */
  key: string
  /** The row label, as printed. */
  label: string
  /** The K3 taxonomy concept the amount is tagged with. */
  concept: string
  /** The note cannot be given without it. */
  required: boolean
}

export interface DisclosureChoice {
  value: string
  label: string
  /**
   * What the document prints for this choice. Null asks for typed text as
   * well; an empty string prints nothing (an answer, not a disclosure).
   */
  text: string | null
}

/**
 * Whether this is the first year the company applies K3 (K3 35.3), from the
 * per-year framework record and the profile (model.ts):
 *   - not_first: the previous year was prepared under K3;
 *   - new_company: the company's first financial report (no earlier year
 *     under any framework);
 *   - after_k2: the previous year was prepared under K2: the year needs the
 *     transition to K3 committed on it (eligibility.ts,
 *     AR-K3-TRANSITION-MISSING), whose facts its note states;
 *   - unknown: neither the records nor the profile say.
 */
export type K3FirstYearStatus = 'not_first' | 'new_company' | 'after_k2' | 'unknown'

export interface DisclosureContext<Facts = DisclosureFacts> {
  framework: AccountingFramework
  size: DisclosureSize
  facts: Facts
  answers: DisclosureAnswers
  /** K3 only; absent means not known (a requirement reading it treats it as unknown). */
  firstYear?: K3FirstYearStatus
}

/** `Facts` is what the requirement reads of the books: the K3 matrix's facts, or a K2 year's own (k2.ts). */
export interface DisclosureRequirement<Facts = DisclosureFacts> {
  /** Stable id: the key of the answer, never renamed once shipped. */
  id: string
  /** Completeness code when the requirement is not met (stable). */
  code: string
  /** The heading (förvaltningsberättelse), note title or principle label, as printed. */
  title: string
  /**
   * The K3 taxonomy concept the printed text is tagged with in iXBRL, where
   * one exists: the förvaltningsberättelse's (fdr), or the principles' and
   * notes' (fdisc).
   */
  concept?: string
  /** The law and the K3 points behind it. */
  sources: readonly string[]
  frameworks: readonly AccountingFramework[]
  sizes: readonly DisclosureSize[]
  placement: DisclosurePlacement
  producer: DisclosureProducer
  /** Met by a field or a check that already exists (named here); the matrix lists it for completeness. */
  existing?: string
  /** The question the user answers when applicability is 'ask'. */
  question?: string
  /** What the user types (typed requirements). */
  textLabel?: string
  /** The statement the user confirms (confirmed requirements). */
  confirmation?: string
  choices?: readonly DisclosureChoice[]
  /** The amounts the user states (typed requirements): the required ones make its content. */
  amounts?: readonly DisclosureAmountField[]
  /**
   * The law does not ask it of the company: a choice. Unanswered it is met
   * and prints nothing; once the user says it applies, it is met only with
   * its content.
   */
  voluntary?: boolean
  applicability: (ctx: DisclosureContext<Facts>) => DisclosureApplicability
  /** A fact-based hint shown with the question. */
  hint?: (ctx: DisclosureContext<Facts>) => string | null
  /**
   * Typed or confirmed: the books already answer it (a fact another phase
   * feeds), nothing to ask. Generated: whether the generator could produce
   * it from the books; false leaves the requirement missing.
   */
  satisfiedByFacts?: (ctx: DisclosureContext<Facts>) => boolean
  /** The document text when met; null prints nothing. */
  render?: (ctx: DisclosureContext<Facts>, answer: DisclosureAnswer) => string | null
  /** The note's figures when met (note-figures.ts): its table and comment, each tagged in iXBRL. */
  figures?: (ctx: DisclosureContext<Facts>, answer: DisclosureAnswer) => NoteFigures | null
  /** The text printed when the user answered that it does not apply (null: nothing). */
  renderNone?: string | null
  /**
   * Not supported yet: when this holds the requirement blocks the version
   * with this code, whatever the answer (fail closed). The code ends in
   * -UNSUPPORTED, which is how the nine steps know no answer settles it
   * (flow/issues.ts, isOutsideSupportCode).
   */
  unsupported?: {
    code: string
    message: string
    when: (ctx: DisclosureContext<Facts>, answer: DisclosureAnswer) => boolean
  }
  /**
   * What the company recorded disagrees with itself (a register against a
   * setting, or the books or a setting against the answer here): the message
   * that asks the person to settle it, or null. While there is one the
   * requirement is missing with it and prints nothing, whatever the answer:
   * neither record is picked. An answer that the requirement does not apply
   * comes first.
   */
  conflict?: (ctx: DisclosureContext<Facts>, answer: DisclosureAnswer) => string | null
  /** Why the requirement cannot be met yet, in the user's words (unmet). */
  missingMessage: string
}

export type DisclosureStatus = 'met' | 'missing' | 'not_applicable' | 'unsupported'

export interface DisclosureEvaluation {
  id: string
  code: string
  title: string
  /** The K3 taxonomy concept of the printed text (null: none). */
  concept: string | null
  sources: readonly string[]
  placement: DisclosurePlacement
  producer: DisclosureProducer
  applicability: DisclosureApplicability
  status: DisclosureStatus
  /** What the document prints for this requirement (null: nothing of its own). */
  content: string | null
  /** The message when missing or unsupported. */
  message: string | null
  /** For the editor: what the user is asked. */
  question: string | null
  text_label: string | null
  confirmation: string | null
  choices: readonly DisclosureChoice[]
  hint: string | null
  /** Met by an existing field or check (the matrix lists it, the editor does not ask). */
  existing: string | null
  /** A choice of the company's, not asked of it by law (the requirement's `voluntary`); absent otherwise. */
  voluntary?: true
  /** The amounts the user states (the requirement's `amounts`); absent when it has none. */
  amounts?: readonly DisclosureAmountField[]
  /** The note's figures when met and the requirement has them; absent otherwise. */
  figures?: NoteFigures
  /**
   * A question or text met from the books, a register or a setting instead
   * (satisfiedByFacts) on a requirement that applies without asking: the
   * editor does not ask what the document already says. Absent otherwise,
   * also for a requirement that asks whether it applies, so its answer
   * stays where it can be changed.
   */
  from_facts?: true
}
