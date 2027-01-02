/**
 * SIE Import Types
 *
 * Types for parsing and importing SIE files (Swedish standard for
 * accounting data exchange between systems).
 */

import type { ChartPlan } from './chart-plan'
import type { ImportNotice } from './notices'
import type { Class9Year } from './sie-class9'
import type { OpeningDifferenceBooking } from './sie-opening-difference'

// SIE file types
export type SIEType = 1 | 2 | 3 | 4

// Encoding types supported by SIE files
export type SIEEncoding = 'cp437' | 'utf8' | 'windows1252'

// Import status
export type SIEImportStatus = 'pending' | 'mapped' | 'completed' | 'failed' | 'replaced'

// Match type for account mapping
export type AccountMatchType = 'exact' | 'name' | 'class' | 'manual' | 'bas_range'

// Parse issue severity
export type ParseIssueSeverity = 'error' | 'warning' | 'info'

/**
 * SIE file header information
 */
export interface SIEHeader {
  // File metadata
  sieType: SIEType
  flagga: number | null            // #FLAGGA (0 = not imported, 1 = already imported)
  program: string | null           // #PROGRAM
  programVersion: string | null
  generatedDate: string | null     // #GEN: "YYYY-MM-DD"
  format: string | null            // #FORMAT (PC8 = CP437)

  // Company info
  companyName: string | null       // #FNAMN
  orgNumber: string | null         // #ORGNR
  address: string | null           // #ADRESS

  // Fiscal year info
  fiscalYears: FiscalYearInfo[]    // #RAR
  currency: string                 // #VALUTA (default SEK)
  kontoPlanType: string | null     // #KPTYP (e.g. 'BAS95', 'BAS96', 'EUBAS')
}

/**
 * Fiscal year info from #RAR tag
 */
export interface FiscalYearInfo {
  yearIndex: number                // 0 = current, -1 = previous, etc.
  start: string                    // "YYYY-MM-DD"
  end: string                      // "YYYY-MM-DD"
}

/**
 * Account from #KONTO tag
 */
export interface SIEAccount {
  number: string
  name: string
  sruCode?: string                 // #SRU mapping (the last one in the file)
  /** Every #SRU code the file gives the account, in file order: the format allows more than one. */
  sruCodes?: string[]
  accountType?: string             // #KTYP
  /** The file names the account twice and the names do not give the same momskod: neither settles it. */
  momskodInDoubt?: true
}

/**
 * Balance entry from #IB, #UB, or #RES tag
 */
export interface SIEBalance {
  yearIndex: number
  account: string
  amount: number
  quantity?: number
}

/**
 * Balance per object from #OIB (opening) or #OUB (closing), SIE type 3+:
 * `#OIB yearIndex account {dimNo "code"} amount [quantity]`. One object per
 * row per spec, so the object list is kept as its single pair.
 */
export interface SIEObjectBalance {
  yearIndex: number
  account: string
  /** Canonical SIE dimension number as a string ('06' parses to '6'). */
  dimNo: string
  code: string
  amount: number
  quantity?: number
}

/**
 * Budget per period from #PBUDGET (SIE types 2 and 3, optional in 4E):
 * `#PBUDGET yearIndex period account {objects} amount [quantity]`. The
 * period is a month (YYYYMM), the amount that month's budgeted change in the
 * SIE sign (debit positive), the year the #RAR with the same index. Not part
 * of the bookkeeping: the ledger import leaves these rows alone and the
 * budget import reads them (lib/import/budget/read-file.ts).
 */
export interface SIEPeriodBudget {
  yearIndex: number
  /** 'YYYY-MM' */
  month: string
  account: string
  /** SIE dimension number to object code; absent for an empty list ({}). */
  dimensions?: Record<string, string>
  amount: number
  quantity?: number
  /** The file line, for the import preview's messages. */
  line: number
}

/**
 * Transaction line from #TRANS tag inside #VER block
 */
export interface SIETransactionLine {
  account: string
  amount: number
  date?: Date
  description?: string
  quantity?: number
  signature?: string
  objectId?: string
  /** Object list ({dimNo "code" …}) as SIE dim number → object code. */
  dimensions?: Record<string, string>
}

