'use client'

import { useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { queueAccountRename } from '@/lib/cash-accounts/rename-queue'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'

/**
 * Byt namn på ett bankkonto (the name Konton, the source menu and an invoice's payment details
 * show). Only the name changes: PATCH /api/cash-accounts/[id] with { name }, owner/admin.
 */
export default function RenameAccountDialog({ account, onClose, onRenamed }: {
  account: { id: string; name: string } | null
  onClose: () => void
  onRenamed: () => void
}) {
  const t = useTranslations('accounts_v2')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Each save and each dismissal takes a new number; a save's response only touches this dialog
  // while its number is still the current one.
  const attempt = useRef(0)

  useEffect(() => {
    attempt.current += 1
    setSaving(false)
    if (account) { setName(account.name); setError(null) }
  }, [account])

  const trimmed = name.trim()
  const canSave = Boolean(account) && trimmed.length > 0 && trimmed !== account?.name && !saving

  const save = async () => {
    if (!account || !canSave) return
    const mine = ++attempt.current
    setSaving(true); setError(null)
    try {
      const res = await queueAccountRename(account.id, () => fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      }))
      const body = await res.json().catch(() => null)
      if (res.ok) {
        // A rename that lands after the dialog was dismissed still refreshes the lists.
        void invalidateReferenceData(['ref:cash-accounts'])
        onRenamed()
      }
      if (attempt.current !== mine) return
      if (!res.ok) {
        setError(getErrorMessage(body, { statusCode: res.status, locale: locale === 'en' ? 'en' : 'sv' }))
        return
      }
      onClose()
    } catch (err) {
      if (attempt.current === mine) setError(getErrorMessage(err, { locale: locale === 'en' ? 'en' : 'sv' }))
    } finally {
      if (attempt.current === mine) setSaving(false)
    }
  }

  // Dismissal is always possible, also while a stalled save runs: it retires that save, whose
  // response then never closes or marks a later dialog. The request itself still runs, and a
  // later rename of the same account waits for it (queueAccountRename).
  const dismiss = () => {
    attempt.current += 1
    setSaving(false)
    onClose()
  }

  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!open) dismiss() }}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('rename_title')}</DialogTitle>
          <DialogDescription>{t('rename_description')}</DialogDescription>
        </DialogHeader>
        <form className="space-y-1.5" onSubmit={(e) => { e.preventDefault(); void save() }}>
          <Label htmlFor="rename-account-name">{t('add_fetch_name')}</Label>
          <Input id="rename-account-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus />
          {error && <div className="text-[13px] text-destructive" role="alert">{error}</div>}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={dismiss}>{tCommon('cancel')}</Button>
          <Button onClick={() => void save()} disabled={!canSave} loading={saving}>{tCommon('save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
