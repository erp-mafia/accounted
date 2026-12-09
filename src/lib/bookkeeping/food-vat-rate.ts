/**
 * The moms rate on livsmedel by date: 6 % from 2026-04-01 through
 * 2027-12-31, 12 % before and after (ML 2023:200 9 kap, SFS 2026:118 and
 * SFS 2026:119; Skatteverket, "Momssats på varor och tjänster"). Spritdrycker,
 * vin and starköl are not in it (25 %), and restaurang- och cateringtjänster
 * stay at 12 % throughout (9 kap 5 §).
 *
 * The decisive date is the sale's own beskattningsgrundande händelse (the
 * transitional rules of both laws), never today's: a backlog of March 2026
 * food sales is still 12 %.
 */
export const FOOD_SIX_PERCENT_FROM = '2026-04-01'
export const FOOD_SIX_PERCENT_UNTIL = '2027-12-31'

/** The moms rate on livsmedel sold on an ISO date (yyyy-mm-dd, a timestamp is cut to its day). */
export function foodVatRate(date: string): 0.06 | 0.12 {
  const day = date.slice(0, 10)
  // ISO yyyy-mm-dd strings: plain comparison is chronological.
  return day >= FOOD_SIX_PERCENT_FROM && day <= FOOD_SIX_PERCENT_UNTIL ? 0.06 : 0.12
}