/**
 * Dimension declaration from #DIM or #UNDERDIM
 */
export interface SIEDimension {
  sieDimNo: number
  name: string
  /** Set when declared via #UNDERDIM: the parent dimension number. */
  parentSieDimNo?: number
}

/**
 * Dimension value from #OBJEKT
 */
export interface SIEDimensionValue {
  sieDimNo: number
  code: string
  name: string
}

/**
 * Correction history carried by a #VER (SIE 4B #BTRANS / #RTRANS).
 *
 * `struck` = #BTRANS rows: lines removed in the source system after
 * posting (how the voucher looked before the correction).
 * `added` = #RTRANS rows: lines added by a correction. Per spec each #RTRANS
 * is immediately followed by an identical #TRANS, so these lines are ALSO
 * present in `lines`; they are listed here only to mark them as corrections.
 *
 * Never part of the final voucher state: `lines` (#TRANS only) is what gets
 * booked, this is audit trail for the rättelselogg.
 */
export interface SIEVoucherCorrections {
  struck: SIETransactionLine[]
  added: SIETransactionLine[]
}

/**
 * Voucher/Journal entry from #VER tag
 */
export interface SIEVoucher {
  series: string                   // Voucher series (A, B, etc.). Empty in SIE4I files.
  number: number                   // Voucher number; placeholder 0 when numberOmitted
  numberOmitted?: boolean          // SIE4I: receiver assigns; never a source key
  /**
   * The file's number when it is no whole number the books can hold: 31A,
   * 2026-001, or more than an integer column takes. SIE sets no format for it.
   * Never a source key. `number` is then what its first digits say.
   */
  numberText?: string
  /** Another #VER of the file has its series and number, or its numberText gives none: booked last, never a source key. */
  numberRepeated?: boolean
  date: Date
  description: string
  registrationDate?: Date
  signature?: string
  lines: SIETransactionLine[]
  /** Set only when the #VER carried #BTRANS or #RTRANS rows. */
  corrections?: SIEVoucherCorrections
  /** Set where the import books rows in the month the file dates them (sie-voucher-months.ts). */
  byMonth?: SIEVoucherByMonth
}

/**
 * What the file says of a voucher that is booked by its rows' months. Dates as
 * text: a job's checkpoint revives only the voucher's.
 */
export interface SIEVoucherByMonth {
  /** The date of the #VER. */
  fileDate: string
  /** Which part of the file's voucher this is, and of how many. */
  part: number
  parts: number
  /** An earlier voucher of the file has the number (numberRepeated of the voucher itself: every further part has that, for want of a number of its own). */
  repeated?: true
  /** The first and last date of rows dated in another month that stay on this voucher's date. */
  keptRows?: { from: string; to: string }
  /** On the first of several parts, when the file numbers the voucher: a hash of what the others hold (SIEPreparedEntry.otherParts). */
  otherParts?: string
}

/** The vouchers of a file whose rows are dated in another month than the voucher (sie-voucher-months.ts). */
export interface SIEVoucherMonths {
  vouchers: number
  /** Of them, the ones with rows that can be booked in the month they are dated. */
  movable: number
  /** Of the movable, the ones that become several verifikat by it. */
  split: number
  /** How many verifikat that makes beyond the file's own. */
  added: number
  /** The ones with rows that cannot, and so stay on the voucher's date. */
  kept: number
  /** The ones dated outside the fiscal year that fall in it by their rows: the file is refused for them unless the rows are booked so. */
  outside: number
  /** The first of the kept ("KP1"). */
  keptVouchers: string[]
  /** The first of all, as the file dates them, so a person can tell what the dates mean. */
  examples: Array<{ voucher: string; date: string; rowDates: string[] }>
}

/** Such vouchers, and whether their rows are booked in the month they are dated. */
export type SIEVoucherMonthsAsBooked = SIEVoucherMonths & { byMonth: boolean }

/**
 * Parse issue found during SIE file parsing
 */
export interface ParseIssue {
  severity: ParseIssueSeverity
  line: number
  message: string
  tag?: string
  /** Machine-readable scope for records omitted by the tolerant preview parser. */
  code?: 'invalid_amount'
  account?: string
  yearIndex?: number
}

