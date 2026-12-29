import type { KassaflodesanalysStatement } from '@/lib/reports/kassaflodesanalys-layout'
import type { CashFlowKronor } from '@/lib/bokslut/ixbrl/k3-cash-flow-kronor'
import type { EquitySpecification } from './equity-specification'
import type { EquityMovementKind } from './equity-kinds'
import type { PreviousYearEquityMovements } from './balance-file-equity'
import type { DisclosureAnswers, DisclosureEvaluation, K3FirstYearStatus } from './disclosures/types'
import type { PreviousYearGap } from './eligibility'
import type { FixedAssetNoteTable } from './k2-fixed-asset-note'
import type { NoteFigures } from './note-figures'

/**
 * A förvaltningsberättelse text the K3 disclosure matrix adds, with the K3
 * taxonomy (fdr) concept it is tagged with in iXBRL (the K3 iXBRL adapter,
 * ixbrl/k3-adapters.ts, reads this shape).
 */
export interface K3ForvaltningsberattelseItem {
  concept: string | null
  heading: string
  text: string
}

/** What Accounted holds about the year before a K3 year (k3-first-year.ts, k3PreviousYear). */
export interface K3PreviousYear {
  /** Accounted holds the fiscal year before this one, so this is not the company's first årsredovisning. */
  held: boolean
  /**
   * The framework that year's årsredovisning was prepared under, from the
   * per-year record when it can be relied on; null when the record does not
   * decide and the profile answer does.
   */
  recorded_framework: 'k2' | 'k3' | null
  /**
   * Why that year gives no figures of its own (build-data.ts): no
   * bookkeeping, only its ingående balans from an SIE balance file, or
   * figures that could not be read. Null when it gives them or is not held;
   * absent on reports built before it.
   */
  figures_gap?: PreviousYearGap | null
}

/**
 * Structured data for a K2 årsredovisning. Generated server-side from
 * income statement + balance sheet + asset register + salary data; passed
 * to the @react-pdf/renderer template + the in-app preview.
 */

export interface FlerarsoversiktRow {
  /** Fiscal-year name (e.g. "2025"). */
  year: string
  /** Null, as every figure of the row, when the year's books could not be read: not known is never 0. */
  net_revenue: number | null
  result_after_financial: number | null
  /** Soliditet = eget kapital / totala tillgångar, in percent. */
  soliditet_pct: number | null
  /**
   * K3 only: balansomslutning, the year's Summa tillgångar in whole kronor,
   * as both K3 examples on taxonomier.se show it (K3 element list rev
   * 2026-08-31, sheet Förvaltningsberättelse, row 59: Tillgangar). Absent
   * for K2, whose flerårsöversikt does not have it.
   */
  balance_sheet_total?: number
  /**
   * The person stated this year's figures: they are not in the books
   * (flerarsoversikt-years.ts). Its dates, since no räkenskapsår in Accounted
   * need hold them. Absent for a year read from the books, so the content
   * hash of a report without a stated year is unchanged.
   */
  stated?: { period_start: string; period_end: string }
}

export interface EgenKapitalRow {
  label: string
  /** Single SEK number: positive = credit balance (typical for equity). */
  amount: number
}

