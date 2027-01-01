import useSWR from 'swr'
import type { AttestPerson, SupplierInvoiceAttestState } from '@/lib/supplier-invoices/attest-service'

/** The cache key of one invoice's attest, and the address it is read from. */
export const supplierInvoiceAttestKey = (invoiceId: string) => `/api/supplier-invoices/${invoiceId}/attestations`

/** Where the invoice's attest stands and what the signed-in person may do with it; null when it could not be read. */
export function useSupplierInvoiceAttest(invoiceId: string | null) {
  return useSWR<SupplierInvoiceAttestState | null>(
    invoiceId ? supplierInvoiceAttestKey(invoiceId) : null,
    async (url: string) => {
      const res = await fetch(url)
      if (!res.ok) return null
      const body = (await res.json()) as { data?: SupplierInvoiceAttestState }
      return body.data ?? null
    },
  )
}

/** An attester said no and this person is the one to correct it: it is sent for attest again, not attested. */
export const correctsRejection = (state: SupplierInvoiceAttestState | null | undefined): boolean =>
  !state?.approved_at && state?.latest_rejection?.stands === true && !state.latest_rejection.by_viewer && state.viewer.may_resubmit

/** How a person is named where their attest is shown. */
export const attestPersonName = (p: AttestPerson | null | undefined, fallback: string) => p?.name ?? p?.email ?? fallback