/**
 * Result of parsing a SIE file
 */
export interface ParsedSIEFile {
  // Header info
  header: SIEHeader

  // Chart of accounts, one per number: a repeated #KONTO is the same account
  accounts: SIEAccount[]

  // Balances
  openingBalances: SIEBalance[]    // #IB
  closingBalances: SIEBalance[]    // #UB
  resultBalances: SIEBalance[]     // #RES
  // Per-object balances (#OIB / #OUB). Optional: ParsedSIEFile-shaped
  // objects built before they were parsed (serialized previews, resumed
  // import jobs, test fixtures) lack them, so readers use `?? []`.
  objectOpeningBalances?: SIEObjectBalance[]   // #OIB
  objectClosingBalances?: SIEObjectBalance[]   // #OUB
  // Budget per month (#PBUDGET). Optional for the same reason.
  periodBudgets?: SIEPeriodBudget[]

  // Transactions (SIE4 only)
  vouchers: SIEVoucher[]

  // Dimension registry records (#DIM / #UNDERDIM / #OBJEKT)
  dimensions: SIEDimension[]
  dimensionValues: SIEDimensionValue[]

  // Parse issues
  issues: ParseIssue[]

  // Statistics
  stats: {
    totalAccounts: number
    totalVouchers: number
    totalTransactionLines: number
    fiscalYearStart: string | null   // "YYYY-MM-DD"
    fiscalYearEnd: string | null     // "YYYY-MM-DD"
  }
}

/**
 * Validation result for a parsed SIE file
 */
export interface ValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
}

/** One set of basis legs a file's vouchers book beside a cost account. */
export interface RcBasisPairShape {
  /** The basis legs, ascending: 44xx/45xx accounts opposite the offset. */
  legs: string[]
  /** The offsets they balance, ascending: 4598, or a chart's own 4599. */
  offsets: string[]
  /** How many vouchers book the account beside these legs. */
  vouchers: number
  /** The latest of those vouchers' dates, in epoch milliseconds. */
  lastAt: number
  /**
   * The latest date among those that also book reverse-charge output VAT
   * (2614/2624/2634), absent when none does. Where the legs report nothing in
   * ruta 20-24, such a purchase is reported by the account's momskod alone.
   */
  lastSelfAssessedAt?: number
}

/**
 * How a file's vouchers book the reverse-charge basis beside one cost account,
 * read by rcBasisPairsByAccount (rc-basis-pairs.ts). Raw: whether a pair
 * reports ruta 20-24 at all depends on the momskod its legs get, which only
 * the mapping set knows (rcBasisPairFinding). See AccountMapping.rcBasisPair.
 */
export interface RcBasisPairEvidence {
  pairs: RcBasisPairShape[]
  /**
   * The latest date of a voucher that reports the basis on the account itself
   * (reverse-charge output VAT, no pair at all), in epoch milliseconds; absent
   * when none does.
   */
  ownBasisLastAt?: number
}

/**
 * Account mapping suggestion
 */
