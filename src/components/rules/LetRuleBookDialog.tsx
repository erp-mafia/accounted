'use client'

import { useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { ruleCategoryAccount, type RuleRow } from '@/lib/rules/model'
import { ruleWayChange } from '@/lib/rules/way'
import { accountLabel, counterpartyTitle } from './rule-text'

/**
 * The yes that lets a rule book on its own (PATCH /api/rules/[id] with mode
 * auto, and the review lifted when the rule was set to always ask), after
 * saying what it will do. The dialog sends it and says a refusal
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
  rule: Pick<RuleRow, 'id' | 'counterparty_name' | 'debit_account' | 'credit_account' | 'mode' | 'always_review'>
  onAllowed: () => void | Promise<void>
}) {
  const t = useTranslations('rules')

  async function allow(): Promise<string | void> {
    let res: Response
    try {
      res = await fetch(`/api/rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ruleWayChange(rule, 'own')),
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
    />
  )
}
