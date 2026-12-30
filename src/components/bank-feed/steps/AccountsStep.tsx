'use client'

import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { AttnLine } from '@/components/ui/attn-line'
import { DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { useAccounts, useCashAccounts } from '@/lib/reference-data/hooks'
import { ledgerName } from '@/lib/onboarding-books/ledger'
import { cn } from '@/lib/utils'
import { accountDisplayName, cardOptionsFor, chosenLedger, isPrivateAccount, ledgerLabel, ledgerLocked, ledgerOptionsFor, selectionBlocker, type ChartBankAccount } from '../account-selection'
import type { FlowAction, FlowState } from '../connect-flow-reducer'
import { useMayMakeCards } from '../use-may-make-cards'

const ledgerItem = (option: ChartBankAccount) => (
  <SelectItem key={option.account_number} value={option.account_number}>
    <span className="tabular-nums">{option.account_number}</span> {option.account_name}
  </SelectItem>
)

interface AccountsStepProps {
  state: FlowState
  dispatch: (action: FlowAction) => void
  onActivate: () => void
  closeButton: React.ReactNode
}

/**
 * Step 3, Konton: the bank's accounts as hairline rows. Company accounts
 * come ticked, private ones unticked with a muted note (the consent view
 * carries no balances; they arrive with the first sync). An
 * account the company booked before keeps its ledger account ("Samma som
 * förut: 1930 Företagskonto"); a new one gets the 19xx picker with the
 * server's suggestion preselected. Aktivera kopplingen runs the first sync.
 *
 * Banks list a credit card as one more account, so an owner or admin also
 * gets the company card liability accounts, in a group of their own as on
 * the account's row afterwards (BankAccountLedgerRows). Choosing one makes
 * the account a company card, and the line under it says what that means.
 */
export function AccountsStep({ state, dispatch, onActivate, closeButton }: AccountsStepProps) {
  const t = useTranslations('bank_connect')
  const tLedger = useTranslations('bank_ledger_change')
  const mayMakeCards = useMayMakeCards()
  const { accounts: chart } = useAccounts(true)
  const { cashAccounts } = useCashAccounts()
  const chartNames = useMemo(() => Object.fromEntries(chart.map((a) => [a.account_number, a.account_name])), [chart])
  const held = useMemo(() => new Set(cashAccounts.map((a) => a.ledger_account)), [cashAccounts])
  const blocker = selectionBlocker(state.accounts, state.selection)

  // The bank signed but listed no account: say so, and leave only Avbryt,
  // which ends the consent. An empty list under Välj minst ett konto was a dead end.
  if (blocker === 'no_accounts') {
    return (
      <div className="space-y-4">
        <AttnLine>{t('no_accounts')}</AttnLine>
        <DialogFooter>{closeButton}</DialogFooter>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <p className="text-[13px] leading-relaxed text-muted-foreground">{t('accounts_intro')}</p>

      <ul className="divide-y-hairline border-y-hairline">
        {state.accounts.map((account) => {
          const choice = state.selection[account.uid]
          const enabled = Boolean(choice?.enabled)
          const privateAccount = isPrivateAccount(account)
          const name = accountDisplayName(account, t('account_generic'))
          // A card ledger the chart lacks is added with the save; until then it is named by what it holds.
          const fallbackName = (ledger: string) => (isCardLedgerAccount(ledger) ? tLedger('card_ledger_name') : ledgerName(ledger, account.currency, chartNames))
          const cardOptions = mayMakeCards ? cardOptionsFor(account.uid, chart, state.selection, held, fallbackName) : []
          const bankItems = ledgerOptionsFor(account.uid, chart, state.selection, fallbackName).map(ledgerItem)
          const id = `bank-connect-account-${account.uid}`
          return (
            <li key={account.uid} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 py-3">
              <Checkbox id={id} checked={enabled} onCheckedChange={() => dispatch({ type: 'account_toggled', uid: account.uid })} disabled={state.activating} />
              <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                <span className={cn('block truncate text-[13px]', enabled ? 'text-foreground' : 'text-muted-foreground')}>{name}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {privateAccount ? t('account_private') : [account.iban ?? account.bban, account.currency !== 'SEK' ? account.currency : null].filter(Boolean).join(', ')}
                </span>
              </label>
              {enabled && (
                // The locked ledger line is a sentence: it takes its own line under
                // the account rather than squeezing the name into "Företa...". The
                // picker is compact and stays at the right from sm up.
                <div className={ledgerLocked(account) && choice?.ledger ? 'basis-full pl-8' : 'basis-full pl-8 sm:basis-auto sm:pl-0'}>
                  {ledgerLocked(account) && choice?.ledger ? (
                    <span className="text-xs text-muted-foreground">{t('ledger_same', { ledger: ledgerLabel(choice.ledger, chart, fallbackName) })}</span>
                  ) : (
                    <Select value={chosenLedger(choice) ?? undefined} onValueChange={(ledger) => dispatch({ type: 'ledger_set', uid: account.uid, ledger })} disabled={state.activating}>
                      <SelectTrigger aria-label={t('ledger_label', { name })} className="h-8 w-[220px] text-[13px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {cardOptions.length === 0 ? bankItems : (
                          <>
                            <SelectGroup>
                              <SelectLabel>{tLedger('bank_group')}</SelectLabel>
                              {bankItems}
                            </SelectGroup>
                            <SelectGroup>
                              <SelectLabel>{tLedger('card_group')}</SelectLabel>
                              {cardOptions.map(ledgerItem)}
                            </SelectGroup>
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              )}
              {enabled && choice?.card && (
                <p className="basis-full pl-8 text-xs text-muted-foreground">{tLedger('becomes_card', { to: ledgerLabel(choice.card, chart, fallbackName) })}</p>
              )}
            </li>
          )
        })}
      </ul>

      {state.activateError ? (
        <AttnLine>{state.activateError}</AttnLine>
      ) : state.activating ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t('activating')}
        </p>
      ) : blocker ? (
        <p className="text-xs text-muted-foreground">{t(blocker === 'none_enabled' ? 'no_account_enabled' : 'ledger_missing')}</p>
      ) : null}

      <DialogFooter>
        {closeButton}
        <Button onClick={onActivate} loading={state.activating} disabled={blocker !== null}>
          {t('activate')}
        </Button>
      </DialogFooter>
    </div>
  )
}
