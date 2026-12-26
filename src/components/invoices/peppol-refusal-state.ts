export interface PeppolRefusalState {
  invoiceId: string
  text: string
  source: 'check' | 'send'
}

/** A check cannot establish that a real send's refusal has been resolved. */
export function checkedPeppolRefusal(current: PeppolRefusalState | null, invoiceId: string, text: string | null): PeppolRefusalState | null {
  if (current?.invoiceId === invoiceId && current.source === 'send') return current
  if (text) return { invoiceId, text, source: 'check' }
  return current?.invoiceId === invoiceId ? null : current
}

export function peppolRefusalForInvoice(current: PeppolRefusalState | null, invoiceId: string | undefined): string | null {
  return current?.invoiceId === invoiceId ? current?.text ?? null : null
}
