'use client'

import { AttestInPlace } from '@/components/supplier-invoices/attest/AttestInPlace'
import type { StageContext } from '../stage-context'

/** A supplier invoice that waits for the person's attest: the same view as everywhere else it is asked for. */
export default function AttestStage({ supplierInvoiceId, ctx }: { supplierInvoiceId: string; ctx: StageContext }) {
  const invoice = ctx.read.attests.get(supplierInvoiceId)
  if (!invoice) return null
  return (
    <AttestInPlace
      invoice={invoice}
      known={ctx.read.attestFacts.get(supplierInvoiceId)}
      onDecided={() => ctx.handled('attest')}
      onChanged={() => void ctx.read.refreshAttests()}
    />
  )
}
