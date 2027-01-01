'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { useAccounts } from '@/lib/reference-data/hooks'
import { useBasCatalog } from '@/lib/hooks/use-bas-catalog'
import { isBasShortTermDebtAccount } from '@/lib/bookkeeping/result-account-ranges'
import { expenseClaimantKey } from '@/lib/expenses/expense-payout-candidates'
import {
  claimantLiabilityAccount,
  mayOweClaimantOn,
  type LiabilityHistoryRow,
} from '@/lib/expenses/payer'

export interface ClaimantLiability {
  /** The account of the person's kind (resolveExpenseLiabilityAccount). */
  formAccount: string
  /** What the field holds: the person's pick, else the account of their latest claim, else formAccount. */
  account: string
  /** Whether the claim can be booked on it. */
  valid: boolean
  /** It was filled in from the person's latest claim and is not the usual one of their kind. */
  learned: boolean
  /** What to send: absent while the claims are unread and nothing was picked, and then the server asks the same rule. */
  toSend: string | undefined
  pick: (account: string) => void
}

/**
 * The account a person is owed on for this utlägg, filled in by the rule the
 * server books by (claimantLiabilityAccount). A pick belongs to the person it
 * was made for: with another person in the form it starts over. `claims` is
 * null while they are not read.
 */
export function useClaimantLiability(input: {
  formAccount: string
  claimant: { employee_id: string | null; claimant_name: string }
  claims: readonly LiabilityHistoryRow[] | null
}): ClaimantLiability {
  const { formAccount, claims } = input
  const { employee_id, claimant_name } = input.claimant
  const { accounts } = useAccounts()
  const [picked, setPicked] = useState<{ person: string; account: string } | null>(null)
  const person = expenseClaimantKey({ employee_id, claimant_name })
  const suggested = useMemo(
    () =>
      claimantLiabilityAccount({
        formAccount,
        claimant: { employee_id, claimant_name },
        claims: claims ?? [],
        chart: new Set(accounts.map((a) => a.account_number)),
      }),
    [formAccount, employee_id, claimant_name, claims, accounts],
  )
  const own = picked?.person === person ? picked.account : null
  const account = own ?? suggested
  return {
    formAccount,
    account,
    valid: mayOweClaimantOn(account, formAccount),
    learned: own === null && suggested !== formAccount,
    toSend: own === null && claims === null ? undefined : account,
    pick: (next) => setPicked({ person, account: next }),
  }
}

/**
 * Skuldkonto: the account the company owes the person on. Nothing to choose,
 * and no field, where the utlägg is no debt (an enskild firma owner's).
 */
export function ClaimantLiabilityField({
  liability,
  personName,
  disabled,
  id,
  className,
}: {
  liability: ClaimantLiability
  personName: string
  disabled?: boolean
  id: string
  className?: string
}) {
  const t = useTranslations('inbox_workspace')
  const { accounts } = useAccounts()
  const { catalog } = useBasCatalog()
  const { formAccount, account } = liability
  // The company's own 28xx accounts, and the usual one even before the chart has it.
  const choices = useMemo(() => accounts.filter((a) => isBasShortTermDebtAccount(a.account_number)), [accounts])
  const usual = useMemo(() => catalog.filter((a) => a.account_number === formAccount), [catalog, formAccount])
  if (!isBasShortTermDebtAccount(formAccount)) return null
  return (
    <div className={cn('space-y-1.5', className)}>
      <Label htmlFor={id}>{t('expense_liability_account')}</Label>
      <AccountCombobox
        id={id}
        value={account}
        accounts={choices}
        catalog={usual}
        onChange={liability.pick}
        disabled={disabled}
        selectedName={
          choices.find((a) => a.account_number === account)?.account_name ??
          usual.find((a) => a.account_number === account)?.account_name
        }
      />
      {!liability.valid ? (
        <p className="attn text-xs">{t('expense_liability_account_invalid')}</p>
      ) : (
        liability.learned &&
        personName && (
          <p data-ph-mask="" className="text-xs text-muted-foreground">
            {t('expense_liability_account_learned', { name: personName })}
          </p>
        )
      )}
    </div>
  )
}
