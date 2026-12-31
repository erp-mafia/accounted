'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { outcomeToast } from '@/components/common/outcome-toast'
import { useToast } from '@/components/ui/use-toast'
import { postDocumentForm } from '@/lib/documents/direct-upload'
import { prepareDocumentUpload } from '@/lib/documents/shrink-image'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { NO_REJECTION, rejectionComment, type AttestRejection } from '@/lib/supplier-invoices/attest-reject-reason'
import type { SupplierInvoiceDecisionFacts } from '@/lib/supplier-invoices/decision-facts'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { approveInvoice, fetchDecisionFacts, readAnswer, send, type DoorAnswer } from './attest-doors'
import { useAttestUndo } from './use-attest-undo'
import { attestPersonName, correctsRejection, useSupplierInvoiceAttest } from './use-supplier-invoice-attest'

/** What came of an answer: attested, one of several approvals given, rejected, or corrected and sent for attest again. */
export type AttestOutcome = 'attested' | 'waiting' | 'rejected' | 'resubmitted'

/**
 * The attest of one supplier invoice, as every screen that asks for it reads
 * and answers it: the facts a yes rests on, what the person may do, and the
 * doors (attest, book first where the company books in a step of its own,
 * reject with a reason, move the cost to another account, add the picture).
 * An invoice someone rejected is, for whoever corrects it, sent for attest
 * again instead.
 * How it is laid out is the caller's: AttestDialog, and AttestInPlace.
 */
