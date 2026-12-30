'use client'

import { useTranslations, useLocale } from 'next-intl'
import { useEffect, useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import type { ApiKeyRow } from '@/components/settings/useApiKeys'
import { needsSecondStep, secondStepUrl } from '@/lib/auth/second-step'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatAmountInput, parseAmountInput } from '@/lib/money'

/** The highest limit PATCH /api/settings/api-keys/[id] takes. */
export const KEY_LIMIT_MAX = 1_000_000_000

/**
 * The key's limit as the list and the dialog read it: a positive amount, or
 * null for none. The commit check reads a missing or non-positive limit as
 * none too (lib/pending-operations/unattended-limit.ts unattendedCeiling).
 */
export function keyLimitOf(row: Pick<ApiKeyRow, 'unattended_commit_limit'>): number | null {
  const limit = row.unattended_commit_limit == null ? null : Number(row.unattended_commit_limit)
  return limit !== null && Number.isFinite(limit) && limit > 0 ? limit : null
}

/**
 * What the field asks the route to store: an empty field clears the limit
 * (null), an amount above 0 and at most KEY_LIMIT_MAX sets it, and anything
 * else is not saved (`valid: false`).
 */
export function keyLimitFromInput(text: string): { valid: true; limit: number | null } | { valid: false } {
  if (text.trim() === '') return { valid: true, limit: null }
  const limit = parseAmountInput(text)
  // Not finite: a number too large to round comes back as NaN, which JSON
  // would send as null and so remove the limit.
  if (limit === null || !Number.isFinite(limit) || limit <= 0 || limit > KEY_LIMIT_MAX) return { valid: false }
  return { valid: true, limit }
}

/** The field's starting text: whole kronor without öre, otherwise as an amount field writes it. */
function limitInputText(limit: number | null): string {
  if (limit === null) return ''
  return Number.isInteger(limit) ? String(limit) : formatAmountInput(limit)
}

/**
 * The key's unattended commit limit, opened from a connection row: the
 * largest amount the key may post in one entry with no person approving it
 * (lib/pending-operations/unattended-limit.ts). Mount it with
 * `key={keyRow.id}` so the field starts from the row each time it opens.
 * Saving PATCHes `unattended_commit_limit` alone; an empty field sends null,
 * which removes the limit.
 */
export function KeyLimitDialog({
  keyRow,
  name,
  onClose,
  onSaved,
}: {
  keyRow: Pick<ApiKeyRow, 'id' | 'unattended_commit_limit'>
  /** The connection's display name, as the list shows it. */
  name: string
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('settings_api_keys')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const router = useRouter()
  const fieldId = useId()
  const [text, setText] = useState(() => limitInputText(keyLimitOf(keyRow)))
  const [isSaving, setIsSaving] = useState(false)
  const [failure, setFailure] = useDialogFailure()
  // Cancel stays open while saving. A save that finishes after this dialog
  // was closed must not close the one opened after it.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const parsed = keyLimitFromInput(text)

  async function handleSave() {
    setFailure(null)
    if (!parsed.valid || isSaving) return
    setIsSaving(true)
    try {
      const res = await fetch(`/api/settings/api-keys/${keyRow.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unattended_commit_limit: parsed.limit }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        // The code from the authenticator app comes first. The dialog is
        // closed when they come back, so the sentence goes with them.
        if (needsSecondStep(json)) {
          toast({ title: getErrorMessage(json, { locale: errorLocale }) })
          router.push(secondStepUrl())
          return
        }
        // A 404 is the update policy refusing (the key's own company, where
        // it was made, needs an owner or admin, and that can differ from the
        // company that is open) or a key revoked since the list loaded.
        const message =
          res.status === 404
            ? t('toast_limit_not_admin')
            : getErrorMessage(json, { locale: errorLocale, fallback: t('toast_limit_failed') })
        setFailure(message)
        return
      }
      toast({ title: parsed.limit === null ? t('toast_limit_removed') : t('toast_limit_saved') })
      onSaved()
      if (mounted.current) onClose()
    } catch {
      setFailure(t('toast_limit_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('limit_dialog_title')}</DialogTitle>
          {/* data-ph-mask: the name of a key is what a user typed. */}
          <DialogDescription data-ph-mask="">{t('limit_dialog_description', { name })}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor={fieldId}>{t('limit_label')}</Label>
          <Input
            id={fieldId}
            inputMode="decimal"
            autoComplete="off"
            placeholder={t('limit_placeholder')}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleSave()}
            aria-invalid={!parsed.valid}
            aria-describedby={`${fieldId}-help`}
          />
          <p id={`${fieldId}-help`} className={parsed.valid ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>
            {parsed.valid ? t('limit_help') : t('limit_invalid')}
          </p>
        </div>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button onClick={handleSave} disabled={!parsed.valid} loading={isSaving}>
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
