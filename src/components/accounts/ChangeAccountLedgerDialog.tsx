'use client'

import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LedgerChangeFacts } from '@/components/bank-feed/LedgerChangeFacts'
import { useLedgerChangeDone } from '@/components/bank-feed/use-ledger-change-done'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { changeAccountLedger, LedgerChangeError, type CashAccountLedgerMove } from '@/lib/cash-accounts/ledger-change-client'

export interface LedgerChangeAccountRow {
  id: string
  label: string
  ledger: string
}

interface ChangeAccountLedgerDialogProps {
  /** Null keeps the dialog closed. */
  account: LedgerChangeAccountRow | null
  onClose: () => void
  /** The list reads again: after the change, and after the rows were linked. */
  onChanged: () => unknown
  /**
   * The numbers the account may book on, and the line under the field that
   * says so. Default: a bank account, 1920-1999.
   */
  range?: { allows: (ledger: string) => boolean; hint: string }
  /** The door that previews and makes the change. Default: the account's own (PATCH /api/cash-accounts/[id]/ledger). */
  change?: (ledger: string, options: { dryRun: boolean }) => Promise<CashAccountLedgerMove[]>
}

/**
 * Byt bokföringskonto for an account no bank connection holds (a payment
 * service, a currency account, statement files). A synced account has the
 * same change on its connection's row (BankLedgerChangeDialog). Once the
 * number is whole the server's dry run says what would move, or why not, and
 * only then can it be confirmed.
 */
export default function ChangeAccountLedgerDialog(props: ChangeAccountLedgerDialogProps) {
  const { account } = props
  if (!account) return null
  // Keyed by the account: each opening starts blank.
  return <ChangeAccountLedgerBody key={account.id} {...props} account={account} />
}

function ChangeAccountLedgerBody({ account, onClose, onChanged, range, change }: ChangeAccountLedgerDialogProps & { account: LedgerChangeAccountRow }) {
  const t = useTranslations('bank_ledger_change')
  const allows = range?.allows ?? ((value: string) => isBankCashAccount({ ledger_account: value }))
  const rangeHint = range?.hint ?? t('ledger_range')
  const send = change ?? ((value: string, options: { dryRun: boolean }) => changeAccountLedger(account.id, value, options))
  const tCommon = useTranslations('common')
  const ledgerChangeDone = useLedgerChangeDone()
  const [ledger, setLedger] = useState('')
  const [move, setMove] = useState<CashAccountLedgerMove | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // A slow answer for a number since edited is dropped.
  const asked = useRef(0)

  const reason = (err: unknown) => (err instanceof LedgerChangeError && err.reason) || t('refused_fallback')

  const pick = async (value: string) => {
    const ask = ++asked.current
    setLedger(value)
    setMove(null)
    setError(null)
    if (value.length < 4 || value === account.ledger) return
    if (!allows(value)) {
      setError(rangeHint)
      return
    }
    try {
      const moves = await send(value, { dryRun: true })
      if (ask === asked.current) setMove(moves[0] ?? null)
    } catch (err) {
      if (ask === asked.current) setError(reason(err))
    }
  }

  const confirm = async () => {
    setSaving(true)
    let moves: CashAccountLedgerMove[]
    try {
      moves = await send(ledger, { dryRun: false })
    } catch (err) {
      // Something changed since the preview: say why instead of the old outcome.
      setMove(null)
      setError(reason(err))
      setSaving(false)
      return
    }
    void onChanged()
    onClose()
    void ledgerChangeDone(moves).then(onChanged)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('change_title')}</DialogTitle>
          <DialogDescription data-ph-mask="">{t('change_lead', { account: account.label, from: account.ledger })}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="change-account-ledger">{t('change_label')}</Label>
          <Input
            id="change-account-ledger"
            value={ledger}
            inputMode="numeric"
            maxLength={4}
            className="tabular-nums"
            disabled={saving}
            aria-invalid={error !== null}
            aria-describedby="change-account-ledger-hint"
            onChange={(e) => void pick(e.target.value.replace(/\D/g, ''))}
          />
          <div id="change-account-ledger-hint" className="text-xs text-muted-foreground" aria-live="polite">
            {error ? <span className="text-destructive">{error}</span> : rangeHint}
          </div>
        </div>
        {move && <LedgerChangeFacts move={move} toLedger={move.to_ledger} />}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void confirm()} disabled={!move} loading={saving}>
            {move ? t('action', { to: move.to_ledger }) : t('change_title')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
