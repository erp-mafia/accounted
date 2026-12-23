'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { removeInboxItems } from '@/components/inkorg/remove-items-client'
import { useUndoRemoval } from '@/components/inkorg/use-undo-removal'
import { removalUndoSentence, summariseRemovals } from '@/lib/inkorg/remove-items'
import { removalCanBePutBack } from '@/lib/documents/inbox-item-state'
import type { InkorgItem } from '@/lib/inkorg/items'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { toBookAmountLabel, type ToBookRow } from '@/lib/bookkeeping/to-book'
import { formatDate } from '@/lib/utils'

export interface RowActions {
  /** Ignore a bank row (Bankrader's door), confirmed up front, with Ångra. */
  ignore: (row: ToBookRow) => Promise<void>
  /** A letter the inflow sorter made a task: Klar, with Ångra. Answers why it failed, null when done. */
  markHandled: (inboxItemId: string, name: string) => Promise<string | null>
  /** A letter the sorter mis-sorted: back in Inkommande as the person's own decision. Answers why it failed. */
  returnToInbox: (inboxItemId: string, name: string) => Promise<string | null>
  /**
   * A letter kept in Dokument and out of the Inkorg: the removal Inkommande
   * makes for a letter it files (file_letter), with Ångra where it can be put
   * back, confirmed up front where it cannot (that confirm says its own failure).
   * Answers why a direct filing failed, null otherwise.
   */
  fileToDocuments: (item: InkorgItem, name: string) => Promise<string | null>
  /** The confirm the actions above open. */
  confirmDialog: React.ReactNode
}

/**
 * A row's ways off the list that are not its decision: ignore a bank row,
 * and a letter's Klar, "Lägg i Inkommande" and "Spara i Dokument". Each goes
 * through the door its own page uses (Bankrader, the inflow sorter's routes,
 * Inkommande's removal); `refreshBankRows`
 * and `refreshDocuments` read the list's sources again afterwards, with the
 * menu's counts.
 */
export function useRowActions({
  refreshBankRows,
  refreshDocuments,
}: {
  refreshBankRows: () => Promise<unknown>
  refreshDocuments: () => Promise<unknown>
}): RowActions {
  const t = useTranslations('att_gora_list')
  const tInbox = useTranslations('decision_inbox')
  const tInkorg = useTranslations('inkorg')
  const tList = useTranslations('to_book_list')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()

  async function ignore(row: ToBookRow) {
    const id = row.transactionId
    if (!id) return
    await confirm(
      {
        title: t('ignore_title'),
        description: t('ignore_body', { name: row.name || tList('unnamed'), amount: toBookAmountLabel(row), date: row.date ? formatDate(row.date) : '' }),
        confirmLabel: t('ignore'),
        variant: 'warning',
      },
      async () => {
        const res = await fetch(`/api/transactions/${id}/ignore`, { method: 'POST' })
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null
        if (!res.ok || body?.error) {
          return [t('ignore_failed'), body ? getErrorMessage(body, { locale, statusCode: res.status, context: 'transaction' }) : null].filter(Boolean).join(': ')
        }
        void refreshBankRows()
        toast({
          title: t('ignored'),
          description: row.name || undefined,
          action: (
            <ToastAction altText={t('undo')} onClick={() => void unignore(id)}>
              {t('undo')}
            </ToastAction>
          ),
        })
      },
    )
  }

  async function unignore(id: string) {
    const res = await fetch(`/api/transactions/${id}/ignore`, { method: 'DELETE' }).catch((error: unknown) => {
      console.error('[decision-inbox] unignore failed', error)
      return null
    })
    if (!res?.ok) {
      toast({ title: t('unignore_failed'), variant: 'destructive' })
      return
    }
    void refreshBankRows()
  }

  /** Marks it handled or not; answers why it failed, null when done. */
  async function setHandled(inboxItemId: string, handled: boolean): Promise<string | null> {
    const res = await fetch(`/api/inkorg/items/${inboxItemId}/handled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handled }),
    }).catch((error: unknown) => {
      console.error('[decision-inbox] handled failed', error)
      return null
    })
    if (!res?.ok) {
      const body = res ? ((await res.json().catch(() => null)) as { error?: unknown } | null) : null
      const title = handled ? t('klar_failed') : t('unklar_failed')
      return body && res ? `${title}: ${getErrorMessage(body, { locale, statusCode: res.status })}` : title
    }
    await refreshDocuments()
    return null
  }

  // The stage's own answers return their failure, said under the answers
  // (TaskStage, RowFailure); an undo pressed in a toast says its failure in one.
  async function markHandled(inboxItemId: string, name: string): Promise<string | null> {
    const failed = await setHandled(inboxItemId, true)
    if (failed) return failed
    toast({
      title: t('klar_done'),
      description: name || undefined,
      action: (
        <ToastAction
          altText={t('undo')}
          onClick={() =>
            void setHandled(inboxItemId, false).then((failed) => {
              if (failed) toast({ title: failed, variant: 'destructive' })
            })
          }
        >
          {t('undo')}
        </ToastAction>
      ),
    })
    return null
  }

  async function returnToInbox(inboxItemId: string, name: string): Promise<string | null> {
    const res = await fetch(`/api/inkorg/items/${inboxItemId}/return`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'task' }),
    }).catch((error: unknown) => {
      console.error('[decision-inbox] return to inbox failed', error)
      return null
    })
    if (!res?.ok) {
      const body = res ? ((await res.json().catch(() => null)) as { error?: unknown } | null) : null
      return body && res ? `${t('to_inbox_failed')}: ${getErrorMessage(body, { locale, statusCode: res.status })}` : t('to_inbox_failed')
    }
    await refreshDocuments()
    toast({ title: t('to_inbox_done'), description: name || undefined })
    return null
  }

  const undoRemoval = useUndoRemoval(async () => {
    await refreshDocuments()
  })

  async function fileToDocuments(item: InkorgItem, name: string): Promise<string | null> {
    const putBack = removalCanBePutBack(item)
    const file = async (): Promise<string | null> => {
      const answer = await removeInboxItems([item.id], locale === 'en' ? 'en' : 'sv')
      const summary = summariseRemovals(answer.results, locale === 'en' ? 'en' : 'sv')
      if (summary.removedIds.length === 0) {
        const reason = [...summary.refused.map((r) => r.message), answer.failure].filter(Boolean).join(' ')
        return reason ? `${tInbox('file_failed')}: ${reason}` : tInbox('file_failed')
      }
      await refreshDocuments()
      toast({ title: tInbox('filed'), description: name || undefined, action: putBack ? undoRemoval([item.id]) : undefined })
      return null
    }
    if (putBack) return file()
    // Not to be put back: said before, as Inkommande's own removal says it.
    const undo = removalUndoSentence(1, 0)
    await confirm(
      {
        title: tInkorg('bulk_drop_confirm_title', { count: 1 }),
        description: tInkorg(undo.key, undo.values),
        confirmLabel: tInbox('file'),
        variant: 'warning',
      },
      file,
    )
    return null
  }

  return { ignore, markHandled, returnToInbox, fileToDocuments, confirmDialog: <DestructiveConfirmDialog {...dialogProps} /> }
}