export function useAttestView(
  invoice: SupplierInvoiceAttestDue,
  options: {
    /** Opened to say no: the reasons are there at once. */
    rejecting?: boolean
    /** The facts, where the page has read them already: shown at once, and read again behind it. */
    known?: SupplierInvoiceDecisionFacts | null
    onDecided: (outcome: AttestOutcome) => void | Promise<void>
    /** The invoice changed without being answered: its account, its verifikat or its picture, or an answer taken back. */
    onChanged?: () => void
  },
) {
  const t = useTranslations('attest_view')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { undoAction } = useAttestUndo(options.onChanged)
  const id = invoice.supplier_invoice_id
  const attest = useSupplierInvoiceAttest(id)
  const read = useSWR(['attest-facts', id], async ([, invoiceId]: [string, string]) => {
    const facts = (await fetchDecisionFacts([invoiceId])).get(invoiceId)
    if (!facts) throw new Error('no facts')
    return facts
  }, { fallbackData: options.known ?? undefined })
  const [busy, setBusy] = useState<'approve' | 'reject' | 'change' | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [rejection, setRejection] = useState<AttestRejection | null>(options.rejecting ? NO_REJECTION : null)

  const state = attest.data
  const facts = read.data ?? null
  // Neither answers yet: no button has a name to stand on.
  const loading = attest.isLoading || (!facts && !read.error)
  const attested = !!state?.approved_at
  const latestNo = attested ? null : (state?.latest_rejection ?? null)
  const fixing = !loading && correctsRejection(state)
  // Without a policy that rules on this invoice, whoever keeps the books attests it; the door decides either way.
  const mayApprove = !loading && !attested && !fixing && (state?.required ? state.viewer.may_approve : canWrite)
  const mayReject = !loading && !attested && !latestNo?.stands && state?.required === true && state.viewer.may_reject
  const booksOn = mayApprove && canWrite ? (facts?.books_on ?? null) : null

  const someone = t('someone')
  const reasonLabel = (reason: NonNullable<AttestRejection['reason']>) => t(`reject_${reason}`)
  const comment = rejection && rejectionComment(rejection, reasonLabel)

  /** Whom the invoice waits for, or who has attested it; null while the answer is this person's own to give. */
  const standing = ((): string | null => {
    if (!state) return null
    if (attested) return t('attested_by', { name: attestPersonName(state.approved_by, someone) })
    if (state.blocked) return t('blocked')
    if (fixing) return null
    if (mayApprove) return state.acts_for ? t('acts_for', { name: attestPersonName(state.acts_for, someone) }) : null
    const names = new Intl.ListFormat(locale === 'en' ? 'en-US' : 'sv-SE', { type: 'disjunction' }).format(
      state.remaining.map((person) => attestPersonName(person, someone)),
    )
    const waiting = names ? t('waiting_on', { names }) : null
    return state.viewer.reason === 'limit' ? [t('over_limit'), waiting].filter(Boolean).join(' · ') : waiting
  })()

  const said = (answer: DoorAnswer) => getErrorMessage(answer.body, { statusCode: answer.status, locale, context: 'supplier_invoice' })

  /** One action at a time, its failure beside the buttons. */
  async function run(kind: NonNullable<typeof busy>, action: () => Promise<string | null>) {
    setBusy(kind)
    setFailure(null)
    try {
      setFailure(await action())
    } catch (error) {
      setFailure(getErrorMessage(error, { locale, context: 'supplier_invoice' }))
    } finally {
      setBusy(null)
    }
  }

  const reread = async () => {
    await Promise.all([read.mutate(), attest.mutate()])
    options.onChanged?.()
  }

  const approve = () =>
    run('approve', async () => {
      const answer = await approveInvoice(id, booksOn !== null)
      if (!answer.ok) {
        await reread()
        return answer.booked ? t('booked_not_attested', { reason: said(answer.refusal) }) : said(answer.refusal)
      }
      const { waitsFor, warnings } = answer
      toast({
        ...outcomeToast({ title: waitsFor > 0 ? t('done_waiting', { count: waitsFor }) : t('done_attested') }, warnings, locale),
        action: undoAction('approved', [id], { booked: booksOn !== null }),
      })
      await options.onDecided(waitsFor > 0 ? 'waiting' : 'attested')
      return null
    })

  const sendAgain = () =>
    run('approve', async () => {
      const answer = await send(`/api/supplier-invoices/${id}/resubmit`, 'POST')
      if (!answer.ok) return said(answer)
      toast({ title: t('done_sent_again') })
      await options.onDecided('resubmitted')
      return null
    })

  const reject = () =>
    run('reject', async () => {
      const answer = await send(`/api/supplier-invoices/${id}/reject`, 'POST', { comment })
      if (!answer.ok) return said(answer)
      toast({ title: t('done_rejected'), action: undoAction('rejected', [id]) })
      await options.onDecided('rejected')
      return null
    })

  /** Every line on the account goes to the other one: the invoice's verifikat is corrected in the same call. */
  const moveAccount = (from: string, to: string) =>
    run('change', async () => {
      let failed: string | null = null
      for (const item of facts?.accounts.find((entry) => entry.account === from)?.item_ids ?? []) {
        const answer = await send(`/api/supplier-invoices/${id}/items/${item}`, 'PATCH', { account_number: to })
        if (!answer.ok) {
          failed = said(answer)
          break
        }
      }
      await reread()
      return failed
    })

  /** The picture goes on the verifikat when there is one, else on the invoice itself. */
  const addPicture = (file: File) =>
    run('change', async () => {
      const prepared = await prepareDocumentUpload(file)
      if (!prepared.ok) return prepared.message
      const form = new FormData()
      form.append('upload_source', 'file_upload')
      if (facts?.booked) form.append('journal_entry_id', facts.booked.journal_entry_id)
      const res = await postDocumentForm('/api/documents', form, prepared.file)
      const upload = await readAnswer(res)
      if (!upload.ok) return said(upload)
      const documentId = (upload.body?.data as { id?: string } | undefined)?.id
      if (!facts?.booked) {
        const attached = await send(`/api/supplier-invoices/${id}`, 'PUT', { document_id: documentId })
        if (!attached.ok) return said(attached)
      }
      await reread()
      return null
    })

  return {
    facts,
    factsFailed: !!read.error && !facts,
    retryFacts: () => void read.mutate(),
    loading,
    busy,
    failure,
    standing,
    /** The latest no, while nobody has said yes since: it `stands` until the invoice is sent for attest again. */
    rejected:
      latestNo && state?.approved.length === 0
        ? { said: [attestPersonName(latestNo.user, someone), latestNo.comment].filter(Boolean).join(': '), stands: latestNo.stands }
        : null,
    booksOn,
    mayReject,
    /** The one main button: the yes, named for booking first when it does, or the corrected invoice sent again. */
    main: fixing
      ? { label: t('send_again'), may: true, press: sendAgain }
      : { label: booksOn ? t('book_and_approve') : t('approve'), may: mayApprove, press: approve },
    rejection,
    setRejection,
    /** A reason is picked. */
    mayAnswerNo: comment !== null,
    reject,
    moveAccount: canWrite && facts?.accounts.some((entry) => entry.item_ids.length > 0) && !attested ? moveAccount : undefined,
    addPicture: canWrite ? addPicture : undefined,
  }
}

export type AttestView = ReturnType<typeof useAttestView>
