import { ACCOUNT_NUMBER_RE } from '@/lib/invariants'
import { isAccumulatedContraAccount } from '../accumulated-contra-accounts'

/**
 * A BAS account a purchase is booked on (Alla inköp, lib/bookkeeping/
 * purchase-list.ts): classes 4-6 (varor, material, underentreprenader and
 * övriga externa kostnader) except 49xx, förändring av lager, which is a
 * bokslut adjustment; 76xx övriga personalkostnader (utbildning, friskvård,
 * personalrepresentation) except 767x, the personalstiftelse; and the
 * materiella anläggningstillgångar in 12xx, a computer or a machine bought,
 * except their accumulated av- och nedskrivningar. Read on the first four
 * digits, so a company's own sub-account counts as its BAS head.
 */
export function isPurchaseAccount(account: string): boolean {
  const head = account.slice(0, 4)
  if (!ACCOUNT_NUMBER_RE.test(head)) return false
  if (/^4[0-8]/.test(head) || /^[56]/.test(head)) return true
  if (/^76/.test(head)) return !/^767/.test(head)
  if (/^12/.test(head)) return !isAccumulatedContraAccount(head)
  return false
}
