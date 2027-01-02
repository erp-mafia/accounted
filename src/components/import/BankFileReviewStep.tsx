'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { useAccounts, useCashAccounts } from '@/lib/reference-data/hooks'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ArrowLeftIcon } from '@/components/icons'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { currenciesWithoutAccount, needsAccountPerCurrency } from '@/lib/import/bank-file/currency-accounts'
import type { BankFileParseResult, BankFileDuplicateInfo } from '@/lib/import/bank-file/types'
import { fileAccountLabel, type FileAccountMatch } from '@/lib/cash-accounts/file-account'
import AddCurrencyAccountDialog from '@/components/accounts/AddCurrencyAccountDialog'
import BankFilePreviewStep from '@/components/import/BankFilePreviewStep'

/** The select value that opens the new account dialog instead of picking a ledger. */
const NEW_ACCOUNT = 'new'

interface BankAccount {
  account_number: string
  account_name: string
}

export interface BankFileExecuteOptions {
  skip_duplicates: boolean
  auto_categorize: boolean
  settlement_account?: string
  /** Each currency's own ledger, for a file with rows in a currency other than SEK. */
  currency_accounts?: Record<string, string>
}

interface BankFileReviewStepProps {
  parseResult: BankFileParseResult
  duplicateInfo?: BankFileDuplicateInfo | null
  /**
   * The cash account the file's own bank account already is (crm#1204): the
   * only ledgers offered, since execute refuses any other.
   */
  accountMatch?: FileAccountMatch | null
  /**
   * The company card the statement goes to (chosen before the preview, which
   * set the sign): the only account, so no bank account is offered.
   */
  card?: { name: string; ledger_account: string } | null
  cardSignsFlipped?: boolean
  onCardSignsFlippedChange?: (flipped: boolean) => void
  /** Why the last import attempt failed, if it did. */
  error?: string | null
  onExecute: (options: BankFileExecuteOptions) => void
  onBack: () => void
  isLoading: boolean
}

/**
 * The one step between the file and the import: which account the rows go to,
 * what the file holds, and the button that imports it.
 */
