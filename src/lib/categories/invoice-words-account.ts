/**
 * The account a supplier invoice's rows start on, read against the words on
 * the invoice. A supplier card holds one default account, and some suppliers
 * bill several kinds of the same thing: the vehicle register bills
 * trängselskatt and fordonsskatt, a telecom mobile and broadband. The Inkorg
 * already books what the lines name (proposePurchaseCategory, costAccountFor);
 * this gives the supplier invoice editor and the agent's inbox conversion the
 * same reading of the lines.
 *
 * The words move the account only where they cannot misread it:
 *   - the item's own category (a person's choice, the supplier's "varje gång"
 *     instruction, else the proposal) is the one the lines name: a person's
 *     word is never overruled by the lines;
 *   - the account is one the country pack lists itself, for a category of the
 *     same group (vehicle, telecom, premises, ...) as the named one: a
 *     company's own sub-account (5617) is its own choice, and goods bought to
 *     sell stay on 4010 whatever the lines call them;
 *   - the account the Inkorg books for the named category is in the same
 *     kontogrupp (the first two digits) as the account: hyra av datorer
 *     (5250) never becomes förbrukningsinventarier (5410), avdragsgill
 *     representation (6071) never becomes personalrepresentation (7632).
 * Pure, no I/O.
 */
import { SE_PURCHASE_CATEGORY_PACK } from '@/lib/bookkeeping/bas-data/purchase-category-accounts'
import { costAccountFor } from '@/lib/operations/inkorg-one-click'
import { dominantLineCategory, type PurchaseCategoryLineInput } from './propose-purchase-category'
import { PURCHASE_CATEGORY_CODES, portCategoryFor, type PurchaseCategoryCode } from './purchase-categories'

/**
 * The account to start the rows on: `account` (the supplier's default, or the
 * account the company booked the counterparty on), unless the lines name
 * `itemCategory` and the rules above let it move. Then the account the
 * Inkorg books that category on (costAccountFor).
 */
export function accountForInvoiceWords(
  account: string,
  lines: readonly PurchaseCategoryLineInput[] | null | undefined,
  itemCategory: PurchaseCategoryCode | null,
): string {
  const named = dominantLineCategory(lines)
  if (!named || named !== itemCategory) return account
  const pack = SE_PURCHASE_CATEGORY_PACK
  const booked = pack.categoriesFor(account)
  if (booked.includes(named)) return account
  const group = portCategoryFor(named)
  const listed = booked.filter((code) => pack.accountsFor(code).includes(account))
  if (!listed.some((code) => portCategoryFor(code) === group)) return account
  const target = costAccountFor(named, null, account)
  return target && target.slice(0, 2) === account.slice(0, 2) ? target : account
}

/**
 * Every account the invoice's words move, to where it moves: the pack's
 * accounts of the group the lines name, each read through
 * accountForInvoiceWords. Empty when nothing moves. For a client that cannot
 * hold the chart: the supplier invoice editor looks its fill account up here
 * (the inbox item read carries it as account_by_words) and keeps any account
 * the table does not list.
 */
export function accountsMovedByInvoiceWords(
  lines: readonly PurchaseCategoryLineInput[] | null | undefined,
  itemCategory: PurchaseCategoryCode | null,
): Record<string, string> {
  const named = dominantLineCategory(lines)
  if (!named || named !== itemCategory) return {}
  const group = portCategoryFor(named)
  const moved: Record<string, string> = {}
  for (const code of PURCHASE_CATEGORY_CODES) {
    if (portCategoryFor(code) !== group) continue
    for (const account of SE_PURCHASE_CATEGORY_PACK.accountsFor(code)) {
      const to = accountForInvoiceWords(account, lines, itemCategory)
      if (to !== account) moved[account] = to
    }
  }
  return moved
}

/** The lines of a stored reading, as the words are read off them. */
export function readingLinesForWords(extracted: Record<string, unknown> | null | undefined): PurchaseCategoryLineInput[] {
  const raw = Array.isArray(extracted?.lineItems) ? (extracted.lineItems as Array<Record<string, unknown>>) : []
  return raw.map((line) => {
    const total = line?.lineTotal ?? line?.line_total
    return {
      description: typeof line?.description === 'string' ? line.description : null,
      lineTotal: typeof total === 'number' ? total : null,
    }
  })
}
