'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useSWRConfig } from 'swr'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { sayUnlessShown } from '@/components/ui/lost-failure'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { send } from './attest-doors'
import { supplierInvoiceAttestKey } from './use-supplier-invoice-attest'

/** What is taken back: the person's own yes, or their own no. */
export type AttestUndoable = 'approved' | 'rejected'

const UNDO_DOOR: Readonly<Record<AttestUndoable, string>> = { approved: 'unapprove', rejected: 'resubmit' }

/**
 * Takes back the person's own answer on one invoice, or on several answered
 * together. `undo` answers why it could not, for the button's own place;
 * `undoAction` is Ångra in the toast that said the answer was given, which is
 * gone by then, so its reason is said in a toast.
 */
export function useAttestUndo(onUndone?: () => void) {
  const t = useTranslations('attest_view')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { mutate } = useSWRConfig()

  async function undo(answer: AttestUndoable, ids: readonly string[], options: { booked?: boolean } = {}): Promise<string | null> {
    let failure: string | null = null
    for (const id of ids) {
      try {
        const res = await send(`/api/supplier-invoices/${id}/${UNDO_DOOR[answer]}`, 'POST')
        if (!res.ok) failure ??= getErrorMessage(res.body, { statusCode: res.status, locale, context: 'supplier_invoice' })
      } catch (error) {
        failure ??= getErrorMessage(error, { locale, context: 'supplier_invoice' })
      }
      void mutate(supplierInvoiceAttestKey(id))
    }
    if (!failure) {
      toast({ title: t(answer === 'approved' ? 'undone_approved' : 'undone_rejected'), description: options.booked ? t('undone_still_booked') : undefined })
    }
    onUndone?.()
    return failure
  }

  const undoAction = (...args: Parameters<typeof undo>) => (
    <ToastAction
      altText={t('undo')}
      onClick={() =>
        void undo(...args).then((failure) => {
          if (failure) sayUnlessShown(failure)
        })
      }
    >
      {t('undo')}
    </ToastAction>
  )

  /** The yes is given: that it is, or how many more it waits for, with Ångra. */
  const sayAttested = (id: string, answer: { waitsFor: number; warnings?: AnswerWarning[] }, options: { booked: boolean }) =>
    toast({
      ...outcomeToast({ title: answer.waitsFor > 0 ? t('done_waiting', { count: answer.waitsFor }) : t('done_attested') }, answer.warnings, locale),
      action: undoAction('approved', [id], options),
    })

  return { undo, undoAction, sayAttested }
}