export default function BankFileReviewStep({
  parseResult,
  duplicateInfo,
  accountMatch,
  card,
  cardSignsFlipped,
  onCardSignsFlippedChange,
  error,
  onExecute,
  onBack,
  isLoading,
}: BankFileReviewStepProps) {
  const t = useTranslations('transactions')
  const { transactions, stats, issues } = parseResult
  // Advisory: clamp so a stale preview can never produce a negative CTA
  // count. Execute stays authoritative; the copy says rows are skipped
  // automatically rather than promising an exact final number.
  const duplicateCount = Math.min(Math.max(duplicateInfo?.duplicate_count ?? 0, 0), stats.parsed_rows)

  const [selectedAccount, setSelectedAccount] = useState(card?.ledger_account ?? accountMatch?.ledger_account ?? '1930')
  // Active 19xx accounts from the session-cached chart (lib/reference-data):
  // the account select is populated on the first paint. A file whose bank
  // account is already a cash account offers only that account's ledger(s).
  const { accounts } = useAccounts()
  // The bank account's own name ("Avanza depå") before the chart's ("Övriga bankkonton").
  const { cashAccounts } = useCashAccounts({ enabledOnly: true })
  const chartBankAccounts = useMemo<BankAccount[]>(() => {
    const cashName = (ledger: string) =>
      cashAccounts.find((c) => c.ledger_account === ledger && c.kind !== 'card' && c.name)?.name ?? null
    return accounts
      .filter((a) => a.account_number >= '1900' && a.account_number <= '1999')
      .sort((a, b) => a.account_number.localeCompare(b.account_number))
      .map((a) => ({ account_number: a.account_number, account_name: cashName(a.account_number) ?? a.account_name }))
  }, [accounts, cashAccounts])
  const bankAccounts = useMemo<BankAccount[]>(() => {
    if (!accountMatch) return chartBankAccounts
    return accountMatch.ledger_accounts.map((ledger) => ({
      account_number: ledger,
      account_name: chartBankAccounts.find((a) => a.account_number === ledger)?.account_name ?? '',
    }))
  }, [chartBankAccounts, accountMatch])

  // A file with rows in a currency other than SEK (Wise), or a payment
  // service's own download (PayPal, every currency), and no account of its
  // own: each currency it states goes to an account the person picks or
  // creates. Only an account named after the file's service is picked for
  // them, never the primary or the first: that is usually the bank account,
  // and one click would book the service's movements there. Rows that state
  // no currency go to the bank account below.
  const statedCurrencies = useMemo(
    () => [...new Set(transactions.map((tx) => tx.currency?.toUpperCase()).filter((c): c is string => !!c))].sort(),
    [transactions],
  )
  const hasUnstated = transactions.some((tx) => !tx.currency)
  const perCurrency = !card && !accountMatch && statedCurrencies.length > 0
    && (needsAccountPerCurrency(parseResult.format) || statedCurrencies.some((currency) => !isLedgerCurrency(currency)))
  // "PayPal", "Wise": the first word of the format's name.
  const service = parseResult.format_name.split(' ')[0]
  const [currencyPicks, setCurrencyPicks] = useState<Record<string, string>>({})
  // The currency a new account is being created for (AddCurrencyAccountDialog).
  const [newAccountFor, setNewAccountFor] = useState<string | null>(null)
  const currencyTarget = (currency: string): string => {
    if (currencyPicks[currency] !== undefined) return currencyPicks[currency]
    const named = cashAccounts
      .filter((a) => a.kind !== 'card' && a.currency.toUpperCase() === currency)
      .filter((a) => (a.name ?? '').toLowerCase().includes(service.toLowerCase()))
      .sort((a, b) => a.ledger_account.localeCompare(b.ledger_account))
    return named[0]?.ledger_account ?? ''
  }
  const currencyAccounts = perCurrency
    ? Object.fromEntries(statedCurrencies.map((currency) => [currency, currencyTarget(currency)]))
    : undefined
  const missingTarget = perCurrency && currenciesWithoutAccount(transactions, currencyAccounts).length > 0
  // Rows that state no currency count in their account's.
  const unstatedCurrency = card
    ? undefined
    : cashAccounts.find((a) => a.ledger_account === selectedAccount)?.currency
  const matchedAccount = accountMatch
    ? bankAccounts.find((a) => a.account_number === selectedAccount) ?? bankAccounts[0]
    : null
  // Default to 1930 if available, otherwise the first account (once). A
  // matched file starts on its own account instead.
  const defaultedRef = useRef(Boolean(accountMatch) || Boolean(card))
  useEffect(() => {
    if (defaultedRef.current || bankAccounts.length === 0) return
    defaultedRef.current = true
    const has1930 = bankAccounts.some((a) => a.account_number === '1930')
    if (!has1930) setSelectedAccount(bankAccounts[0].account_number)
  }, [bankAccounts])

  return (
    <div className="space-y-6">
      {/* Where the rows go. A card was chosen with the file, so its preview
          says the account beside the sign switch. */}
      {!card && (
        <div className="space-y-4">
          {/* One account per currency the file states */}
          {perCurrency && (
            <div className="space-y-4">
              {statedCurrencies.map((currency) => (
                <div key={currency} className="space-y-2">
                  <Label>{t('import_currency_target_label', { currency })}</Label>
                  <Select
                    value={currencyTarget(currency)}
                    disabled={isLoading}
                    onValueChange={(value) => {
                      if (value === NEW_ACCOUNT) setNewAccountFor(currency)
                      else setCurrencyPicks((picks) => ({ ...picks, [currency]: value }))
                    }}
                  >
                    <SelectTrigger className="w-full sm:w-72">
                      <SelectValue placeholder={t('import_currency_target_placeholder')} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NEW_ACCOUNT}>{t('import_currency_target_new', { currency })}</SelectItem>
                      {chartBankAccounts.map((account) => (
                        <SelectItem key={account.account_number} value={account.account_number}>
                          <span className="font-mono">{account.account_number}</span>
                          {' '}
                          {account.account_name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">{t('import_currency_target_hint')}</p>
              {/* The same create path as the accounts page: no bank details. */}
              <AddCurrencyAccountDialog
                key={newAccountFor ?? ''}
                open={newAccountFor !== null}
                onOpenChange={(open) => { if (!open) setNewAccountFor(null) }}
                service={service}
                fixedCurrency={newAccountFor ?? undefined}
                onCreated={(account) => {
                  setCurrencyPicks((picks) => ({ ...picks, [account.currency.toUpperCase()]: account.ledger_account }))
                  setNewAccountFor(null)
                }}
              />
            </div>
          )}

          {/* Bank account selector */}
          {(!perCurrency || hasUnstated) && bankAccounts.length > 1 && (
            <div className="space-y-2">
              <Label htmlFor="bank-file-account">{t('import_target_label')}</Label>
              <Select value={selectedAccount} onValueChange={setSelectedAccount} disabled={isLoading}>
                <SelectTrigger id="bank-file-account" className="w-full sm:w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {bankAccounts.map((account) => (
                    <SelectItem key={account.account_number} value={account.account_number}>
                      <span className="font-mono">{account.account_number}</span>
                      {' '}
                      {account.account_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* The file's own bank account is already a cash account here */}
          {accountMatch && parseResult.account && matchedAccount && (
            <div className="space-y-1">
              {bankAccounts.length <= 1 && (
                <p className="text-sm font-medium">
                  <span className="font-mono">{matchedAccount.account_number}</span> {matchedAccount.account_name}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {t('import_file_account_matched', {
                  account: fileAccountLabel(parseResult.account),
                  ledger: matchedAccount.account_number,
                })}
              </p>
              <p className="text-xs text-muted-foreground">{t('import_file_account_change_hint')}</p>
            </div>
          )}
        </div>
      )}

      <BankFilePreviewStep
        parseResult={parseResult}
        duplicateInfo={duplicateInfo}
        card={card}
        cardSignsFlipped={cardSignsFlipped}
        onCardSignsFlippedChange={onCardSignsFlippedChange}
        importing={isLoading}
        unstatedCurrency={unstatedCurrency}
      />

      <div className="space-y-2">
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
          <Button variant="outline" onClick={onBack} disabled={isLoading}>
            <ArrowLeftIcon className="h-4 w-4" />
            {t('bank_file_map_back')}
          </Button>
          <Button
            onClick={() => onExecute({
              skip_duplicates: true,
              auto_categorize: false,
              // Always sent, 1930 included: ingest binds the rows to the account
              // named here, and an omitted default imported every row unbound.
              // With an account per currency it takes the rows that state none.
              settlement_account: card ? card.ledger_account : selectedAccount,
              ...(currencyAccounts ? { currency_accounts: currencyAccounts } : {}),
            })}
            loading={isLoading}
            disabled={missingTarget || transactions.length === 0 || issues.some((i) => i.severity === 'error')}
          >
            {isLoading
              ? t('bank_file_confirm_importing')
              : card
                ? t('import_card_submit', { count: stats.parsed_rows - duplicateCount, card: card.name, ledger: card.ledger_account })
                : t('bank_file_confirm_submit', { count: stats.parsed_rows - duplicateCount })}
          </Button>
        </div>
        <RowFailure className="sm:text-right">{error}</RowFailure>
      </div>
    </div>
  )
}
