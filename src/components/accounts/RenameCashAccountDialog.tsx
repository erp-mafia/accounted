'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cashAccountLabel } from '@/components/accounts/use-bank-account-actions'
import type { CashAccount } from '@/types'

interface RenameCashAccountDialogProps {
  /** Null keeps the dialog closed. */
  account: Pick<CashAccount, 'id' | 'name' | 'ledger_account'> | null
  onClose: () => void
  /** The lists read again once the name is saved. */
  onRenamed: () => unknown
}

/**
 * Byt namn: the name a bank account goes by in every list and picker. The
 * same write the account's form under Fakturor made (PATCH
 * /api/cash-accounts/[id] with name, owner or admin, bank accounts only);
 * the ledger account and what the account prints on invoices stay as they are.
 */
export function RenameCashAccountDialog(props: RenameCashAccountDialogProps) {
  const { account } = props
  if (!account) return null
  // Keyed by the account: each opening starts from its saved name.
  return <RenameCashAccountBody key={account.id} {...props} account={account} />
}

function RenameCashAccountBody({
  account,
  onClose,
  onRenamed,
}: RenameCashAccountDialogProps & { account: Pick<CashAccount, 'id' | 'name' | 'ledger_account'> }) {
  const t = useTranslations('accounts_v2')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [name, setName] = useState(account.name ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const trimmed = name.trim()
  const canSave = trimmed.length > 0 && trimmed !== (account.name ?? '').trim() && !saving

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setError(getErrorMessage(json, { context: 'settings', statusCode: res.status, locale }))
        return
      }
      await onRenamed()
      toast({
        title: t('renamed_title'),
        description: t('renamed_body', { account: cashAccountLabel(account), name: trimmed }),
      })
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
          <DialogTitle>{t('rename_title')}</DialogTitle>
          <DialogDescription data-ph-mask="">{t('rename_lead', { account: cashAccountLabel(account) })}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <Label htmlFor="rename-cash-account">{t('rename_label')}</Label>
          <Input
            id="rename-cash-account"
            value={name}
            maxLength={100}
            autoComplete="off"
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
          {error && (
            <div className="text-[13px] text-destructive" role="alert">
              {error}
            </div>
          )}
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={!canSave} loading={saving}>
            {t('rename_save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
