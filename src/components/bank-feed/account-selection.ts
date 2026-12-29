/**
 * Which of the bank's accounts go into the books and on which 19xx account.
 * The server preselects company accounts (ORGA) and leaves private ones
 * (PRIV) off; an account the company already booked keeps its ledger account
 * and cannot be moved here (the feed resumes where it stopped), a new one
 * gets the server's suggestion with the chart's bank accounts as the
 * alternatives, and the currency default follows what the person ticks
 * (followSelection). An account that is a credit card can be put on a
 * company card's liability account instead (cardOptionsFor). A ledger account
 * is changed afterwards on the account's own row under the connection
 * (BankAccountLedgerRows, crm#1387).
 */

import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { defaultLedgerForCurrency } from '@/lib/cash-accounts/ledger-slots'
import { cardLedgerChoices } from './ledger-rows'
import type { AccountSelection, PolledAccount } from './open-payments-client'

export interface AccountChoice {
  enabled: boolean
  /** The 19xx account the bank account books on; null until one is picked. */
  ledger: string | null
  /** The person chose the 19xx account in the picker: from then on the screen moves no ledger by itself. */
  picked?: boolean
  /**
   * The liability account the person put the account on, as a company card.
   * It books there and not on `ledger`, which is only the number it goes back
   * to: until then the number is free for the other accounts.
   */
  card?: string
  /** With `card`: the 19xx account it had when it became a card. It can take that one back. */
  before?: string | null
}

export type SelectionMap = Record<string, AccountChoice>

export function isPrivateAccount(account: Pick<PolledAccount, 'usage'>): boolean {
  return account.usage === 'PRIV'
}

/** The ledger account an account arrives with: the one it had before, else the server's suggestion. */
export function initialLedger(account: Pick<PolledAccount, 'matches_existing' | 'suggested_ledger_account'>): string | null {
  return account.matches_existing ?? account.suggested_ledger_account ?? null
}

/**
 * The starting selection: what the server preselected, which is ORGA on and
 * PRIV off. A private account the server nevertheless preselected (a sole
 * trader connecting the private account used in the business) stays on.
 */
export function initialSelection(accounts: readonly PolledAccount[]): SelectionMap {
  const out: SelectionMap = {}
  for (const account of accounts) {
    out[account.uid] = { enabled: account.preselected, ledger: initialLedger(account) }
  }
  return followSelection(accounts, out)
}

export function toggleAccount(accounts: readonly PolledAccount[], selection: SelectionMap, uid: string): SelectionMap {
  const current = selection[uid]
  if (!current) return selection
  return followSelection(accounts, { ...selection, [uid]: { ...current, enabled: !current.enabled } })
}

/** The account an account books on when the selection is saved: the card's liability account, else its 19xx account. */
export function chosenLedger(choice: AccountChoice | undefined): string | null {
  return choice?.card ?? choice?.ledger ?? null
}

/** A ticked account that books on its 19xx account, so nothing else can. */
function needsBankLedger(choice: AccountChoice | undefined): boolean {
  return choice !== undefined && choice.enabled && !choice.card
}

/**
 * The person's pick. A same-currency account that held the picked number as
 * its suggestion (an unticked one or a card: the picker leaves out what the
 * ticked bank accounts hold) takes the picked account's old number instead,
 * so ticking it later does not put a suggestion on a number already chosen.
 */
export function setLedger(accounts: readonly PolledAccount[], selection: SelectionMap, uid: string, ledger: string): SelectionMap {
  const current = selection[uid]
  if (!current) return selection
  if (isCardLedgerAccount(ledger)) return setCard(accounts, selection, uid, ledger)
  const next: SelectionMap = { ...selection, [uid]: { ...current, ledger, picked: true, card: undefined, before: undefined } }
  const picker = accounts.find((a) => a.uid === uid)
  const holder = accounts.find((a) => a.uid !== uid && selection[a.uid]?.ledger === ledger && movable(a, selection[a.uid]))
  if (holder && picker && sameCurrency(holder, picker)) next[holder.uid] = { ...selection[holder.uid], ledger: current.ledger }
  return next
}

/**
 * The account is a credit card and books on the liability account. That is
 * no pick among the 19xx accounts, so the numbers go on following the
 * selection: the account is back on its own suggestion while that is free,
 * and the number it does not need is dealt again (followSelection). An
 * unticked account put on the same liability account earlier gives it up.
 * The number it had is kept, so a wrong click can be undone (wayBack).
 */
