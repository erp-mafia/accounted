'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import type { BulkSelection } from '@/lib/hooks/use-bulk-selection'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import type { Article } from '@/types'
import { NAMED_ARTICLES, removeArticles } from './remove-articles-client'

/** The toast names the articles that were kept: longer than the default, so they can be read. */
const KEPT_TOAST_MS = 10_000

/**
 * The article register's bulk bar: the articles picked are removed in one
 * go, behind one confirm. Those on an invoice are kept (the article page's
 * rule); the toast names them, and they stay picked in the list.
 */
export function RemoveArticlesBar({
  selection,
  articles,
  onRemoved,
}: {
  selection: BulkSelection
  /** The rows the list can pick: the whole filtered register, not only what is on screen. */
  articles: readonly Article[]
  /** Articles are gone: the register is read again. */
  onRemoved: () => Promise<unknown>
}) {
  const t = useTranslations('articles')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [busy, setBusy] = useState(false)
  const count = selection.selectedIds.size

  async function removeSelected() {
    const picked = articles.filter((article) => selection.selectedIds.has(article.id))
    if (picked.length === 0) return
    await confirm(
      {
        title: t('bulk_remove_confirm_title', { count: picked.length }),
        description: t('bulk_remove_confirm_body', { count: picked.length }),
        confirmLabel: t('bulk_remove'),
        cancelLabel: tCommon('cancel'),
        variant: 'destructive',
      },
      async () => {
        setBusy(true)
        try {
          const answer = await removeArticles(picked.map((article) => article.id), locale)
          const removed = answer.removedIds.length
          const lines: string[] = []
          if (answer.inUseIds.length > 0) {
            const kept = new Set(answer.inUseIds)
            const names = picked.filter((article) => kept.has(article.id)).map((article) => article.name)
            const named = names.slice(0, NAMED_ARTICLES).join(', ')
            const more = names.length - NAMED_ARTICLES
            lines.push(
              t('bulk_remove_in_use', {
                count: names.length,
                names: more > 0 ? t('bulk_remove_names_more', { names: named, more }) : named,
              }),
            )
          }
          if (answer.failedIds.length > 0) {
            lines.push([t('bulk_remove_failed', { count: answer.failedIds.length }), answer.failure].filter(Boolean).join(' '))
          }
          toast({
            title: removed > 0 ? t('bulk_removed', { count: removed }) : t('bulk_removed_none'),
            description: lines.length > 0 ? lines.join(' ') : undefined,
            variant: removed === 0 && answer.failedIds.length > 0 ? 'destructive' : 'default',
            duration: lines.length > 0 ? KEPT_TOAST_MS : undefined,
          })
          if (removed > 0) {
            selection.deselect(answer.removedIds)
            await onRemoved()
          }
        } finally {
          setBusy(false)
        }
      },
    )
  }

  return (
    <>
      <BulkSelectionBar
        selection={selection}
        selectableCount={articles.length}
        countLabel={t('bulk_selected', { count })}
        selectAllLabel={t('bulk_select_all', { count: articles.length })}
        clearLabel={t('bulk_clear')}
        busy={busy}
      >
        <Button variant="outline" onClick={() => void removeSelected()} disabled={busy}>
          {t('bulk_remove')}
        </Button>
      </BulkSelectionBar>
      <DestructiveConfirmDialog {...dialogProps} />
    </>
  )
}
