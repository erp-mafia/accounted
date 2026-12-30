'use client'

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { amountLimitOf, type AutopilotAmountLimit } from '@/lib/rules/autopilot-gate'
import { ruleCategoryAccount, type RuleRow } from '@/lib/rules/model'
import { ruleWayChange } from '@/lib/rules/way'
import { AmountLimitSelect } from './AmountLimitSelect'
import { accountLabel, counterpartyTitle } from './rule-text'

/**
 * The yes that lets a rule book on its own (PATCH /api/rules/[id] with mode
 * auto, and the review lifted when the rule was set to always ask), after
 * saying what it will do and how far an amount may differ before the rule
 * waits for a person. The dialog sends it and says a refusal
 * in place; the caller confirms the outcome and reloads. Used by the rules
 * list, the rule's page and Att godkänna alike.
 */
export function LetRuleBookDialog({
  open,
  onOpenChange,
  rule,
  onAllowed,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  rule: Pick<RuleRow, 'id' | 'counterparty_name' | 'debit_account' | 'credit_account' | 'mode' | 'always_review' | 'auto_amount_limit'>
  onAllowed: () => void | Promise<void>
}) {
  const t = useTranslations('rules')
  const labelId = useId()
  // Null until picked: the rule's own limit then, also when another rule is let next.
  const [picked, setPicked] = useState<{ ruleId: string; limit: AutopilotAmountLimit } | null>(null)
  const current = amountLimitOf(rule)
  const limit = picked?.ruleId === rule.id ? picked.limit : current

  async function allow(): Promise<string | void> {
    let res: Response
    try {
      res = await fetch(`/api/rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...ruleWayChange(rule, 'own'), ...(limit !== current ? { auto_amount_limit: limit } : {}) }),
      })
    } catch {
      // No answer from the server: said in the dialog, which stays open for another press.
      return t('toast_failed')
    }
    const body = await res.json().catch(() => ({}))
    if (!res.ok || (body as { error?: unknown }).error) return getErrorMessage(body, { statusCode: res.status })
    await onAllowed()
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('auto_confirm_title')}
      description={t('auto_confirm_body', {
        counterparty: counterpartyTitle(rule.counterparty_name),
        account: accountLabel(ruleCategoryAccount(rule)),
      })}
      confirmLabel={t('auto_turn_on')}
      onConfirm={allow}
    >
      <div className="space-y-1.5">
        <p id={labelId} className="text-xs font-medium text-muted-foreground">
          {t('limit_label')}
        </p>
        <AmountLimitSelect value={limit} onChange={(next) => setPicked({ ruleId: rule.id, limit: next })} labelledBy={labelId} />
      </div>
    </ConfirmDialog>
  )
}
