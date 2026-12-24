'use client'

import { useTranslations } from 'next-intl'
import { BankMark } from '@/components/banks/BankMark'
import { pickPaymentAccount, remembersPaymentAccount } from './payment-account-choice'
import type { PayableAccount } from './payments-client'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'
import { cn } from '@/lib/utils'

/**
 * The account a bank payment leaves from, as the payment dialogs show it:
 * the bank's mark, a choice only when there are several payable accounts,
 * and the IBAN. Shared by Betala via banken for supplier invoices and the
 * payment in to the skattekonto, so both pick an account the same way.
 */

/** The account paid from last time, per browser: the one the person most likely wants again. */
const ACCOUNT_MEMORY_KEY = 'accounted.bank_payments.account'

export function rememberedPaymentAccount(): string | null {
  try {
    return window.localStorage.getItem(ACCOUNT_MEMORY_KEY)
  } catch {
    // storage blocked: the picker chooses without a remembered account
    return null
  }
}

export function rememberPaymentAccount(id: string) {
  try {
    window.localStorage.setItem(ACCOUNT_MEMORY_KEY, id)
  } catch {
    // Private windows and blocked storage: the default is the first payable account.
  }
}

/**
 * The account a dialog opens on: the dialog's preferred account while it can
 * pay (a salary run: the one its verifikat credits), else the one paid from
 * last time while it can still pay, else the first payable one; toGiro for a
 * payment to a giro number (pickPaymentAccount).
 */
export function defaultPaymentAccount(payable: PayableAccount[], preferred: string | null = null, toGiro = false): PayableAccount | undefined {
  return pickPaymentAccount(payable, { preferred, remembered: rememberedPaymentAccount(), toGiro })
}

/** Keeps the account a dialog pays from for the next one, where it is a choice (remembersPaymentAccount). */
export function rememberAccountPaidFrom(payable: PayableAccount[], accountId: string, picked: string | null, preferred: string | null) {
  if (remembersPaymentAccount(payable, accountId, { picked, preferred, remembered: rememberedPaymentAccount() })) rememberPaymentAccount(accountId)
}

export function PaymentAccountPicker({
  accounts,
  accountId,
  onChange,
}: {
  /** The payable accounts only. */
  accounts: PayableAccount[]
  accountId: string
  onChange: (id: string) => void
}) {
  const t = useTranslations('bank_payments')
  const account = accounts.find((a) => a.id === accountId) ?? null
  const accountText = account ? `${account.ledger_account} ${account.name ?? ''}`.trim() : ''
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-muted-foreground">{t('account_from')}</span>
      <BankMark bankName={account?.bank_name} />
      {/* On a phone the IBAN goes under the account: beside it, it ran out of the dialog. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {accounts.length > 1 ? (
          <select
            aria-label={t('account_label')}
            className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'w-auto max-w-full')}
            value={accountId}
            onChange={(e) => onChange(e.target.value)}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {`${a.ledger_account} ${a.name ?? ''}`.trim()}
              </option>
            ))}
          </select>
        ) : (
          <span className="font-medium">{accountText}</span>
        )}
        {account?.iban && <span className="text-muted-foreground tabular-nums">{account.iban}</span>}
      </div>
    </div>
  )
}
