'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogFailure, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseLast4 } from '@/components/accounts/parse-last4'
import { cashAccountLabel } from '@/components/accounts/use-bank-account-actions'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import type { CashAccount } from '@/types'

type CardNumbersAccount = Pick<CashAccount, 'id' | 'name' | 'ledger_account' | 'card_last4' | 'is_primary' | 'bank_connection_id' | 'currency'>

interface CardNumbersDialogProps {
  /** Null keeps the dialog closed. */
  account: CardNumbersAccount | null
  onClose: () => void
  /** The lists read again once the numbers are saved. */
  onSaved: () => unknown
}

/**
 * Kortnummer: the cards that pay from an account, by their last four digits
 * (PATCH /api/cash-accounts/[id] with card_last4, owner or admin). A receipt
 * in the Inkorg that shows one of them was paid with the company's card
 * (lib/documents/bank-match/known-cards.ts), and an account no bank row comes
 * in for is named as the paying one (lib/inkorg/payment-accounts.ts), never
 * the primary, one with a bank connection or one in another currency. An empty field takes them away.
 */
export function CardNumbersDialog(props: CardNumbersDialogProps) {
  const { account } = props
  if (!account) return null
  // Keyed by the account: each opening starts from its saved numbers.
  return <CardNumbersBody key={account.id} {...props} account={account} />
}

function CardNumbersBody({ account, onClose, onSaved }: CardNumbersDialogProps & { account: CardNumbersAccount }) {
  const t = useTranslations('accounts_v2')
  const tCard = useTranslations('card_accounts')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const saved = (account.card_last4 ?? []).join(', ')
  const [value, setValue] = useState(saved)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const numbers = parseLast4(value)
  const canSave = numbers !== null && numbers.join(', ') !== saved && !saving

  const save = async () => {
    if (!canSave || numbers === null) return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ card_last4: numbers.length > 0 ? numbers : null }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setError(getErrorMessage(json, { context: 'settings', statusCode: res.status, locale }))
        return
      }
      await onSaved()
      toast({ title: t('card_numbers_saved', { account: cashAccountLabel(account) }) })
      onClose()
    } catch (err) {
      setError(getErrorMessage(err, { context: 'settings', locale }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('card_numbers_title')}</DialogTitle>
          <DialogDescription data-ph-mask="">
            {t('card_numbers_lead', { account: cashAccountLabel(account) })}
            {!account.is_primary && account.bank_connection_id === null && isLedgerCurrency(account.currency) && <> {t('card_numbers_lead_account')}</>}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <Label htmlFor="cash-account-card-numbers">{tCard('last4_label')}</Label>
          <Input
            id="cash-account-card-numbers"
            value={value}
            inputMode="numeric"
            autoComplete="off"
            className="tabular-nums"
            aria-invalid={numbers === null}
            disabled={saving}
            onChange={(e) => setValue(e.target.value.replace(/[^\d,;\s]/g, ''))}
          />
          <div className="text-xs text-muted-foreground">
            {numbers === null ? <span className="text-destructive">{tCard('last4_invalid')}</span> : t('card_numbers_hint')}
          </div>
        </form>
        <DialogFooter>
          {error && <DialogFailure>{error}</DialogFailure>}
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={!canSave} loading={saving}>
            {t('card_numbers_save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
