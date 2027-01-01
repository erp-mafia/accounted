'use client'

import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { approveInvoice } from '@/components/supplier-invoices/attest/attest-doors'
import { useAttestUndo } from '@/components/supplier-invoices/attest/use-attest-undo'
import { sayUnlessShown } from '@/components/ui/lost-failure'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isAboutSupplierInvoice, type ProposalInvoice, type RegistersInvoice } from '@/lib/pending-operations/proposal-invoice-type'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import type { PendingOperation } from '@/types'

export interface ProposalInvoiceRead {
  /** The invoice approving the proposal registers. */
  registers: RegistersInvoice | null
  /** The invoice the proposal asks for the attest of: answered in the invoice's own view. */
  attests: SupplierInvoiceAttestDue | null
  /** Not read yet: the primary has no name to stand on. */
  loading: boolean
  /** The primary, named for what it does to the invoice; null for a proposal about none. */
  label: string | null
}

async function readProposalInvoice(url: string): Promise<ProposalInvoice | null> {
  const res = await fetch(url)
  if (!res.ok) return null
  return ((await res.json()) as { data: ProposalInvoice | null }).data
}

/** The supplier invoice a waiting proposal is about, the same read for every part of its review. */
export function useProposalInvoice(op: PendingOperation | null): ProposalInvoiceRead {
  const t = useTranslations('attest_view')
  const asked = op?.status === 'pending' && isAboutSupplierInvoice(op)
  const { data, error } = useSWR(asked ? `/api/pending-operations/${op.id}/invoice` : null, readProposalInvoice)
  const registers = data?.kind === 'registers' ? data : null
  return {
    registers,
    attests: data?.kind === 'attests' ? data.invoice : null,
    loading: asked && data === undefined && !error,
    label: registers && t(registers.attest ? 'book_and_approve' : registers.books_on ? 'book' : 'register'),
  }
}

/**
 * The second half of "Bokför och attestera" on a proposal: the invoice its
 * approval registered is attested, through the door every attest takes. A
 * refusal names the supplier (the next proposal is on screen by then), and says
 * that the invoice is booked and why it is not attested; it then waits under
 * Attestera like any other.
 */
export function useAttestRegistered(onUndone?: () => void) {
  const t = useTranslations('attest_view')
  const locale = useLocale() as ErrorLocale
  const { sayAttested } = useAttestUndo(onUndone)
  return async (registered: RegistersInvoice, committed: Record<string, unknown> | undefined): Promise<void> => {
    const id = committed?.supplier_invoice_id
    if (typeof id !== 'string') return
    const refused = (reason: string) => void sayUnlessShown([registered.supplier_name, t('booked_not_attested', { reason })].filter(Boolean).join(' · '))
    try {
      const answer = await approveInvoice(id, false)
      if (answer.ok) sayAttested(id, answer, { booked: true })
      else refused(getErrorMessage(answer.refusal.body, { statusCode: answer.refusal.status, locale, context: 'supplier_invoice' }))
    } catch (error) {
      refused(getErrorMessage(error, { locale, context: 'supplier_invoice' }))
    }
  }
}