export interface AccountMapping {
  sourceAccount: string
  sourceName: string
  targetAccount: string
  targetName: string
  confidence: number               // 0-1
  matchType: AccountMatchType
  isOverride: boolean              // User manually set this
  defaultVatTreatment?: import('@/lib/vat/account-vat-treatment').AccountVatTreatment | null
  defaultVatRate?: number | null
  vatTreatmentSuggested?: boolean
  vatTreatmentReviewed?: boolean
  requiresVatTreatmentReview?: boolean
  /**
   * The source system's own momskod for this account, verbatim (e.g. "MP1"),
   * shown in the mapping step so the user can check the translation against
   * the chart they know. Set whenever the provider reported one, translated
   * or not.
   */
  providerVatCode?: string | null
  /**
   * providerVatCode translated to a treatment, or null when the code has no
   * equivalent. A fact about the source account, not the row's current
   * value: enrichAccountMappingsWithVat derives the suggestion from it every
   * time the row returns to an identity mapping, so a remap and back does
   * not lose it.
   */
  providerVatTreatment?: import('@/lib/vat/account-vat-treatment').AccountVatTreatment | null
  /**
   * The file's vouchers book this account beside a separate basis pair (a
   * 44xx/45xx basis leg and its 4598/4599 offset). Where the legs report ruta
   * 20-24, a reverse-charge momskod on this account would report those
   * purchases a second time (crm#1096). A fact about the source account, set
   * by prepareSIEPreviewMappings from the file and absent when there is none.
   */
  rcBasisPair?: RcBasisPairEvidence
  /**
   * The file books sales on this class 3 account that are taxed in full: the
   * voucher's utgående moms (rutor 10-12) is the moms on all its class 3
   * lines. A fact about the source account, set by prepareSIEPreviewMappings
   * from the file and absent when there is none.
   */
  soldWithOutputVat?: true
  /**
   * The file names this account twice and the names do not give the same
   * momskod, so the one read from sourceName is a question. A fact about the
   * source account, set by prepareSIEPreviewMappings from the file and absent
   * when there is none.
   */
  momskodInDoubt?: true
  /**
   * Whether the company's chart already holds an answer of its own about this
   * account's momskod (vatDecidedInChart): it carries one, or the account was
   * changed after it was created. Set by enrichAccountMappingsWithVat on the
   * rows that can carry a momskod; absent on a row it has not read, which the
   * mapping step treats as decided. Also where the company chose the momssats
   * and the source's chart file states another (applySourceChartCsv).
   */
  vatDecidedInChart?: boolean
  /**
   * The momssats the kontoplan has on the account, if any, and whether the
   * company chose it. Set by enrichAccountMappingsWithVat, like
   * vatDecidedInChart; absent where the kontoplan lacks the account.
   */
  vatRateInChart?: { rate: number; chosen: boolean } | null
  /**
   * Whether somebody chose the momssats the row shows: the company in its
   * kontoplan, the user in the mapping step, or the source's chart file. That
   * one stands when a momskod is picked, and any other gives way to the
   * momskod's own (vatRateAfterPick).
   */
  vatRateChosen?: boolean
}

/**
 * SIE import record (matches database table)
 */
export interface SIEImport {
  id: string
  user_id: string
  filename: string
  file_hash: string
  org_number: string | null
  company_name: string | null
  sie_type: SIEType
  fiscal_year_start: string | null
  fiscal_year_end: string | null
  accounts_count: number
  transactions_count: number
  opening_balance_total: number | null
  status: SIEImportStatus
  error_message: string | null
  fiscal_period_id: string | null
  opening_balance_entry_id: string | null
  imported_at: string | null
  migration_documentation: MigrationDocumentation | null
  file_storage_path: string | null
  replaced_at: string | null
  /** The import this batch appends to (issue #108); null for every import. */
  base_import_id?: string | null
  created_at: string
  updated_at: string
}

/**
 * SIE account mapping record (matches database table)
 */
export interface SIEAccountMappingRecord {
  id: string
  user_id: string
  source_account: string
  source_name: string | null
  target_account: string
  confidence: number
  match_type: AccountMatchType
  created_at: string
  updated_at: string
}

/**
 * Structured import details for UI display.
 * Provides machine-readable data so the UI can render proper explanations
 * instead of parsing warning strings.
 */
export interface ImportResultDetails {
  /** Fiscal year this import covers */
  fiscalYear?: { start: string; end: string }

  /** Breakdown of skipped vouchers by reason */
  skippedVouchers?: {
    unbalanced: number
    unmapped: number
    singleLine: number
    empty: number
    total: number
    /**
     * The source accounts behind `unmapped`, with how many vouchers each one
     * excluded. Lets the result step name the accounts instead of leaving
     * the user to diff the general ledger against the source system
     * (issue #2212). Absent when `unmapped` is 0 and on results recorded
     * before this field existed.
     */
    unmappedAccounts?: Array<{ account: string; vouchers: number }>
  }

  /** Opening balance imbalance info */
  openingBalance?: {
    /** SEK amount of the imbalance (0 if balanced) */
    imbalance: number
    /** Why the imbalance exists */
    explanation: 'unallocated_result' | 'excluded_accounts' | 'rounding' | null
    /** Account the difference was booked to */
    bookedToAccount: string | null
  }

