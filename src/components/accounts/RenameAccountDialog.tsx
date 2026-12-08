'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { getErrorMessage } from '@/lib/errors/get-error-message'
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

  useEffect(() => {
    if (account) { setName(account.name); setError(null) }
  }, [account])

  const trimmed = name.trim()
  const canSave = Boolean(account) && trimmed.length > 0 && trimmed !== account?.name && !saving

  const save = async () => {
    if (!account || !canSave) return
    setSaving(true); setError(null)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setError(getErrorMessage(body, { statusCode: res.status, locale: locale === 'en' ? 'en' : 'sv' }))
        return
      }
      void invalidateReferenceData(['ref:cash-accounts'])
      onRenamed()
      onClose()
    } catch (err) {
      setError(getErrorMessage(err, { locale: locale === 'en' ? 'en' : 'sv' }))
    } finally {
      setSaving(false)
    }
  }

  // No dismissal while a save runs: its completion closes this dialog, never a later one.
  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!open && !saving) onClose() }}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('rename_title')}</DialogTitle>
          <DialogDescription>{t('rename_description')}</DialogDescription>
        </DialogHeader>
        <form className="space-y-1.5" onSubmit={(e) => { e.preventDefault(); void save() }}>
          <Label htmlFor="rename-account-name">{t('rename_name')}</Label>
          <Input id="rename-account-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus />
          {error && <div className="text-[13px] text-destructive" role="alert">{error}</div>}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>{tCommon('cancel')}</Button>
          <Button onClick={() => void save()} disabled={!canSave} loading={saving}>{tCommon('save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
