/**
 * Whether a sync reads the account's balance as well as its transactions, for
 * both bank routes (Open Payments and Enable Banking).
 *
 * A background read counts against the consent: PSD2 lets a bank hold it to
 * four balance calls per account and day (observed: 429 "Consent daily limit 4
 * is exceeded"), so the cron and an agent ask only once the stored balance is
 * BALANCE_MAX_AGE_MS old, two calls a day at most. A read the bank is told a
 * person asked for is not counted, so "Synka nu" always reads the balance: the
 * person pressed it to see today's figure (crm#2774).
 *
 * personPresent must mean that the read itself names the person to the bank
 * (the IP address on an Open Payments call, the PSU headers on an Enable
 * Banking one), never only that someone pressed a button.
 */
export const BALANCE_MAX_AGE_MS = 12 * 60 * 60 * 1000

export function balanceReadDue(input: {
  /** When the stored balance was read; written only by a successful read, so a missing or malformed time is due. */
  balanceUpdatedAt: string | null | undefined
  personPresent: boolean
  now: number
}): boolean {
  if (input.personPresent || !input.balanceUpdatedAt) return true
  const ageMs = input.now - new Date(input.balanceUpdatedAt).getTime()
  // A future time (clock skew, bad data) is due too, or reads would stop until the clock catches up.
  return !(ageMs >= 0 && ageMs < BALANCE_MAX_AGE_MS)
}
