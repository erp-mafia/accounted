'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowUpTrayIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { INBOX_UPLOAD_WITH_MAIL_ACCEPT, isSavedMailFile } from '@/lib/documents/upload-types'
import { formatMegabytes, INBOX_MAX_UPLOAD_BYTES } from '@/lib/documents/upload-size'
import { uploadAnswer, type UploadedFile } from '@/lib/inkorg/upload-answer'
import { formatDateLong } from '@/lib/utils'
import { uploadSavedMail, uploadToInbox, type UploadOutcome } from './attach-underlag'

/**
 * Ladda upp, the page's primary action in the top bar: files chosen here
 * (or dropped on the page, which sends them over the same `upload`)
 * land in the Inkorg as uploads, one at a time over the inbox's own upload
 * (uploadToInbox, the calls the Underlag workspace makes), and show up under
 * Behöver dig once they are read. Nothing is matched to a purchase here:
 * a file for a purchase is dropped on that purchase under Saknar underlag.
 * The toast names the file and opens it where it is (Visa). A file the
 * company already had is not filed again: it joins the item that came in
 * first, and the toast says when that one came in and where it is now, on its
 * verifikat, in the Inkorg or in Dokument, and opens it there (PH 225).
 *
 * A saved mail (.eml) goes up too, and is filed as the mail it is: its
 * attachments and its body when that is the receipt (uploadSavedMail). One
 * that holds nothing to file is answered with the words a mailed one gets.
 *
 * A large selection outruns the inbox's per-minute upload limit: the file
 * that meets it waits for the limit to reset and is sent again, and the
 * button says it is waiting. A file still refused after waiting stops the
 * rest, with one message saying how many were not uploaded and why. The
 * page shows one toast at a time, so that message is the last one shown.
 */
export function UploadButton({ upload }: { upload: InboxUpload }) {
  const t = useTranslations('inkorg')
  const { input, pick, progress, label } = upload
  return (
    <>
      {input}
      <Button onClick={pick} loading={progress !== null}>
        {progress === null && <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />}
        {label ?? t('action_upload')}
      </Button>
    </>
  )
}

/**
 * The upload behind the button, without the button: the hidden file input to
 * render, `pick` to open it (from a click, so the browser allows the file
 * dialog), `upload` to send files that came another way (a drop on the
 * Inkorg page), and what a button says while files go up (`label`, null at
 * rest). One hook per page, so a drop and the button share one queue.
 * The shell's "Ladda upp underlag" (the Att göra and Dokument areas, the
 * rail's plus) uses it from any page, so an upload there is this same upload.
 */
