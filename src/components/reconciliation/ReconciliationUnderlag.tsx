'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { PaperClipIcon } from '@/components/icons'
import { QUIET_LINK_CLASS, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { cn, formatDate } from '@/lib/utils'
import { useFormat } from '@/lib/hooks/use-format'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { exceedsHostedUploadLimit, isShrinkableImage, tooLargeMessage } from '@/lib/documents/upload-size'
import { shrinkImageForUpload } from '@/lib/documents/shrink-image'
import { DOCUMENT_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import type { ReconciliationAttachment } from '@/lib/reconciliation/schemas'

/**
 * The underlag of one account's balansdag: the files it was reconciled
 * against (kontoutdrag, engagemangsbesked, reskontralista, inventering).
 * Lists what is attached for the date, attaches more, and lets a member
 * withdraw a wrong file (a stamp, the file stays). Reads and writes the
 * attachments routes under /api/reconciliation/accounts/{key}/attachments.
 */

interface ReconciliationUnderlagProps {
  accountKey: string
  /** The balansdag the files document: the sign-off date in play. */
  throughDate: string
  canWrite?: boolean
}

/** RowFailure key of the attach line (attachments use their own id). */
const UPLOAD_ROW = 'upload'

export function ReconciliationUnderlag({ accountKey, throughDate, canWrite = true }: ReconciliationUnderlagProps) {
  const { formatFileSize } = useFormat()
  const t = useTranslations('reconciliation_underlag')
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const [attachments, setAttachments] = useState<ReconciliationAttachment[] | null>(null)
  // What is attached could not be read: said, never shown as nothing attached.
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  // A failed upload or remove says so where it was pressed (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const inputRef = useRef<HTMLInputElement>(null)
  const base = `/api/reconciliation/accounts/${encodeURIComponent(accountKey)}/attachments`
  const listUrl = `${base}?through_date=${throughDate}`

  // The list of the date shown now, also after an upload begun on another
  // one; only the newest read may land.
  const shownUrl = useRef(listUrl)
  const loadGen = useRef(0)
  const load = useCallback(async () => {
    const gen = ++loadGen.current
    try {
      const res = await fetch(shownUrl.current)
      if (!res.ok) throw new Error(`attachments ${res.status}`)
      const json = await res.json()
      if (gen !== loadGen.current) return
      setAttachments((json.data?.attachments ?? []) as ReconciliationAttachment[])
      setLoadFailed(false)
    } catch {
      if (gen !== loadGen.current) return
      setAttachments(null)
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    shownUrl.current = listUrl
    void load()
  }, [listUrl, load])

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return
    clearRowFailure()
    setBusy('upload')
    // Each file that could not go up, said together under the attach line.
    const failed: string[] = []
    try {
      for (const original of Array.from(files)) {
        // Hosted functions refuse bodies over 4.5 MB before the route runs
        // (no logs, no message); shrink images, refuse the rest with a reason.
        let file = original
        if (exceedsHostedUploadLimit(file.size) && isShrinkableImage(file.type)) {
          file = await shrinkImageForUpload(file)
        }
        if (exceedsHostedUploadLimit(file.size)) {
          failed.push(`${t('too_large_title')}: ${tooLargeMessage(file.size)}`)
          continue
        }
        const form = new FormData()
        form.set('file', file)
        form.set('through_date', throughDate)
        const res = await fetch(base, { method: 'POST', body: form })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) {
          failed.push(`${t('upload_failed')}: ${getUserErrorMessage(json, { statusCode: res.status })}`)
          continue
        }
        toast({ title: t('attached', { name: file.name }) })
      }
      await load()
    } finally {
      if (failed.length > 0) failRow(UPLOAD_ROW, failed.join(' '))
      setBusy(null)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  async function remove(attachment: ReconciliationAttachment) {
    clearRowFailure()
    setBusy(attachment.id)
    try {
      const res = await fetch(`${base}/${attachment.id}`, { method: 'DELETE' })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        failRow(attachment.id, `${t('remove_failed')}: ${getUserErrorMessage(json, { statusCode: res.status })}`)
        return
      }
      toast({ title: t('removed', { name: attachment.file_name }) })
      await load()
    } finally {
      setBusy(null)
    }
  }

  return (
    <section aria-label={t('heading')} className="space-y-1.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t('heading_dated', { date: formatDate(throughDate) })}
        </h3>
        {attachments !== null && attachments.length === 0 && (
          <span className="text-xs text-muted-foreground" title={t('empty')}>
            {t('empty_short')}
          </span>
        )}
        {loadFailed && (
          <span className="text-xs text-muted-foreground">
            {t('load_failed')}{' '}
            <button type="button" onClick={() => void load()} className={QUIET_LINK_CLASS}>
              {tCommon('retry')}
            </button>
          </span>
        )}
        {canWrite && (
          <>
            <input
              ref={inputRef}
              type="file"
              accept={DOCUMENT_UPLOAD_ACCEPT}
              multiple
              className="hidden"
              onChange={(e) => void upload(e.target.files)}
              aria-label={t('attach')}
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy !== null}
              aria-busy={busy === 'upload'}
              className={cn(QUIET_LINK_CLASS, 'inline-flex items-center gap-1')}
            >
              <PaperClipIcon className="h-3 w-3" aria-hidden="true" />
              {t('attach')}
            </button>
          </>
        )}
      </div>
      <RowFailure>{failureFor(UPLOAD_ROW)}</RowFailure>
      {attachments === null || attachments.length === 0 ? null : (
        <ul className="max-w-[560px] divide-y-hairline text-[13px]">
          {attachments.map((a) => (
            <li key={a.id} className="group flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
              <a
                href={`${base}/${a.id}`}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(QUIET_LINK_CLASS, 'min-w-0 flex-1 truncate')}
                data-ph-mask
              >
                {a.file_name}
              </a>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {formatFileSize(a.size_bytes)} · {formatDate(a.uploaded_at)}
              </span>
              {canWrite && (
                <button
                  type="button"
                  onClick={() => void remove(a)}
                  disabled={busy !== null}
                  className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS, 'shrink-0')}
                >
                  {t('remove')}
                </button>
              )}
              <RowFailure className="basis-full">{failureFor(a.id)}</RowFailure>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
