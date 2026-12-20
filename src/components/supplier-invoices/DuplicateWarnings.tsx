'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type {
  RegisteredSupplierInvoice,
  SupplierInvoiceReferenceReuse,
} from '@/lib/supplier-invoices/duplicate-lookup'
import {
  paymentSentence,
  reusedReferenceText,
  type SupplierInvoiceEditorTranslator,
} from '@/lib/supplier-invoices/duplicate-sentences'

/** Opens beside the editor: following it must not cost the person what they have typed. */
function RegisteredInvoiceLink({ invoice }: { invoice: RegisteredSupplierInvoice }) {
  const t = useTranslations('supplier_invoice_editor')
  return (
    <Link
      href={`/supplier-invoices/${invoice.id}`}
      target="_blank"
      rel="noopener noreferrer"
      className="underline underline-offset-[3px]"
    >
      {t('duplicate_warning_link')}
    </Link>
  )
}

/**
 * "Fakturanummer 1001 används redan på verifikat A71. Den är betald
 * 2026-10-28.", or without a verifikat while it is not booked.
 */
export function duplicateNumberSentence(
  t: ReturnType<typeof useTranslations>,
  number: string,
  invoice: RegisteredSupplierInvoice,
): string {
  const sentence = invoice.voucher?.label
    ? t('duplicate_warning_line_voucher', { number, voucher: invoice.voucher.label })
    : t('duplicate_warning_line', { number })
  return `${sentence} ${paymentSentence(t as unknown as SupplierInvoiceEditorTranslator, invoice)}`
}

/** Under the invoice number: the create route refuses this number, so the line is red. */
export function DuplicateNumberLine({ number, invoice }: { number: string; invoice: RegisteredSupplierInvoice }) {
  const t = useTranslations('supplier_invoice_editor')
  return (
    // data-ph-mask: the line carries the invoice number.
    <p className="text-xs text-destructive" data-ph-mask="">
      {duplicateNumberSentence(t, number, invoice)} <RegisteredInvoiceLink invoice={invoice} />
    </p>
  )
}

/**
 * The invoice that already carries the payment reference, named so it can be
 * told from the one being registered: number, date, amount and verifikat. A
 * twin, the same document again (the same date and amount), is named as one.
 * Either way the sentence says where that invoice's payment stands. The
 * editor shows it under the reference and the review dialog repeats it above
 * "Registrera ändå".
 */
export function ReusedReferenceSentence({ reuse }: { reuse: SupplierInvoiceReferenceReuse }) {
  const t = useTranslations('supplier_invoice_editor')
  return (
    <>
      {reusedReferenceText(t as unknown as SupplierInvoiceEditorTranslator, reuse)}{' '}
      <RegisteredInvoiceLink invoice={reuse.twin ?? reuse.invoice} />
    </>
  )
}

/** Under the payment reference: amber while it asks for an acknowledgement, quiet once reuse is the supplier's normal. */
export function ReusedReferenceLine({ reuse }: { reuse: SupplierInvoiceReferenceReuse }) {
  const t = useTranslations('supplier_invoice_editor')
  if (!reuse.needs_acknowledgement) {
    return <p className="text-xs text-muted-foreground">{t('reference_reuse_routine_line', { count: reuse.count })}</p>
  }
  return (
    <p className="text-xs text-attn" data-ph-mask="">
      <ReusedReferenceSentence reuse={reuse} />
    </p>
  )
}
