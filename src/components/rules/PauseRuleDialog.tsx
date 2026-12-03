'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { PAUSED_REASON_MAX, type RuleRow } from '@/lib/rules/model'
import { counterpartyTitle } from './rule-text'

/**
 * Pausing a rule asks why: one line, required, shown afterwards on the
 * rule's page. The dialog sends the pause itself (PATCH /api/rules/[id] with
 * mode paused and the reason) and says a refusal in place; the caller
 * confirms the outcome and reloads. Used by the rule's page and the rules
 * list alike.
 */
export function PauseRuleDialog({
  open,
  onOpenChange,
  rule,
  onPaused,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  rule: Pick<RuleRow, 'id' | 'counterparty_name'>
  onPaused: () => void | Promise<void>
}) {
  const t = useTranslations('rules')
  const tCommon = useTranslations('common')
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const trimmed = reason.trim()

  // Each opening starts empty: the reason and a refusal go when it closes.
  function close() {
    setReason('')
    setError(null)
    onOpenChange(false)
  }

  async function submit() {
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'paused', paused_reason: trimmed }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || (body as { error?: unknown }).error) {
        setError(getErrorMessage(body, { statusCode: res.status }))
        return
      }
      close()
      await onPaused()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true)
        else if (!busy) close()
      }}
    >
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle data-ph-mask>{t('pause_title', { counterparty: counterpartyTitle(rule.counterparty_name) })}</DialogTitle>
          <DialogDescription>{t('pause_description')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="pause-rule-reason">{t('pause_reason_label')}</Label>
            <Input
              id="pause-rule-reason"
              value={reason}
              maxLength={PAUSED_REASON_MAX}
              placeholder={t('pause_reason_placeholder')}
              onChange={(e) => setReason(e.target.value)}
              aria-invalid={error ? true : undefined}
              autoFocus
              data-ph-mask
            />
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <DialogConsequence>{t('pause_consequence')}</DialogConsequence>
            <Button type="button" variant="ghost" onClick={close} disabled={busy}>
              {tCommon('cancel')}
            </Button>
            <Button type="submit" loading={busy} disabled={!trimmed}>
              {t('pause_confirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
