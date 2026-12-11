/**
 * Every BAS pension cost account, 7400-7499 (Pensionskostnader): premiums,
 * changes in pension debt and pension foundation capital, pension payments.
 * Särskild löneskatt is booked on 753x, outside this range. INK2S 4.21 asks
 * for "företagets samtliga pensionskostnader" without the särskilda
 * löneskatten (SKV 294); the underlag for särskild löneskatt (1.4) takes only
 * the premium accounts 7410-7419 (isSlpPensionAccount) and flags the rest.
 */
export function isPensionCostAccount(accountNumber: string): boolean {
  return /^74\d\d$/.test(accountNumber)
}