  /** Migration adjustment entry info */
  migrationAdjustment?: {
    created: boolean
    accountsAdjusted: number
  }

  /**
   * Why the file's #IB was not booked as its own IB voucher. `prior_activity`:
   * the company already had posted entries, so this period's opening balance
   * derives from the prior period's closing balance instead (a second IB
   * voucher would double-count one year of activity). Informational, not a
   * warning: it is the correct outcome for every year after the first in a
   * multi-year migration. `nothing_before`: those entries leave no balance to
   * open on, so the year opens on zero until its opening balance is booked.
   * `own_opening_balance`: the year had an IB voucher of its own already, which
   * is said also when the import was not asked for the file's.
   */
  openingBalanceSkipped?: 'prior_activity' | 'nothing_before' | 'own_opening_balance'

  /**
   * With openingBalanceSkipped: the accounts where the carried-forward
   * balance differs from the file's #IB, so the books now open on another
   * amount than the source system (crm#1099). Absent when they agree.
   */
  openingBalanceDifferences?: OpeningBalanceDifference[]

  /**
   * With openingBalanceSkipped: the omföring of last year's result that was
   * all the opening balance differed from the file's #IB by, booked by the
   * import or found already booked (sie-result-transfer.ts). Its two
   * accounts are then not in openingBalanceDifferences.
   */
  resultTransfer?: SIEResultTransfer

  /**
   * With openingBalanceSkipped: the verifikat that booked the difference
   * from the file's #IB, as chosen at the import (sie-opening-difference.ts).
   * What it booked is then not in openingBalanceDifferences.
   */
  openingBalanceBooked?: SIEBookedOpeningDifference

  /** The vouchers with rows dated in another month, and whether those rows were booked there (sie-voucher-months.ts). */
  voucherMonths?: SIEVoucherMonthsAsBooked

  /**
   * Non-latest fiscal years whose P&L doesn't net to zero - their result
   * was never transferred to equity (omföring av årets resultat saknas).
   * Each corrupts every later derived opening balance by exactly pl_net,
   * which surfaces as a balansräkning differens. Structurally identical to
   * UntransferredResult in @/types.
   */
  untransferredResults?: Array<{
    fiscal_period_id: string
    period_name: string
    /** What the accounts outside the balance sheet net to (credit-positive = profit), rounded to öre. */
    pl_net: number
  }>

  /**
   * An append to the year's import (issue #108): the import it adds to and
   * what became of the file's vouchers. Absent for every other import.
   */
  append?: {
    baseImportId: string
    /** Already in the books with the same content: skipped. */
    present: number
    /** Same date and lines as a posted entry: skipped unless included. */
    possibleDuplicatesSkipped: number
    possibleDuplicatesIncluded: number
    added: number
  }

  /** Number of batches that needed retries (0 = clean run) */
  retriedBatches: number

  /** Number of batches that still failed after all retries */
  failedBatches: number
}

/**
 * Result of executing an import
 */
export interface ImportResult {
  success: boolean

  // What was created
  importId: string | null
  fiscalPeriodId: string | null
  openingBalanceEntryId: string | null
  journalEntriesCreated: number
  journalEntryIds: string[]
  /** Full entries remain addressable by import_batch_id when the preview is capped. */
  journalEntryIdsTruncated?: boolean

  // Accounts the import itself inserted into chart_of_accounts (the mapped
  // target accounts that did not exist yet). Accounts created from the
  // preview's "Skapa saknade konton" button are not counted: they exist
  // before the import runs. Optional: results produced before this field
  // existed lack it.
  accountsCreated?: number

  // Chart-of-accounts names updated from the file's #KONTO. Informational
  // (the source system's names replace BAS defaults), never a warning; the
  // per-account list lives in the import documentation (BFNAR 2013:2
  // behandlingshistorik). Optional for the same reason as accountsCreated.
  accountsRenamed?: number

  // Issues
  errors: string[]
  warnings: string[]
  /**
   * Structured twins of `warnings` with a severity tier (info | notice |
   * action) and an i18n code; the UI renders these and falls back to the
   * strings only when absent. See lib/import/notices.ts.
   */
  notices?: ImportNotice[]

