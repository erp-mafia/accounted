/**
 * What keeps a KU31 or KU20 file from being made, as the one attention line
 * its section shows (design convention 6: attention is one sentence). The
 * server's blockers (and the warnings of both) are grouped by code in the order
 * it gives them, one message key per code with the count of rows that share
 * it ("2 ägare saknar personnummer"). A code without a key keeps the
 * server's own sentence. Pure: the pages render it, the tests pin it.
 */

export interface FilingIssue {
  code: string
  message_sv: string
  party_id?: string
  /** The verifikat it is about and their amount, when the item names them. */
  vouchers?: string
  amount?: number
}

export interface FilingGap {
  /** The message key in the page's namespace; null for a code without one. */
  key: string | null
  values: { year: number; count: number; vouchers?: string; amount?: number }
  /** The server's sentence without its full stop, for a code without a key. */
  text: string
}

/** KU31 blocker and warning codes (lib/bolaget/capital/ku31.ts) and their list items in bolaget_capital. */
export const KU31_GAP_KEYS: Readonly<Record<string, string>> = {
  KU31_SCHEMA_YEAR: 'blocker_schema_year',
  KU31_UNBOOKED_DIVIDEND: 'blocker_unbooked_dividend',
  KU31_LEDGER_PAYOUT: 'blocker_ledger_payout',
  KU31_NO_RECIPIENTS: 'blocker_no_recipients',
  KU31_PERSONNUMMER_MISSING: 'blocker_personnummer_missing',
  KU31_FAMANS_UNANSWERED: 'blocker_famans_unanswered',
  KU31_CONTACT_MISSING: 'blocker_contact_missing',
  KU31_PAYER_ORG_NUMBER: 'blocker_payer_org_number',
  KU31_REPAYMENT_NOT_INCLUDED: 'warning_repayment_not_included',
  KU31_EQUITY_PAYOUT: 'warning_equity_payout',
  KU31_UNPAID_DIVIDEND: 'warning_unpaid_dividend',
}

/** KU20 blocker and warning codes (lib/bolaget/owner-tax/ku20.ts) and their list items in bolaget_owner_tax. */
export const KU20_GAP_KEYS: Readonly<Record<string, string>> = {
  KU20_SCHEMA_YEAR: 'ku20_blocker_schema_year',
  KU20_NO_RECIPIENTS: 'ku20_blocker_no_recipients',
  KU20_PERSONNUMMER_MISSING: 'ku20_blocker_personnummer_missing',
  KU20_FAMANS_UNKNOWN: 'ku20_blocker_famans_unknown',
  KU20_CONTACT_MISSING: 'ku20_blocker_contact_missing',
  KU20_PAYER_ORG_NUMBER: 'ku20_blocker_payer_org_number',
  KU20_WITHHOLDING_EXPECTED: 'ku20_blocker_withholding_expected',
  KU20_FAMANS_UNCONFIRMED: 'ku20_blocker_famans_unconfirmed',
}

/** KU20 codes answered under Kapital, KU31 (the fåmansföretag answer and the contact person both forms share). */
export const KU20_ANSWERED_UNDER_KAPITAL: ReadonlySet<string> = new Set(['KU20_FAMANS_UNKNOWN', 'KU20_FAMANS_UNCONFIRMED', 'KU20_CONTACT_MISSING'])

/**
 * KU20 codes about one recipient's own particulars (identity, name, address,
 * country, foreign TIN; a member reads them as KU20_PERSON_DETAILS_MISSING):
 * completed with Uppgifter on that recipient's row, for every lender, in the
 * aktiebok or not.
 */
export const KU20_PARTICULARS_CODES: ReadonlySet<string> = new Set([
  'KU20_PERSONNUMMER_MISSING',
  'KU20_NAME_ABROAD_MISSING',
  'KU20_ADDRESS_ABROAD_MISSING',
  'KU20_COUNTRY_INVALID',
  'KU20_TIN_MISSING',
  'KU20_TIN_COUNTRY_MISSING',
  'KU20_PERSON_DETAILS_MISSING',
])

/**
 * The issues as list items. `counts` replaces a code's row count where the
 * server counts in one row (KU31_UNBOOKED_DIVIDEND names how many dividends,
 * KU31_LEDGER_PAYOUT and KU31_EQUITY_PAYOUT how many payouts).
 */
export function filingGaps(
  issues: readonly FilingIssue[],
  keys: Readonly<Record<string, string>>,
  year: number,
  counts: Readonly<Record<string, number>> = {},
): FilingGap[] {
  const gaps: FilingGap[] = []
  const byCode = new Map<string, FilingGap>()
  for (const issue of issues) {
    const key = keys[issue.code] ?? null
    const text = issue.message_sv.trim().replace(/\.$/, '')
    if (key === null) {
      if (!gaps.some((g) => g.key === null && g.text === text)) gaps.push({ key, values: { year, count: 1 }, text })
      continue
    }
    const seen = byCode.get(issue.code)
    if (seen) {
      seen.values.count += 1
      continue
    }
    const gap: FilingGap = { key, values: { year, count: counts[issue.code] && counts[issue.code] > 0 ? counts[issue.code] : 1, ...(issue.vouchers ? { vouchers: issue.vouchers, amount: issue.amount } : {}) }, text }
    byCode.set(issue.code, gap)
    gaps.push(gap)
  }
  return gaps
}

/** The list items joined the reader's way: "a, b och c" in Swedish, "a, b, and c" in English. */
export function filingGapList(
  gaps: readonly FilingGap[],
  translate: (key: string, values: FilingGap['values']) => string,
  locale: string,
): string {
  return new Intl.ListFormat(locale === 'en' ? 'en' : 'sv', { type: 'conjunction' }).format(
    gaps.map((g) => (g.key ? translate(g.key, g.values) : g.text)),
  )
}
