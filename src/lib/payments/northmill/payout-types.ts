/** What an external transfer pays off. "other" settles none of the pots. */
export const PAYOUT_TYPES = ['expense', 'dividend', 'salary', 'other'] as const
export type PayoutType = (typeof PAYOUT_TYPES)[number]
export type PayoutPotType = Exclude<PayoutType, 'other'>

/** A booked liability a payout is paid from. Amounts are ore; a positive balance is what the company owes. */
export type PayoutPot = {
  type: PayoutPotType
  accounts: string[]
  booked_ore: number
  /** Other payouts from the pot, drafts included, whose bank debit is not booked yet. */
  reserved_ore: number
  available_ore: number
}