  // Structured details for UI (populated alongside warnings for backwards compat)
  details?: ImportResultDetails

  // If this import replaced a prior completed import for the same fiscal year
  // (Fortnox re-sync flow), the prior import's id and the count of journal
  // entries that were deleted as a result.
  replacedPriorImport?: { importId: string; deletedEntries: number } | null

  // If a prior-year backfill triggered IB resync on the immediately-following
  // fiscal period (storno + recreate of its opening_balance entry), the
  // details of what happened: populated only when the resync ran.
  nextPeriodIBResync?: {
    nextPeriodId: string
    nextPeriodName: string
    stornoEntryId: string
    newOpeningBalanceEntryId: string
  } | null

  // If the next period's IB needed resync but we couldn't do it (locked,
  // closed, or no existing IB), the human-readable reason.
  nextPeriodIBResyncSkipped?: { reason: string; nextPeriodName: string } | null
  // Durable imports leave adjacent-year balances unchanged and request review.
  // openingBalanceEntryId is null when an undo took away a derived IB.
  nextPeriodOpeningBalanceReview?: {
    nextPeriodId: string
    nextPeriodName: string
    openingBalanceEntryId: string | null
    importId: string
    reviewToken: string
    reason: 'import' | 'undo'
  } | null

  // Populated when the file carried dimension data (#DIM/#OBJEKT/object
  // lists): what landed in the registry and whether the import flipped
  // company_settings.dimensions_enabled on (with a UI notice).
  dimensionsImported?: {
    dimensions: number
    values: number
    taggedLines: number
    toggleEnabled: boolean
  } | null
}

/**
 * Preview data shown to user before import
 */
export interface ImportPreview {
  /** Unused source definitions retained in the archive, not created as ledger accounts. */
  archivedOnlyAccounts?: SIEAccount[]
  /** Mapped BAS definitions the file does not use (#63): with the import's
   *  "only the accounts the file uses" option they are not created. */
  unusedAccounts?: SIEAccount[]
  /** Mapped definitions outside BAS the file does not use: the company's own
   *  accounts, created with or without that option. */
  unusedOwnAccounts?: SIEAccount[]
  /** The class 9 amounts of each file, for the mapping step (sie-class9.ts): only files that have any. */
  class9Years?: Class9Year[]
  /** Set by the parse route when a voucher has rows dated in another month: the review asks where they belong. */
  voucherMonths?: SIEVoucherMonths
  // Company info from file
  companyName: string | null
  orgNumber: string | null

  // The file's orgNumber against the company's, by the comparison the
  // submit gate uses (compareSourceOrgNumber). A mismatch needs the user's
  // confirmation before the import starts. Set by the parse route only.
  orgNumberMismatch?: boolean
  companyOrgNumber?: string | null

  // Fiscal year
  fiscalYearStart: string | null   // "YYYY-MM-DD"
  fiscalYearEnd: string | null     // "YYYY-MM-DD"

  // Statistics
  accountCount: number
  voucherCount: number
  transactionLineCount: number

  // Opening balance total
  openingBalanceTotal: number

  // Trial balance preview from opening balances
  trialBalance: {
    totalDebit: number
    totalCredit: number
    isBalanced: boolean
  }

  // Mapping status
  mappingStatus: {
    total: number
    mapped: number
    unmapped: number
    lowConfidence: number
  }

  // Source-system accounts excluded from import (e.g. Fortnox 0099)
  excludedSystemAccounts: { number: string; name: string }[]

  // Distinct voucher series used by the file's #VER records. Lets the
  // wizard default the IB-voucher series to one that does not collide
  // with the file's own numbering (issue #1882). Optional: previews built
  // before this field existed lack it; consumers must treat absence as [].
  voucherSeriesInFile?: string[]

  // What the import does to the company's chart of accounts: the file's
  // accounts are added unconditionally (a chart follows the company across
  // fiscal years), so the preview must say how many are new to THIS company
  // rather than how many matched the BAS reference. Counted per distinct
  // mapped target account (planChartChanges in chart-plan.ts). Optional:
  // previews built before this field existed lack it.
  chart?: ChartPlan
  /** `chart` with the "only the accounts the file uses" option on (#63). */
  chartUsedOnly?: ChartPlan