export interface NoteEntry {
  /** Note number per K2 convention (1 = redovisningsprinciper). */
  number: number
  /** Short Swedish title. */
  title: string
  /** Note body: supports newlines. Generated from data when possible
   *  (avskrivningstider from asset register, medelantal from salary),
   *  manual otherwise. */
  body: string
  /** Stable key on notes whose text the user may replace (note-overrides.ts). */
  key?: string
  /** The generated text, present only when the user replaced the body. */
  generated_body?: string
  /**
   * The rows of the K2 "Avskrivningar" note per balance sheet post: the
   * iXBRL document tags each as its post's table of avskrivningsprinciper.
   * The body carries the same rows as text. Absent on every other note and
   * on versions locked before it existed.
   */
  depreciationPrinciples?: DepreciationPrinciple[]
  /**
   * The K2 note on anläggningstillgångar as tables per balance sheet post
   * (k2-fixed-asset-note.ts): the body is the same rows as text, and the
   * iXBRL document tags the figures from these.
   */
  fixedAssets?: FixedAssetNoteTable[]
  /**
   * The taxonomy concept the iXBRL document tags the note's text with: the
   * disclosure matrix's (disclosures/k3-mindre.ts), or on K2 that of a note
   * the person writes (disclosures/k2.ts). Absent on every other K2 note and
   * on the notes the document tags by their kind.
   */
  concept?: string
  /**
   * K3 note 1: the body as its parts in order (the framework, then each
   * principle), each with the concept the iXBRL document tags it with. The
   * body is these texts joined by a blank line (note-concept-texts.ts); once
   * it no longer is (the user replaced the text), the parts no longer apply.
   */
  conceptTexts?: NoteConceptText[]
  /**
   * K3: a note of figures (note-figures.ts): the iXBRL document tags each
   * row and the comment with its concept; the body is the same rows and
   * comment as text. Absent on every other note and on versions locked
   * before it existed.
   */
  figures?: NoteFigures
  /**
   * A note read from the ledger (ledger-fixed-asset-notes.ts): the balance
   * sheet posts (concepts) its figures belong to, the lines the statements
   * refer to it from (note-references.ts). Absent on every other note.
   */
  posts?: string[]
}

/** A part of a note's text and the taxonomy concept it is tagged with (null: none, printed untagged). */
export interface NoteConceptText {
  concept: string | null
  text: string
}

/** One row of the "Avskrivningar" note: a kind of asset and the period it is depreciated over. */
export interface DepreciationPrinciple {
  /** What the row is called ("Inventarier"). */
  label: string
  /** The nyttjandeperiod as printed ("5 år", "3-5 år"). */
  period: string
  /**
   * The balance sheet post the assets are booked on (K2 concept), which
   * names the taxonomy's table the row is tagged as. Null when no post
   * covers the assets' account.
   */
  post: string | null
}

/** See cash-flow-omission.ts for the legal rule behind these values. */
export type CashFlowOmissionRule = 'allowed' | 'requires_confirmation' | 'forbidden'

export interface CashFlowOmissionState {
  /** What the product may do for this company and year. */
  rule: CashFlowOmissionRule
  /** The user asked to leave the statement out (persisted choice). */
  requested: boolean
  /** The user confirmed the company is not a större företag. */
  confirmed: boolean
  /** Final outcome: the statement is left out of this document. */
  omitted: boolean
  /** The form always carries the statement whatever its size (a
   *  bostadsrättsförening, ÅRL 2 kap. 1 §): never omitted. */
  required_by_form?: boolean
}

/**
 * One presentation row of the RR/BR in ÅRL uppställningsform. Post-level
 * only - labels must never contain BAS account numbers (Bolagsverket
 * rejects balans-/resultaträkningar med kontonummer). Rows are derived
 * from the K2 risbs mapping in lib/bokslut/arsredovisning/statement-rows.ts.
 */
export interface StatementRow {
  label: string
  /** Stable integrity key for rows whose legal meaning must not depend on the
   * localized presentation label. */
  semantic_key?:
    | 'income_statement_result'
    | 'balance_sheet_current_year_result'
    | 'balance_sheet_forlagsinsatser'
    | 'balance_sheet_share_capital'
    | 'balance_sheet_equity_total'
  /** Whole-SEK amount for the current year; null on heading rows. */
  current: number | null
  /** Previous-year amount (jämförelseår, ÅRL 3:5 §); null on heading rows
   *  and when the company has no previous fiscal year. */
  previous: number | null
  /** Subtotal/total rows render bold with a top border. */
  is_total?: boolean
  /** Section headings carry no amounts. */
  is_heading?: boolean
  /** Indent depth (0 = section, 1 = subsection, 2 = post under subsection). */
  indent?: number
  /**
   * The numbers of the notes on this line, printed in the statement's Not
   * column (note-references.ts). Absent on a line no note is about, and on
   * every line of a version saved before the column existed: such a version
   * prints without it.
   */
  notes?: number[]
}

