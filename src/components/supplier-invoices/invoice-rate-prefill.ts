import { invoiceRateDay } from '@/lib/invoices/invoice-rate-day'

/** A registration waits for the answer: never longer than this. */
const LOOKUP_TIMEOUT_MS = 10_000

/**
 * Fill in the rate the server would read for a new foreign supplier invoice.
 *
 * A lookup that finds none empties the field: what stands in it is the rate of
 * the invoice date before. The server then reads the rate itself or refuses,
 * where it would book a rate that is sent to it as the user's own.
 *
 * Answers the rate it found, or '', for a registration that waits for it.
 */
export async function prefillInvoiceRate(input: {
  currency: string
  invoiceDate: string
  setRate: (rate: string) => void
  /** True once the form asks for another rate, or the user has typed one. */
  stopped: () => boolean
}): Promise<string> {
  const found = await lookUp(input.currency, input.invoiceDate)
  const rate = found ? String(Math.round(found * 10000) / 10000) : ''
  if (!input.stopped()) input.setRate(rate)
  return rate
}

async function lookUp(currency: string, invoiceDate: string): Promise<number | null> {
  try {
    const date = invoiceDate ? `&date=${invoiceRateDay({ invoice_date: invoiceDate })}` : ''
    const res = await fetch(`/api/currency/rate?currency=${currency}${date}`, {
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const { data } = await res.json()
    return data?.rate || null
  } catch {
    // Non-critical, a lookup that took too long too: the server reads the
    // rate, or the user types it.
    return null
  }
}