  // How the file's räkenskapsår relates to the company's existing fiscal
  // periods, from the same precheck the import runs (precheckFiscalPeriod).
  // Absent when the file carries no #RAR 0 dates.
  fiscalYear?: FiscalYearPrecheck

  // The file's #IB against what the year will open on in the books, missing
  // years next to it and an empty ended year (crm#1099). Set by the parse
  // route only; absent when the check could not run.
  openingBalanceContinuity?: OpeningBalanceContinuity

  // Issues to review
  issues: ParseIssue[]
}

/**
 * Verdict from precheckFiscalPeriod: how the SIE file's fiscal year relates
 * to the company's existing fiscal periods.
 */
export type FiscalYearPrecheck =
  | {
      // A period already contains the file's date range; it is reused.
      verdict: 'match'
      periodId: string
    }
  | {
      // No period covers the range; the import creates one. When an empty
      // onboarding-seeded period overlaps it, that period is replaced.
      verdict: 'create'
      replacesEmptyPeriodId: string | null
    }
  | {
      // An overlapping period carries real content, or the containing period
      // is closed or locked; the import will refuse.
      verdict: 'conflict'
      existingPeriod: { id: string; name: string; periodStart: string; periodEnd: string }
      // The Swedish refusal text the import raises, verbatim.
      message: string
    }
  | {
      // The file's own #RAR dates break a BFL 3 kap. shape rule (over 18
      // months, mid-month start on a non-first year, or an end that is not
      // the last day of its month); the import will refuse.
      verdict: 'invalid'
      // The Swedish refusal text the import raises, verbatim.
      message: string
    }

/** A balance-sheet account where the books open on another amount than the file states. Debit-positive. */
export interface OpeningBalanceDifference {
  account: string
  /** The file's #IB 0, mapped to the company's account. */
  file: number
  /** The balance the books carry forward to the year's first day. */
  books: number
  /** books minus file. */
  difference: number
}

/**
 * The verifikat that moves last year's result off the result account the way
 * the file's #IB has moved it (sie-result-transfer.ts).
 */
export interface SIEResultTransfer {
  entryId: string
  /** "A12" style. */
  voucher: string
  /** The verifikat's date: the fiscal year's first day. */
  date: string
  /** The result account it moves off (aktiebolag 2099). */
  from: string
  /** Where the file's #IB carries the result (aktiebolag 2098 or 2091). */
  to: string
  /** The amount moved, positive. */
  amount: number
}

/**
 * The verifikat that booked the difference between what the year opens on in
 * the books and the file's #IB (sie-opening-difference.ts).
 */
export interface SIEBookedOpeningDifference {
  entryId: string
  /** "M1" style. */
  voucher: string
  /** The verifikat's date: the fiscal year's first day. */
  date: string
  /** How many accounts it moves. */
  accounts: number
  /** The amount moved between them, positive. */
  amount: number
}

/** An account where the file's own #IB 0 differs from its #UB -1: the source changed the opening balance without a voucher. */
export interface SourceOpeningBalanceEdit {
  account: string
  /** #UB -1: the previous year's closing balance as the file states it. */
  previousClosing: number
  /** #IB 0. */
  opening: number
  /** opening minus previousClosing. */
  difference: number
}

/** The posted IB verifikat a fiscal year opens on (fiscal_periods.opening_balance_entry_id). */
export interface BookedOpeningBalance {
  entryId: string
  /** Series and number, e.g. "A1". */
  voucher: string
}

