import { isAccountNumber } from '@/lib/invariants/account-number'

/**
 * BAS 3980-3989 Erhållna offentliga bidrag on their own, for any legal form:
 * an aktiebolag's K3 principle for offentliga bidrag (K3 24.3-24.4) is
 * written when the year books one (build-data.ts hands it to
 * collectDisclosureFacts). The förening's list below holds it.
 */
export const PUBLIC_GRANT_ACCOUNT_RANGE: { readonly start: string; readonly end: string } = { start: '3980', end: '3989' }

/**
 * The accounts that hold an ideell förening's gåvor och bidrag: 3980-3989
 * Erhållna offentliga bidrag (3981 EU, 3985 statliga, 3987 kommunala, 3988
 * för personal, 3989 övriga) and 3993 Erhållna donationer och gåvor, the
 * choice made for the förening's chart in #1112.
 *
 * BAS publishes no accounts for gåvor and bidrag of the ideell verksamhet
 * (BAS INK3R kopplingstabell, note 1: the company adds the ones it couples to
 * 8650-8652), so this is Accounted's choice, read by the förenklat
 * årsbokslut's Gåvor och bidrag post (BFNAR 2010:1 bilaga 2) and by INK3R 6.3
 * Gåvor och bidrag. One definition, so the two can never disagree, except
 * for the accounts INK3R_GIFT_AND_GRANT_EXCEPTIONS names.
 */
export const FORENING_GIFT_AND_GRANT_ACCOUNT_RANGES: ReadonlyArray<{ readonly start: string; readonly end: string }> = [
  PUBLIC_GRANT_ACCOUNT_RANGE,
  { start: '3993', end: '3993' },
]

export function isForeningGiftOrGrantAccount(accountNumber: string): boolean {
  if (!isAccountNumber(accountNumber)) return false
  return FORENING_GIFT_AND_GRANT_ACCOUNT_RANGES.some(
    (range) => accountNumber >= range.start && accountNumber <= range.end,
  )
}

/**
 * Gåvor och bidrag accounts that INK3R does not put on 6.3 by default.
 *
 * 3988 Erhållna offentliga bidrag för personal (lönebidrag and the like) is an
 * open question: Skatteverket's 6.3 says only "Här fyller du i intäkter från
 * gåvor och bidrag", and BAS note 1 speaks of bidrag "relaterade till den
 * ideella verksamheten". Until that is settled, INK3R keeps 3988 on BAS's
 * row, 6.5 Övriga intäkter, as before; a förening that counts it as a bidrag
 * on 6.3 gives the account SRU code 8652. The förenklat årsbokslut keeps it
 * on Gåvor och bidrag (BFNAR 2010:1 2.1).
 */
export const INK3R_GIFT_AND_GRANT_EXCEPTIONS: readonly string[] = ['3988']

/** A gåvor och bidrag account that INK3R puts on 6.3 Gåvor och bidrag by default. */
export function isInk3GiftOrGrantAccount(accountNumber: string): boolean {
  return isForeningGiftOrGrantAccount(accountNumber) && !INK3R_GIFT_AND_GRANT_EXCEPTIONS.includes(accountNumber)
}
