'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { SettingsRow, SettingsSelect } from '@/components/settings/SettingsRows'
import { Switch } from '@/components/ui/switch'
import { useCompany } from '@/contexts/CompanyContext'
import { incrementalWindow } from '@/lib/bank-feed/incremental-window'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useAccounts, useCashAccounts } from '@/lib/reference-data/hooks'
import { ledgerName } from '@/lib/onboarding-books/ledger'
import { cn } from '@/lib/utils'
import { BankAccountSwitchDialog, type AccountSwitchAsk } from './BankAccountSwitchDialog'
import { BankLedgerChangeDialog, type LedgerChangeAsk } from './BankLedgerChangeDialog'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import {
  cardLedgerChoices,
  connectionAccountsOf,
  hasAccountSwitches,
  ledgerChoices,
  ledgersHeldByOtherRows,
  ledgersHeldElsewhere,
  mustStayOn,
  type CashAccountRowLike,
  type ConnectionBankAccount,
} from './ledger-rows'

interface BankAccountLedgerRowsProps {
  connectionId: string
  /** When the connection was last read: decides from which day an account switched on is fetched. */
  lastSyncedAt: string | null
}

/**
 * The bank accounts of one connection, each as its own row under the
 * connection's row with the 19xx account it books on (crm#1387). The account
 * was chosen once, at the first connect, and seven customers asked how to
 * change it: the Open Payments row offered no way at all, and the Enable
 * Banking picker hid it behind the row's menu. Here the account and its
 * ledger account are on the same line, and choosing another one opens the
 * confirmation that says what the change does (BankLedgerChangeDialog).
 * Viewers see the ledger account as a disabled field.
 *
 * Banks hand a credit card to the connection as one more account, so the
 * choices also hold the company card liability accounts, in a group of their
 * own: choosing one books the account as a company card from then on.
 *
 * With several accounts each row also has a switch, so that one of them can
 * be left out without touching the connection. A switched-off account stays
 * in the list, its ledger account locked, to be switched on again. Owner or
 * admin only, as on the server; everyone else sees the switch as it stands.
 */
export function BankAccountLedgerRows({ connectionId, lastSyncedAt }: BankAccountLedgerRowsProps) {
  const t = useTranslations('bank_ledger_change')
  const tSwitch = useTranslations('bank_account_switch')
  const { role } = useCompany()
  const canSwitch = role === 'owner' || role === 'admin'
  const { canWrite } = useCanWrite()
  const { cashAccounts } = useCashAccounts()
  const { accounts: chart } = useAccounts(true)
  const [ask, setAsk] = useState<LedgerChangeAsk | null>(null)
  const [switchAsk, setSwitchAsk] = useState<AccountSwitchAsk | null>(null)

  const rows = cashAccounts as unknown as CashAccountRowLike[]
  const accounts = useMemo(() => connectionAccountsOf(connectionId, rows), [connectionId, rows])
  const heldElsewhere = useMemo(() => ledgersHeldElsewhere(connectionId, rows), [connectionId, rows])
  const heldByOthers = useMemo(() => ledgersHeldByOtherRows(connectionId, rows), [connectionId, rows])
  const chartNames = useMemo(() => Object.fromEntries(chart.map((a) => [a.account_number, a.account_name])), [chart])

  if (accounts.length === 0) return null
  const switches = hasAccountSwitches(accounts)

  const label = (account: ConnectionBankAccount) =>
    [account.name ?? t('account_generic'), account.ibanLast4 ? `••${account.ibanLast4}` : null].filter(Boolean).join(' ')
  // A card ledger the chart lacks is added with the change; until then it is named by what it holds.
  const nameOf = (ledger: string, currency: string) =>
    isCardLedgerAccount(ledger) ? chartNames[ledger] ?? t('card_ledger_name') : ledgerName(ledger, currency, chartNames)
  const ledgerLabel = (ledger: string, currency = 'SEK') => `${ledger} ${nameOf(ledger, currency)}`

  return (
    <>
      {accounts.map((account) => {
        const fallback = (ledger: string) => nameOf(ledger, account.currency)
        const choices = ledgerChoices(account.ledger, chart, heldElsewhere, fallback)
        const cardChoices = cardLedgerChoices(account.ledger, chart, heldByOthers, fallback)
        const option = (choice: { account_number: string; account_name: string }) => (
          <option key={choice.account_number} value={choice.account_number}>
            {`${choice.account_number} ${choice.account_name}`}
          </option>
        )
        return (
          <SettingsRow
            key={account.cashAccountId}
            help={switches ? <><p>{t('row_help')}</p><p className="mt-2">{tSwitch('row_help')}</p></> : t('row_help')}
            label={
              // Indented under the bank's name, past its 28px tile.
              <span className={cn('flex min-w-0 items-center gap-2 pl-10', !account.enabled && 'text-muted-foreground')}>
                <span data-ph-mask="" className="truncate">{account.name ?? t('account_generic')}</span>
                {account.ibanLast4 && <span data-ph-mask="" className="shrink-0 tabular-nums text-muted-foreground">••{account.ibanLast4}</span>}
              </span>
            }
          >
            <SettingsSelect
              value={account.ledger}
              disabled={!canWrite || !account.enabled}
              aria-label={t('select_label', { account: label(account) })}
              onChange={(event) => {
                const toLedger = event.target.value
                if (toLedger && toLedger !== account.ledger) {
                  setAsk({ connectionId, uid: account.uid, label: label(account), toLedger })
                }
              }}
            >
              <optgroup label={t('bank_group')}>{choices.map(option)}</optgroup>
              <optgroup label={t('card_group')}>{cardChoices.map(option)}</optgroup>
            </SettingsSelect>
            {switches && (
              <Switch
                checked={account.enabled}
                disabled={!canSwitch || mustStayOn(account, accounts)}
                aria-label={tSwitch('switch_label', { account: label(account) })}
                onCheckedChange={(enabled) =>
                  setSwitchAsk({
                    connectionId,
                    uid: account.uid,
                    label: label(account),
                    enabled,
                    fetchedFrom: incrementalWindow({ last_synced_at: lastSyncedAt }, Date.now()).fromDate,
                    onInvoices: account.onInvoices,
                  })
                }
              />
            )}
          </SettingsRow>
        )
      })}
      <BankLedgerChangeDialog
        ask={ask}
        ledgerLabel={(ledger) => ledgerLabel(ledger, accounts.find((a) => a.uid === ask?.uid)?.currency)}
        onClose={() => setAsk(null)}
      />
      <BankAccountSwitchDialog ask={switchAsk} onClose={() => setSwitchAsk(null)} />
    </>
  )
}