/** IB/UB continuity between a SIE file and the books (lib/import/sie-continuity.ts, crm#1099). */
export interface OpeningBalanceContinuity {
  /**
   * The import will not book the file's #IB: the books already have activity
   * up to the year's end, so the year opens on the carried-forward balance,
   * or the year already has its own IB verifikat (bookedOpeningBalance).
   */
  carriedForward: boolean
  /**
   * The year's posted IB verifikat, when it has one: the year opens on it, and
   * an import never books the file's IB on top of it (crm#1272).
   */
  bookedOpeningBalance?: BookedOpeningBalance
  /**
   * With carriedForward: the books have no balance from before the year, and
   * the year has no IB verifikat to open on, so it opens on zero.
   */
  opensOnZero?: true
  /** Only when carriedForward: the accounts where the books will differ from the file. */
  differences: OpeningBalanceDifference[]
  /** Whether the import can book the differences when asked to, or why not. Absent when nothing differs. */
  booking?: OpeningDifferenceBooking
  /** With `already_moved`: the verifikat that already moved them ("A1" style), and its date. */
  movedBy?: { voucher: string; date: string }
  /**
   * What the import a replacement would take away has booked of the opening
   * balance: the year's IB verifikat, or a difference from the file
   * (sie-opening-difference.ts). What differs is then what the replacement
   * would find. Verifikat added to the year as it stands find it booked.
   */
  bookedByReplacedImport?: 'opening_balance' | 'difference'
  /**
   * The books open on the file's own #UB -1 on every account, so the file's
   * #IB is the side that is off (booksMatchFilePreviousYear). Absent: no.
   */
  fileOpeningOff?: boolean
  /** The file's #IB 0 against its own #UB -1, in source account numbers. */
  sourceEdits: SourceOpeningBalanceEdit[]
  /** Fiscal years missing between the company's years and the file's year. */
  missingYears: Array<{ from: string; to: string }>
  /** The file's year has ended but the file holds no vouchers. */
  noVouchers: boolean
}

/**
 * Structured systemdokumentation per BFNAR 2013:2 Chapter 9.
 * Generated at the end of a SIE import and stored in sie_imports.migration_documentation.
 */
export interface MigrationDocumentation {
  // Source system info
  sourceSystem: string | null       // from #PROGRAM
  sourceVersion: string | null
  sieType: number
  generatedDate: string | null      // from #GEN

  // Import scope
  fiscalYear: { start: string; end: string }
  importedAt: string
  importedBy: string                // user_id

  // Account mapping
  accountMappings: {
    total: number
    exact: number
    basRange: number
    manual: number
    unmapped: number
  }

  // Chart-of-accounts renames applied from the file's #KONTO records
  // (behandlingshistorik per BFNAR 2013:2, who/when is carried by
  // importedBy/importedAt on this record). Absent when nothing was renamed
  // and on imports recorded before this field existed.
  accountRenames?: Array<{ accountNumber: string; from: string; to: string }>

  // Voucher statistics
  vouchers: {
    total: number
    imported: number
    skippedUnbalanced: number
    skippedUnmapped: number
    skippedSingleLine: number
    skippedEmpty: number
  }

  // Adjustments
  openingBalanceRounding: number | null  // SEK amount if any
  migrationAdjustment: {
    created: boolean
    deltaAccounts: number
    entryId: string | null
  }
  // The omföring of last year's result the file's #IB explained (a
  // continuation import, sie-result-transfer.ts). Absent when there was none.
  resultTransfer?: SIEResultTransfer
  // The difference from the file's #IB, booked because the importer chose it
  // (sie-opening-difference.ts). Absent when it was not.
  openingBalanceBooked?: SIEBookedOpeningDifference
  // The vouchers with rows dated in another month, and whether those rows were
  // booked there as chosen (sie-voucher-months.ts): then vouchers.imported
  // counts their parts. Absent when the file has none, or an append adds none.
  // A later append to the year is asked with this answer (yearRowMonths).
  voucherMonths?: SIEVoucherMonthsAsBooked

  // Voucher number mapping.
  // Per-voucher series is preserved from the source SIE file (e.g., Fortnox uses
  // B=kundfakturor, C=inbetalningar), so a single import may span multiple series
  // and each series has its own independent target-number range.
  voucherSeriesUsed: string[]
  voucherNumberRanges: Array<{ series: string; from: number; to: number }>
  voucherNumberMapping: Array<{
    sourceId: string    // e.g. "B1"
    series: string      // target series (same as source unless fallback applied)
    targetNumber: number
  }>
}

/**
 * Wizard step state
 */
export type ImportWizardStep = 'upload' | 'preview' | 'mapping' | 'review' | 'result'