export function useInboxUpload(onUploaded: () => Promise<void>) {
  const t = useTranslations('inkorg')
  // The waiting and stopped wording is the Underlag workspace's, so both uploads say it alike.
  const tUpload = useTranslations('inbox_workspace')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const router = useRouter()
  const { toast } = useToast()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [waitSec, setWaitSec] = useState<number | null>(null)

  /**
   * Sends the files; resolves to how many went in (a duplicate counts) and how many did not.
   * `choose` reads them first and says which go up: the queue is taken while it reads.
   */
  async function upload(picked: File[], choose?: (picked: File[]) => Promise<File[]>): Promise<{ sent: number; failed: number }> {
    if (picked.length === 0 || progress) return { sent: 0, failed: 0 }
    setProgress({ done: 0, total: picked.length })
    const failures: Extract<UploadOutcome, { ok: false }>[] = []
    // Every file that went in, a new one or one the company already had, with where it is now.
    const landed: UploadedFile[] = []
    // Saved mails that held nothing the inbox takes, that held only what the company had, and their parts past a mail's caps.
    let nothingFiled = 0
    let mailsHad = 0
    let notTaken = 0
    // Set when the upload limit still refuses after waiting: this file and the rest are not uploaded.
    let stopped: { count: number; message: string } | null = null
    try {
      const files = choose ? await choose(picked) : picked
      setProgress({ done: 0, total: files.length })
      for (const [index, file] of files.entries()) {
        const outcome = isSavedMailFile(file)
          ? await uploadSavedMail(file, locale, { onWait: setWaitSec })
          : await uploadToInbox(file, locale, { onWait: setWaitSec })
        if (!outcome.ok && outcome.reason === 'failed' && outcome.limited) {
          stopped = { count: files.length - index, message: outcome.message }
          break
        }
        if (!outcome.ok) failures.push(outcome)
        else if ('nothingToFile' in outcome) {
          notTaken += outcome.truncated
          // A saved mail is filed as the mail it is; its parts land in Inkommande, as
          // possibly several items, so the answer names no single one to open.
          if (outcome.nothingToFile) nothingFiled += 1
          else if (outcome.alreadyHad) mailsHad += 1
          else landed.push({ name: file.name, place: { kind: 'inbox', voucher: null, href: null } })
        } else {
          landed.push({
            name: file.name,
            place: outcome.place,
            ...(outcome.duplicateOf ? { alreadyHad: { receivedAt: outcome.duplicateOf.receivedAt } } : {}),
          })
        }
        setProgress((p) => (p ? { ...p, done: p.done + 1 } : p))
      }
    } finally {
      setProgress(null)
      setWaitSec(null)
    }
    // Parts a saved mail's caps left unread, said calmly beside what went in, with what to do: upload them on their own.
    const overCap = notTaken > 0 ? t('upload_mail_over_cap', { count: notTaken }) : null
    // One toast for what went in: what happened first, then where it is, and one action that opens it there.
    const answer = uploadAnswer(landed)
    if (answer) {
      const open = (label: string, href: string | null) =>
        href ? (
          <ToastAction altText={label} onClick={() => router.push(href)}>
            {label}
          </ToastAction>
        ) : undefined
      if (answer.kind === 'uploaded') {
        toast({
          title: answer.name ? t('uploaded_named', { name: answer.name }) : t('uploaded', { count: answer.count }),
          description: [
            t('uploaded_body', { count: answer.count }),
            answer.alreadyHad + mailsHad > 0 ? t('uploaded_also_had', { count: answer.alreadyHad + mailsHad }) : null,
            overCap,
          ]
            .filter(Boolean)
            .join(' '),
          action: open(t('upload_show'), answer.href),
        })
      } else {
        const where = { name: answer.name, place: answer.place.kind, voucher: answer.place.voucher ?? '' }
        toast({
          title: t('upload_duplicate', { count: answer.count + mailsHad }),
          description:
            answer.count + mailsHad > 1
              ? t('upload_duplicate_many_where', where)
              : answer.receivedAt
                ? t('upload_duplicate_where', { ...where, date: formatDateLong(answer.receivedAt, locale) })
                : t('upload_duplicate_where_undated', where),
          action: open(t('upload_open'), answer.href),
        })
      }
      await onUploaded()
    } else if (mailsHad > 0) {
      // A saved mail sent again: nothing in it is filed twice, and the answer says so, not "uploaded".
      toast({ title: t('upload_duplicate', { count: mailsHad }), description: overCap ?? t('upload_mail_already_had', { count: mailsHad }) })
      await onUploaded()
    }
    // A mail with nothing to file: what a mailed one is told, worded for an upload, calmly.
    if (nothingFiled > 0) {
      toast({ description: overCap ?? t('upload_mail_nothing') })
      if (!answer && mailsHad === 0) await onUploaded()
    }
    // The page shows one toast at a time: a stopped upload is the message that
    // stays, counting every file that did not go in (any earlier failure too),
    // with the limit's reason, which says when to try again.
    const outcome = { sent: landed.length + mailsHad, failed: failures.length + (stopped?.count ?? 0) }
    if (stopped) {
      toast({
        title: tUpload('upload_queue_stopped_title'),
        description: [tUpload('upload_queue_stopped_description', { count: stopped.count + failures.length }), stopped.message]
          .filter(Boolean)
          .join(' '),
        variant: 'destructive',
      })
      return outcome
    }
    // One toast for what failed, naming the first reason: the others are almost always the same one.
    const first = failures[0]
    if (first) {
      toast({
        title: failures.length === 1 ? t('attach_failed') : t('upload_failed_some', { count: failures.length }),
        description:
          first.reason === 'too_large'
            ? t('attach_too_large', { size: formatMegabytes(first.size), limit: formatMegabytes(INBOX_MAX_UPLOAD_BYTES) })
            : first.message,
        variant: 'destructive',
      })
    }
    return outcome
  }

  const input = (
    // The inbox route's own list (lib/documents/upload-types), and a saved mail.
    <input
      ref={inputRef}
      type="file"
      multiple
      accept={INBOX_UPLOAD_WITH_MAIL_ACCEPT}
      className="hidden"
      onChange={(e) => {
        const files = Array.from(e.target.files ?? [])
        e.target.value = ''
        void upload(files)
      }}
    />
  )
  const label =
    waitSec !== null
      ? tUpload('upload_waiting', { seconds: waitSec })
      : progress && progress.total > 1
        ? t('upload_progress', { index: Math.min(progress.done + 1, progress.total), total: progress.total })
        : progress
          ? t('uploading')
          : null
  return { input, pick: () => inputRef.current?.click(), upload, progress, label }
}

export type InboxUpload = ReturnType<typeof useInboxUpload>