function setCard(accounts: readonly PolledAccount[], selection: SelectionMap, uid: string, card: string): SelectionMap {
  const next: SelectionMap = {}
  for (const [other, choice] of Object.entries(selection)) next[other] = choice.card === card ? { ...choice, card: undefined, before: undefined } : choice
  const account = accounts.find((a) => a.uid === uid)
  const own = account ? initialLedger(account) : null
  const free = own !== null && !Object.entries(selection).some(([other, choice]) => other !== uid && choice.ledger === own)
  const before = selection[uid].card ? selection[uid].before : selection[uid].ledger
  next[uid] = { ...selection[uid], ledger: free ? own : selection[uid].ledger, picked: false, card, before }
  return followSelection(accounts, next)
}

/**
 * The 19xx account an account may always choose, also when the chart lacks
 * it: the one it books on. For a card it is the one it had before, which
 * setLedger takes back from the account it was dealt to (1930 with the
 * company's own rows on it must not stay on another account after a wrong
 * click), and else the number it was left with, unless someone picked it.
 */
function wayBack(uid: string, selection: SelectionMap): string | null {
  const choice = selection[uid]
  if (!choice?.card) return choice?.ledger ?? null
  const holders = (ledger: string) => Object.entries(selection).filter(([other, c]) => other !== uid && needsBankLedger(c) && c.ledger === ledger)
  if (choice.before && holders(choice.before).every(([, c]) => !c.picked)) return choice.before
  return choice.ledger && holders(choice.ledger).length === 0 ? choice.ledger : null
}

/**
 * A suggestion the screen may move: one the server handed out fresh, not the
 * number the account already books on (matches_existing) or had before
 * (ledger_kept, absent read as kept), and not one the person picked.
 */
function movable(account: PolledAccount, choice: AccountChoice | undefined): boolean {
  return choice !== undefined && !choice.picked && account.matches_existing === null && account.ledger_kept === false
}

function sameCurrency(a: Pick<PolledAccount, 'currency'>, b: Pick<PolledAccount, 'currency'>): boolean {
  return a.currency.toUpperCase() === b.currency.toUpperCase()
}

/**
 * The currency default (1930 for SEK) goes to an account the person ticks.
 *
 * The server deals its suggestions before anyone has chosen, in the bank's
 * order with the preselected (ORGA) accounts first. When nothing is
 * preselected, as with a sole trader whose accounts all read PRIV, the
 * default can go to an account the person leaves unticked while the one they
 * tick gets an overflow number (1935). The default is the number that takes
 * over the company's existing row on it (the seeded 1930, or the one a bank
 * file was imported to), and only on that row does the first sync compare the
 * feed with the rows already there. On 1935 the feed brought the file's
 * movements a second time, and moving it to 1930 later showed each one twice
 * (crm#1701).
 *
 * So a fresh default on an unticked account trades numbers with the first
 * ticked account of its currency, in the bank's order. A default the server
 * gave a preselected account stays with it even unticked: that was a choice
 * (the company's own account, or the one the seeded row's payment details
 * name, crm#1498), not the listing order. A default on an account the person
 * made a company card trades the same way, preselected or not: the card does
 * not book there. Once the person picks a 19xx account themselves, nothing
 * moves by itself.
 */
function followSelection(accounts: readonly PolledAccount[], selection: SelectionMap): SelectionMap {
  if (Object.values(selection).some((choice) => choice.picked)) return selection
  const defaults = accounts.flatMap((a) =>
    a.suggested_ledger_account !== null && a.suggested_ledger_account === defaultLedgerForCurrency(a.currency) && movable(a, selection[a.uid])
      ? [{ ledger: a.suggested_ledger_account, currency: a.currency.toUpperCase() }]
      : [],
  )
  let next = selection
  for (const { ledger, currency } of defaults) {
    if (accounts.some((a) => needsBankLedger(next[a.uid]) && next[a.uid]?.ledger === ledger)) continue
    const holder = accounts.find((a) => next[a.uid]?.ledger === ledger)
    if (!holder || (holder.preselected && !next[holder.uid]?.card) || !movable(holder, next[holder.uid])) continue
    const target = accounts.find((a) => a.currency.toUpperCase() === currency && needsBankLedger(next[a.uid]) && movable(a, next[a.uid]))
    if (!target) continue
    next = {
      ...next,
      [target.uid]: { ...next[target.uid], ledger },
      [holder.uid]: { ...next[holder.uid], ledger: next[target.uid].ledger },
    }
  }
  return next
}

