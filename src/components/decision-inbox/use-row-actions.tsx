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
  /** A letter the inflow sorter made a task: Klar, with Ångra. */
  markHandled: (inboxItemId: string, name: string) => Promise<void>
  /** A letter the sorter mis-sorted: back in Inkommande as the person's own decision. */
  returnToInbox: (inboxItemId: string, name: string) => Promise<void>
  /**
   * A letter kept in Dokument and out of the Inkorg: the removal Inkommande
   * makes for a letter it files (file_letter), with Ångra where it can be put
   * back, confirmed up front where it cannot.
   */
  fileToDocuments: (item: InkorgItem, name: string) => Promise<void>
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
          toast({
            title: t('ignore_failed'),
            description: body ? getErrorMessage(body, { locale, statusCode: res.status, context: 'transaction' }) : undefined,
            variant: 'destructive',
          })
          return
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

  async function setHandled(inboxItemId: string, handled: boolean): Promise<boolean> {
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
      toast({
        title: handled ? t('klar_failed') : t('unklar_failed'),
        description: body && res ? getErrorMessage(body, { locale, statusCode: res.status }) : undefined,
        variant: 'destructive',
      })
      return false
    }
    await refreshDocuments()
    return true
  }

  async function markHandled(inboxItemId: string, name: string) {
    if (!(await setHandled(inboxItemId, true))) return
    toast({
      title: t('klar_done'),
      description: name || undefined,
      action: (
        <ToastAction altText={t('undo')} onClick={() => void setHandled(inboxItemId, false)}>
          {t('undo')}
        </ToastAction>
      ),
    })
  }

  async function returnToInbox(inboxItemId: string, name: string) {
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
      toast({
        title: t('to_inbox_failed'),
        description: body && res ? getErrorMessage(body, { locale, statusCode: res.status }) : undefined,
        variant: 'destructive',
      })
      return
    }
    await refreshDocuments()
    toast({ title: t('to_inbox_done'), description: name || undefined })
  }

  const undoRemoval = useUndoRemoval(async () => {
    await refreshDocuments()
  })

  async function fileToDocuments(item: InkorgItem, name: string) {
    const putBack = removalCanBePutBack(item)
    const file = async () => {
      const answer = await removeInboxItems([item.id], locale === 'en' ? 'en' : 'sv')
      const summary = summariseRemovals(answer.results, locale === 'en' ? 'en' : 'sv')
      if (summary.removedIds.length === 0) {
        const reason = [...summary.refused.map((r) => r.message), answer.failure].filter(Boolean).join(' ')
        toast({ title: tInbox('file_failed'), description: reason || undefined, variant: 'destructive' })
        return
      }
      await refreshDocuments()
      toast({ title: tInbox('filed'), description: name || undefined, action: putBack ? undoRemoval([item.id]) : undefined })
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
  }

  return { ignore, markHandled, returnToInbox, fileToDocuments, confirmDialog: <DestructiveConfirmDialog {...dialogProps} /> }
}
