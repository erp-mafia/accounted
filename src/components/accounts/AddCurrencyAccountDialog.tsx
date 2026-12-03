'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { CURRENCIES, type CashAccount } from '@/types'

/**
 * Lägg till betaltjänst eller valutakonto (accounts_v2 > Lägg till konto, and
 * the bank file import's account per currency): an account in one currency
 * with no bank details, such as a PayPal balance in USD. Its transactions
 * come with the service's file, so nothing is printed on invoices and no
 * IBAN or clearing number is asked for. It is the same create path as a bank
 * account typed in by hand (POST /api/cash-accounts): the ledger account is
 * the one typed here (1920-1999) or, left blank, the currency's own 19xx
 * account (1932 EUR, 1933 USD, 1934 GBP) or the next free one
 * (findFreeLedgerAccount).
 */

interface AddCurrencyAccountDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The service the account is for, the start of its name ("PayPal"). */
  service?: string
  /** The currency the account must be in (the import asks for one); the person picks otherwise. */
  fixedCurrency?: string
  /** Called with the new account; the default goes on to the import. */
  onCreated?: (account: CashAccount) => void
}

const DEFAULT_SERVICE = 'PayPal'

export default function AddCurrencyAccountDialog({
  open,
  onOpenChange,
  service = DEFAULT_SERVICE,
  fixedCurrency,
  onCreated,
}: AddCurrencyAccountDialogProps) {
  const t = useTranslations('currency_accounts')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  const router = useRouter()
  const { toast } = useToast()

  const [currency, setCurrency] = useState<string>(fixedCurrency ?? 'USD')
  const [name, setName] = useState(`${service} ${fixedCurrency ?? 'USD'}`)
  const [nameEdited, setNameEdited] = useState(false)
  // Blank: the server picks the ledger account.
  const [ledger, setLedger] = useState('')
  // Every ledger a cash account holds, enabled or not: the (company, ledger)
  // pair is unique.
  const { cashAccounts } = useCashAccounts()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const pickCurrency = (value: string) => {
    setCurrency(value)
    if (!nameEdited) setName(`${service} ${value}`)
  }

  const reset = () => {
    setCurrency(fixedCurrency ?? 'USD')
    setName(`${service} ${fixedCurrency ?? 'USD'}`)
    setNameEdited(false)
    setLedger('')
    setError(null)
  }

  const ledgerHolder = ledger ? cashAccounts.find((account) => account.ledger_account === ledger) : undefined
  // Said once the number is whole; until then the hint names the range.
  const ledgerProblem =
    ledger.length < 4
      ? null
      : !isBankCashAccount({ ledger_account: ledger })
        ? t('ledger_invalid')
        : ledgerHolder
          ? t('ledger_taken', { ledger, name: ledgerHolder.name?.trim() || ledger })
          : null
  const ledgerReady = ledger === '' || (ledger.length === 4 && ledgerProblem === null)

  const canSubmit = name.trim().length > 0 && ledgerReady && !submitting

  const submit = async () => {
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      const res = await fetch('/api/cash-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // No payee: a payment service balance prints nothing on an invoice.
        body: JSON.stringify({
          name: name.trim(),
          currency,
          ...(ledger ? { ledger_account: ledger } : {}),
          invoice_payee: false,
        }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setError(getErrorMessage(body, { statusCode: res.status, locale: locale === 'en' ? 'en' : 'sv' }))
        return
      }
      const account = body.data as CashAccount
      // Every picker (the import's accounts, the chart) sees it at once.
      void invalidateReferenceData(['ref:cash-accounts', 'ref:accounts'])
      toast({ title: t('created_toast', { name: account.name ?? name.trim(), ledger: account.ledger_account }) })
      reset()
      onOpenChange(false)
      if (onCreated) onCreated(account)
      else router.push('/import?mode=bank')
    } catch (err) {
      setError(getErrorMessage(err, { locale: locale === 'en' ? 'en' : 'sv' }))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) reset(); onOpenChange(next) }}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
          <div className="min-w-0 space-y-2">
            <Label htmlFor="currency-account-name">{t('name_label')}</Label>
            <Input
              id="currency-account-name"
              value={name}
              maxLength={100}
              onChange={(e) => { setName(e.target.value); setNameEdited(true) }}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="currency-account-currency">{t('currency_label')}</Label>
            <Select value={currency} onValueChange={pickCurrency} disabled={fixedCurrency !== undefined}>
              <SelectTrigger id="currency-account-currency">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CURRENCIES.map((code) => (
                  <SelectItem key={code} value={code}>{code}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="currency-account-ledger">{t('ledger_label')}</Label>
          <Input
            id="currency-account-ledger"
            value={ledger}
            inputMode="numeric"
            maxLength={4}
            placeholder={t('ledger_placeholder')}
            className="tabular-nums"
            aria-invalid={ledgerProblem !== null}
            aria-describedby="currency-account-ledger-hint"
            onChange={(e) => setLedger(e.target.value.replace(/\D/g, ''))}
          />
          <div id="currency-account-ledger-hint" className="text-xs text-muted-foreground">
            {ledgerProblem ? <span className="text-destructive">{ledgerProblem}</span> : t('ledger_hint')}
          </div>
        </div>

        {error && <div className="text-[13px] text-destructive" role="alert">{error}</div>}

        <DialogFooter>
          <Button variant="ghost" onClick={() => { reset(); onOpenChange(false) }} disabled={submitting}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={submit} disabled={!canSubmit} loading={submitting}>
            {t('submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