/** An account that already books somewhere keeps that ledger: no picker. */
export function ledgerLocked(account: Pick<PolledAccount, 'matches_existing'>): boolean {
  return account.matches_existing !== null
}

/** The enabled accounts, in the bank's order. */
export function enabledAccounts(accounts: readonly PolledAccount[], selection: SelectionMap): PolledAccount[] {
  return accounts.filter((a) => selection[a.uid]?.enabled)
}

/**
 * Why the selection cannot be activated yet, or null when it can.
 * `no_accounts`: the bank signed the consent but listed no account (crm#1445),
 * so there is nothing to choose and Välj minst ett konto would be a dead end.
 */
export function selectionBlocker(accounts: readonly PolledAccount[], selection: SelectionMap): 'no_accounts' | 'none_enabled' | 'ledger_missing' | null {
  if (accounts.length === 0) return 'no_accounts'
  const enabled = enabledAccounts(accounts, selection)
  if (enabled.length === 0) return 'none_enabled'
  if (enabled.some((a) => !chosenLedger(selection[a.uid]))) return 'ledger_missing'
  return null
}

/** The body of POST .../select: every account, on or off, with its ledger when on. */
export function selectionPayload(accounts: readonly PolledAccount[], selection: SelectionMap): AccountSelection[] {
  return accounts.map((a) => {
    const choice = selection[a.uid]
    const enabled = Boolean(choice?.enabled)
    return { uid: a.uid, enabled, ledger_account: enabled ? chosenLedger(choice) : null }
  })
}

/** A chart account as the picker needs it. */
export interface ChartBankAccount {
  account_number: string
  account_name: string
}

/**
 * The 19xx accounts to choose from for one bank account: the chart's bank
 * accounts (1900-1999), with the current choice first when the chart lacks it
 * (a suggestion the server made for an account the company has not created
 * yet; the server creates it on activation). Accounts another enabled bank
 * account in this selection already took are left out; what a card would go
 * back to is not taken, and the card itself can always go back (wayBack).
 */
export function ledgerOptionsFor(
  uid: string,
  chart: readonly ChartBankAccount[],
  selection: SelectionMap,
  fallbackName: (ledger: string) => string,
): ChartBankAccount[] {
  const takenByOthers = new Set(
    Object.entries(selection)
      .filter(([other, choice]) => other !== uid && needsBankLedger(choice) && choice.ledger)
      .map(([, choice]) => choice.ledger as string),
  )
  const current = wayBack(uid, selection)
  const bankAccounts = chart
    .filter((a) => /^19\d{2}$/.test(a.account_number))
    .filter((a) => a.account_number === current || !takenByOthers.has(a.account_number))
    .sort((a, b) => a.account_number.localeCompare(b.account_number))
  if (current && !bankAccounts.some((a) => a.account_number === current)) {
    return [{ account_number: current, account_name: fallbackName(current) }, ...bankAccounts]
  }
  return bankAccounts
}

/**
 * The liability accounts to choose from when the bank account is a credit
 * card (cardLedgerChoices), minus those an account of the company books on
 * already (`held`, by ledger account) and those another ticked account here
 * was put on.
 */
export function cardOptionsFor(
  uid: string,
  chart: readonly ChartBankAccount[],
  selection: SelectionMap,
  held: ReadonlySet<string>,
  fallbackName: (ledger: string) => string,
): ChartBankAccount[] {
  const taken = new Set(held)
  for (const [other, choice] of Object.entries(selection)) {
    if (other !== uid && choice.enabled && choice.card) taken.add(choice.card)
  }
  return cardLedgerChoices(selection[uid]?.card ?? '', chart, taken, fallbackName)
}

/** "1930 Företagskonto": the ledger account as the rows name it. */
export function ledgerLabel(ledger: string, chart: readonly ChartBankAccount[], fallbackName: (ledger: string) => string): string {
  const match = chart.find((a) => a.account_number === ledger)
  return `${ledger} ${match?.account_name ?? fallbackName(ledger)}`
}

/** What the row calls the account: its name, else its IBAN, else its BBAN, else the generic word. */
export function accountDisplayName(account: Pick<PolledAccount, 'name' | 'iban' | 'bban'>, generic: string): string {
  return account.name?.trim() || account.iban || account.bban || generic
}