/**
 * ÅRL 6 kap. 3 §: an ekonomisk förening's förvaltningsberättelse must state
 * (1) material changes in the number of members, (2) the sum of insatser to
 * be repaid during the next fiscal year under EFL 10 kap. 11 and 16 §§,
 * (3) the right to distribution that förlagsinsatser carry, and (4) the sum
 * of förlagsinsatser given notice for redemption in the next two fiscal
 * years. Null means unanswered, never "inga": a missing member text blocks
 * filing (completeness AR-EF-MEMBER-INFO), and so does a missing amount
 * (AR-EF-MEMBER-AMOUNTS); an entered 0 prints "inga".
 */
export interface MemberDisclosures {
  member_count_change: string | null
  insatser_repayable_next_year: number | null
  forlagsinsatser_dividend_right: string | null
  forlagsinsatser_redeemable_two_years: number | null
}

export interface ArsredovisningData {
  company: {
    name: string
    org_number: string
    entity_type: string
    /** Företagets säte: company_settings.registered_office, the municipality
     *  the company is registered in (never the postal town). Null when the
     *  company has none stored; completeness then refuses to finalise the
     *  report. Printed on the cover, in förvaltningsberättelsen and on the
     *  underskrifter and fastställelseintyg place lines. */
    registered_office: string | null
  }
  fiscal_period: {
    id: string
    name: string
    period_start: string
    period_end: string
  }
  /** Previous fiscal period backing the jämförelseår column (ÅRL 3:5 §).
   *  Null for the company's first fiscal year, or when the previous year's
   *  trial balance could not be generated (a warning is emitted then). */
  previous_period: {
    id: string
    name: string
    period_start: string
    period_end: string
  } | null
  /** Which BFNAR framework the document was generated under. Drives PDF
   *  rendering branching (K3 has an additional kassaflöde + equity-changes
   *  page and a richer note set) and lets the UI label the document
   *  correctly. K2 is the default for AB without an explicit election. */
  accounting_framework: 'k2' | 'k3'
  /** The year has no closing entry yet, so its result (exact) still sits on
   *  the result accounts: the balance sheet shows Årets resultat from the
   *  income statement as the books stand (bokslut entries not booked yet and
   *  the close's currency revaluation still change it), and a balance on
   *  2099 carried in from an earlier year (`carried_in`) under Balanserat
   *  resultat. Completeness keeps the report from being locked until the
   *  close is booked. Absent for a closed year. */
  result_pending_close?: { result: number; carried_in: number }
  forvaltningsberattelse: {
    /** Beskrivning av verksamheten (företaget kan editera). */
    description: string
    /** Viktiga händelser (företaget kan editera). */
    important_events: string
    /** Har kontrollbalansräkning upprättats? */
    kontrollbalans_required: boolean
    /** One entry per year, oldest first. Printed with flerarsoversiktTable
     *  (flerarsoversikt-table.ts): a row per key figure, a column per year,
     *  the newest year first. */
    flerarsoversikt: FlerarsoversiktRow[]
    /** The year states the flerårsöversikt's amounts in thousands of kronor
     *  (arsredovisning_narratives.flerarsoversikt_tkr). The rows above stay
     *  whole kronor: the PDF and the iXBRL document round them with
     *  roundThousands. Present only when true, so the content hash of every
     *  other report is unchanged. */
    flerarsoversikt_tkr?: boolean
    /** The equity posts at year end (kept for versions saved before the
     *  specification; a new report prints `equity_specification`). */
    egen_kapital_changes: EgenKapitalRow[]
    /** Styrelsens förslag till resultatdisposition (manual input). */
    resultatdisposition: string
    proposed_dividend: number
    resultatdisposition_amounts: {
      retained_earnings: number
      share_premium_reserve: number
      /** Server-derived from the statutory statement mapping, never narrative input. */
      current_year_result: number
      total: number
      proposed_dividend: number
      carried_forward: number
    }
    /** ISO date of the årsstämma (or föreningsstämma) where the
     *  årsredovisning was adopted. Populates the fastställelseintyg date
     *  blank. Null means "not yet recorded": PDF then leaves the blank. */
    agm_date: string | null
    /** ÅRL 6 kap. 3 §: the four disclosures an ekonomisk förening must make
     *  in förvaltningsberättelsen. Null for every other legal form. */
    member_disclosures?: MemberDisclosures | null
    /** What the AGM actually decided, distinct from the board's proposal. */
    agm_disposition_outcome: 'proposal_approved' | 'alternative_decision' | null
    agm_disposition_decision: string | null
  }
  resultatrakning: StatementRow[]
  balansrakning: {
    assets: StatementRow[]
    total_assets: number
    /** Jämförelseår total; null when previous_period is null. */
    total_assets_previous: number | null
    equity_liabilities: StatementRow[]
    total_equity_liabilities: number
    total_equity_liabilities_previous: number | null
  }
  noter: NoteEntry[]
  /** K3-only: the kassaflödesanalys (K3 kapitel 7, indirect method), a
   *  statement of its own in the PDF and the iXBRL file. K2 omits this
   *  entirely (per BFNAR 2016:10 kassaflöde is not required for K2 mindre
   *  företag). */
  kassaflodesanalys?: ArsredovisningKassaflodesanalys
  /** K3-only: the user's choice to leave the kassaflödesanalys out and
   *  whether the law lets this company do so. Set by
   *  buildCanonicalAnnualReport once the size classification is known;
   *  when `omitted` is true, `kassaflodesanalys` is absent. */
  kassaflodesanalys_omission?: CashFlowOmissionState
  /** The specification of changes in equity (ÅRL 6 kap. 2 § andra stycket,
   *  K3 6.3), from the year's equity movements in the ledger: both
   *  frameworks, printed in förvaltningsberättelsen or, when chosen, as a
   *  statement of its own (equity-specification.ts). Absent only on
   *  versions saved before it existed. */
  equity_specification?: EquitySpecification
  /** Versions saved before the specification: the K3 statement derived from
   *  closing balances. No longer produced; the PDF still renders a stored one. */
  equity_changes_statement?: {
    rows: EgenKapitalRow[]
    closing_total: number
  }
  /** K3 only: the förvaltningsberättelse texts the disclosure matrix adds
   *  (K3 3.7 c-g, 3.11, ÅRL 6 kap. 1 §), in document order, printed after
   *  the väsentliga händelser. */
  k3_forvaltningsberattelse?: K3ForvaltningsberattelseItem[]
  /** K3 only: the disclosure matrix evaluated for this report (what each
   *  requirement asks, its status and what the document prints). Set by
   *  buildCanonicalAnnualReport once the size class is known. */
  k3_disclosures?: DisclosureEvaluation[]
  /** K2 only: the notes the year's books ask for and only the person can
   *  write (disclosures/k2.ts), evaluated as the K3 matrix is. Absent when
   *  there is none, so the content hash of every other report is unchanged. */
  k2_disclosures?: DisclosureEvaluation[]
  /** K3 only: whether the K3 document is a granskningsutkast or released
   *  (k3-release.ts). Absent on versions saved before the release flag: a
   *  granskningsutkast. */
  k3_release?: 'review_draft' | 'final'
  /** K3 only: whether this is the company's first K3 year (K3 35.3). */
  k3_first_year?: K3FirstYearStatus
  /** K3 only: what decides the first-year status besides the profile
   *  answer (k3-first-year.ts, k3PreviousYear). Absent on reports built before it. */
  k3_previous_year?: K3PreviousYear
  /** Underskrifter: names of board members + VD, and the revisor's slots
   *  (revisor roles, the revisorspåteckning). Filled by signature flow. */
  signatures: {
    role: string
    name: string
    signed_at: string | null
  }[]
  /** The profile's revisorspåteckning facts, read live when a file is
   *  rendered (the revisor gives them after the board signed). Absent on
   *  versions and drafts made before the revisor package. */
  auditor_pateckning?: {
    required: boolean
    firm_name: string | null
    opinion: import('./workflow-schemas').AuditorOpinion | null
  } | null
  /** Pre-download blockers / warnings the UI surfaces so the user knows the
   *  PDF is not yet Bolagsverket-fileable as-is. Examples: aktiekapital
   *  uppgifter saknas, AGM-datum saknas, K3 entity. Never an error: the
   *  user can still download to iterate. */
  warnings: string[]
  /** Faults the build found that make the document wrong as filed (the
   *  anläggningar note not tying to the balansräkning while the register
   *  holds write-downs). Completeness reports each as an error, so the
   *  version cannot be locked. Absent when there is none. */
  errors?: string[]
  /** Manual disclosure overrides persisted on arsredovisning_narratives.
   *  Drive the long-term debt, säkerheter, eventualförpliktelser, and
   *  koncernförhållanden notes. Null means "use the boilerplate". */
  disclosures: {
    long_term_debt_over_five_years: number | null
    securities_pledged: string | null
    contingent_liabilities: string | null
    parent_company_name: string | null
    parent_company_org_number: string | null
    parent_company_city: string | null
    /** What the registers in Avtal och åtaganden say on the balance date
     *  (lib/commitments): the säkerheter and eventualförpliktelser texts and
     *  the parent company. The fields above override them when filled in
     *  (register-disclosures.ts). Absent when no register has anything, so
     *  the content hash of every other report is unchanged. */
    from_registers?: {
      securities_pledged: string | null
      contingent_liabilities: string | null
      parent_company: { name: string; org_number: string | null; city: string | null } | null
    }
    /** ÅRL 5:20 §: manual medelantal anställda. Null means "computed from
     *  the employees table"; the note and the iXBRL fact already reflect
     *  whichever won. */
    medelantal_anstallda_override: number | null
    /** ÅRL 6 kap. 3 § inputs (ekonomisk förening only; absent for other forms
     *  so their content hash is untouched). */
    member_count_change?: string | null
    insatser_repayable_next_year?: number | null
    forlagsinsatser_dividend_right?: string | null
    forlagsinsatser_redeemable_two_years?: number | null
    /** Persisted choice to leave the K3 kassaflödesanalys out, and the
     *  user's confirmation that the company is not a större företag. Only
     *  honoured when the law permits (cash-flow-omission.ts). */
    omit_kassaflodesanalys: boolean
    kassaflodesanalys_omission_confirmed: boolean
    /** The answers to the disclosure matrix, keyed by requirement id. A K2
     *  report has them only beside its `k2_disclosures`, and only theirs. */
    disclosure_answers?: DisclosureAnswers
    /** K3 only: the user's classification of equity verifikat the ledger
     *  cannot classify (journal entry id to kind, K3 6.3). */
    equity_movement_overrides?: Record<string, EquityMovementKind>
    /** K3 only: print the specification of changes in equity as a statement
     *  of its own instead of in förvaltningsberättelsen. */
    equity_statement_separate?: boolean
    /** K3 only: the comparison year's movements in equity the user stated,
     *  for a year read from an SIE balance file (balance-file-equity.ts).
     *  Absent when none are stated. */
    previous_year_equity_movements?: PreviousYearEquityMovements
    /** K2 only: the comparison figures the person stated in place of the
     *  books', by K2 concept, whole kronor as printed, a cost negative
     *  (comparison-figures.ts). The statements' comparison column prints
     *  them. Absent when none are stated, so the content hash of every other
     *  report is unchanged. */
    comparison_figures?: Record<string, number>
    confirmations: {
      long_term_debt_over_five_years: boolean
      securities_pledged: boolean
      contingent_liabilities: boolean
      parent_company: boolean
    }
  }
}

/**
 * The K3 kassaflödesanalys carried in ArsredovisningData: the chapter 7
 * statement with its comparative year (lib/reports/kassaflodesanalys-
 * statement.ts), and the same statement in whole kronor as the PDF, the iXBRL
 * file and the flow print it (lib/bokslut/ixbrl/k3-cash-flow-kronor.ts). A
 * version stored before the statement reached the årsredovisning carries the
 * older summary report instead: read it through k3CashFlowInput
 * (lib/bokslut/ixbrl/k3-adapters.ts), which takes both.
 */
export interface ArsredovisningKassaflodesanalys {
  period_start: string
  period_end: string
  statement: KassaflodesanalysStatement
  kronor: CashFlowKronor
}
