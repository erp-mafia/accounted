'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { useAccounts, useCashAccounts } from '@/lib/reference-data/hooks'
import { useBasCatalog } from '@/lib/hooks/use-bas-catalog'
import { isBasShortTermDebtAccount } from '@/lib/bookkeeping/result-account-ranges'
import { isCardCashAccount } from '@/lib/cash-accounts/card-ledger'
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
  /** Whether the claim can be booked on it: false while the earlier claims, or the company cards, are being read. */
  valid: boolean
  /** It was filled in from the person's latest claim and is not the usual one of their kind. */
  learned: boolean
  /** The earlier claims could not be read and nothing is picked: the person is asked to check the account. */
  unread: boolean
  pick: (account: string) => void
  /** Forget the pick: the next utlägg starts from the person's latest claim again. */
  reset: () => void
}

/**
 * The account a person is owed on for this utlägg, filled in by the rule the
 * server books by (claimantLiabilityAccount). A pick belongs to the person it
 * was made for: with another person in the form it starts over. A typed name
 * is another person only once it is one with earlier claims: a name filled in
 * or spelled right after the pick keeps it. `claims` is
 * undefined while they are being read and null when that failed; the field then
 * keeps to `earlierClaims`, the rows of the reading before, if there was one.
 * What the field holds is what the form shows in its verifikat and sends.
 */
export function useClaimantLiability(input: {
  formAccount: string
  claimant: { employee_id: string | null; claimant_name: string }
  claims: readonly LiabilityHistoryRow[] | null | undefined
  earlierClaims?: readonly LiabilityHistoryRow[]
}): ClaimantLiability {
  const { formAccount, claims } = input
  const rows = claims ?? input.earlierClaims
  const { employee_id, claimant_name } = input.claimant
  const { accounts } = useAccounts()
  const { cards, isLoading: cardsLoading } = useCardLedgers()
  const [picked, setPicked] = useState<{ person: string; typedName: boolean; account: string } | null>(null)
  const person = expenseClaimantKey({ employee_id, claimant_name })
  const suggested = useMemo(
    () =>
      claimantLiabilityAccount({
        formAccount,
        claimant: { employee_id, claimant_name },
        claims: rows ?? [],
        chart: new Set(accounts.map((a) => a.account_number)),
        cards,
      }),
    [formAccount, employee_id, claimant_name, rows, accounts, cards],
  )
  const samePerson =
    picked?.person === person ||
    (picked?.typedName === true && employee_id === null && !(rows ?? []).some((claim) => personOfClaim(claim) === person))
  const own = picked && samePerson ? picked.account : null
  const account = own ?? suggested
  return {
    formAccount,
    account,
    valid: claims !== undefined && canBeOwedOn(account, formAccount, cards) && (account === formAccount || !cardsLoading),
    learned: own === null && suggested !== formAccount,
    unread: own === null && claims === null,
    pick: (next) => setPicked({ person, typedName: employee_id === null, account: next }),
    reset: () => setPicked(null),
  }
}

const personOfClaim = (claim: LiabilityHistoryRow) =>
  expenseClaimantKey({ employee_id: claim.employee_id ?? null, claimant_name: claim.claimant_name ?? '' })

/** What the server books a claim on (planExpenseClaim): the usual account, or another that may hold the debt and is no company card's. */
const canBeOwedOn = (account: string, formAccount: string, cards: ReadonlySet<string>) =>
  account === formAccount || (mayOweClaimantOn(account, formAccount) && !cards.has(account))

/** The accounts the company's cards book on: the debt there is the card issuer's, never a person's. */
function useCardLedgers(): { cards: ReadonlySet<string>; isLoading: boolean } {
  const { cashAccounts, isLoading } = useCashAccounts()
  const cards = useMemo(() => new Set(cashAccounts.filter(isCardCashAccount).map((a) => a.ledger_account)), [cashAccounts])
  return { cards, isLoading }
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
  const { cards } = useCardLedgers()
  // The company's own 28xx accounts but its cards', and the usual one even before the chart has it.
  const choices = useMemo(
    () => accounts.filter((a) => canBeOwedOn(a.account_number, formAccount, cards)),
    [accounts, cards, formAccount],
  )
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
      {!canBeOwedOn(account, formAccount, cards) ? (
        <p className="attn text-xs">{t('expense_liability_account_invalid')}</p>
      ) : liability.unread ? (
        <p className="attn text-xs">{t('expense_liability_account_unread')}</p>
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
