/**
 * Which payable account a Betala via banken dialog opens on (PH 220). In
 * order: the dialog's own preferred account while it can pay (a salary run:
 * the account its verifikat credits the net pay on, the account its payment
 * file pays from), the account paid from last time in this browser while it
 * can still pay, else the first payable one. Without the preferred account a
 * salary run opened on whatever account the last supplier payment used, so
 * the salaries could leave from the savings account while the books credit
 * 1930. For a payment to a giro number (toGiro), an account the bank pays
 * none from gives way to the company's PlusGiro account when one is
 * connected. Pure, so the rule is tested without a browser.
 */

export interface ChoosableAccount {
  id: string
  /** See PayableAccount.giro_account_id. */
  giro_account_id?: string | null
}

export function pickPaymentAccount<T extends ChoosableAccount>(
  payable: readonly T[],
  { preferred, remembered, toGiro = false }: { preferred?: string | null; remembered?: string | null; toGiro?: boolean },
): T | undefined {
  const byId = (id: string | null | undefined) => (id ? payable.find((a) => a.id === id) : undefined)
  const account = byId(preferred) ?? byId(remembered) ?? payable[0]
  return (toGiro ? byId(account?.giro_account_id) : undefined) ?? account
}

/**
 * Whether the account just paid from is the one the next dialog opens on: one
 * the person picked, or the dialog's own default. Not the PlusGiro account a
 * giro number moved the dialog to, or the next payment to a bank account
 * would leave from it too.
 */
export function remembersPaymentAccount<T extends ChoosableAccount>(
  payable: readonly T[],
  accountId: string,
  { picked, ...choice }: { picked: string | null; preferred?: string | null; remembered?: string | null },
): boolean {
  return accountId === picked || accountId === pickPaymentAccount(payable, choice)?.id
}

/**
 * The company's primary bank account among a dialog's accounts, payable or
 * not; null when none is marked (or a server from before the flag). The
 * skattekonto dialog prefers it: a skattekonto inbetalning is booked against
 * it (the __PRIMARY_SEK__ rule) and the Skatteverket payment file pays from
 * it, so a tax payment opened on the account a supplier payment last used
 * left from one account while the books credited another. The supplier
 * invoice dialog prefers it too, as the supplier payment file does: opened on
 * the account used last, it kept offering a savings account the bank refuses
 * to pay from after one payment had been prepared from it.
 */
export function primaryPaymentAccount<T extends ChoosableAccount & { is_primary?: boolean }>(accounts: readonly T[]): T | null {
  return accounts.find((a) => a.is_primary === true) ?? null
}
