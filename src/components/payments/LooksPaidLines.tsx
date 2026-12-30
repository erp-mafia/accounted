'use client'

import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { ShownPaidSign } from './payments-client'

/** A payment about to be made, and why it looks made already. */
export interface PaymentToMake {
  id: string
  payee_name: string
  amount: number
  /** Kronor when absent. */
  currency?: string
  looks_paid?: readonly ShownPaidSign[]
}

/**
 * The payments that look made already (lib/payments/orders/looks-paid.ts), each
 * by payee and amount with what speaks for it, said the same way wherever one is
 * signed or put in a payment file (Betala via banken, the sign dialog, a signing
 * link, Skapa betalfil, an agent's proposal) and over the rows on Betalningar.
 * Salaries, supplier invoices and tax payments each have their own words: one is one
 * attention line; several are counted there and named in a quiet list under it,
 * which scrolls when a whole run is in it. Renders nothing without one. A
 * warning only: the person may know that the money has not gone out.
 */
export function LooksPaidLines({ payments }: { payments: readonly PaymentToMake[] }) {
  const t = useTranslations('bank_payments')
  const locale = useLocale()

  const reason = (sign: ShownPaidSign): string => {
    if (sign.code === 'run_paid') return t('salary_paid_run')
    const date = formatDate(sign.date)
    if (sign.code === 'bank_row') return t('salary_paid_bank_row', { date })
    if (sign.code === 'payment_file') return t('salary_paid_file', { date })
    if (sign.code === 'same_ocr_bank_row') return t('tax_paid_bank_row', { date })
    // The bank may give a row no text of its own.
    return t('invoice_paid_bank_row', { date, text: sign.text, texted: sign.text ? 'yes' : 'no' })
  }
  const paid = payments.flatMap(({ id, payee_name, amount, currency, looks_paid: signs = [] }) => {
    if (signs.length === 0) return []
    const reasons = new Intl.ListFormat(locale, { type: 'conjunction' }).format(signs.map(reason))
    const values = { name: payee_name, amount: formatCurrency(Number(amount), currency), reasons, count: signs.length }
    return [{ values, code: signs[0].code, row: { id, text: t('looks_paid_row', values) } }]
  })
  const salaries = paid.filter(({ code }) => code !== 'unmatched_bank_row' && code !== 'same_ocr_bank_row')
  const invoices = paid.filter(({ code }) => code === 'unmatched_bank_row')
  const taxes = paid.filter(({ code }) => code === 'same_ocr_bank_row')

  return (
    <>
      <Said
        one={salaries.length === 1 ? t('salary_looks_paid', salaries[0].values) : null}
        several={t('salaries_look_paid', { count: salaries.length })}
        rows={salaries.map(({ row }) => row)}
      />
      <Said
        one={invoices.length === 1 ? t('invoice_looks_paid', invoices[0].values) : null}
        several={t('invoices_look_paid', { count: invoices.length })}
        rows={invoices.map(({ row }) => row)}
      />
      <Said
        one={taxes.length === 1 ? t('tax_looks_paid', taxes[0].values) : null}
        several={t('taxes_look_paid', { count: taxes.length })}
        rows={taxes.map(({ row }) => row)}
      />
    </>
  )
}

/** One payment is its sentence; several are counted over a row each. */
function Said({ one, several, rows }: { one: string | null; several: string; rows: ReadonlyArray<{ id: string; text: string }> }) {
  if (rows.length === 0) return null
  if (one !== null) {
    return (
      <div data-ph-mask="">
        <AttnLine>{one}</AttnLine>
      </div>
    )
  }
  return (
    <>
      <AttnLine>{several}</AttnLine>
      <ul className="max-h-40 space-y-1 overflow-y-auto text-xs tabular-nums text-muted-foreground" data-ph-mask="">
        {rows.map((row) => (
          <li key={row.id}>{row.text}</li>
        ))}
      </ul>
    </>
  )
}

/**
 * The supplier invoices a staged proposal's preview says look paid already (the
 * lines of prepare_payment_orders, the items of create_supplier_payment_batch).
 * None for a proposal staged before the check, or of something else.
 */
export function stagedLooksPaid(lines: unknown): PaymentToMake[] {
  if (!Array.isArray(lines)) return []
  return lines.flatMap((value): PaymentToMake[] => {
    const line = (value ?? {}) as Record<string, unknown>
    const name = line.supplier_name ?? line.payee_name
    const signs = (Array.isArray(line.looks_paid) ? line.looks_paid : []).flatMap((sign: Record<string, unknown> | null): ShownPaidSign[] =>
      sign?.code === 'unmatched_bank_row' && typeof sign.date === 'string' && typeof sign.text === 'string' ? [{ code: sign.code, date: sign.date, text: sign.text }] : [],
    )
    if (signs.length === 0 || typeof line.supplier_invoice_id !== 'string' || typeof name !== 'string' || typeof line.amount !== 'number') return []
    return [{ id: line.supplier_invoice_id, payee_name: name, amount: line.amount, ...(typeof line.currency === 'string' ? { currency: line.currency } : {}), looks_paid: signs }]
  })
}
