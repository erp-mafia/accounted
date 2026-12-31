import useSWR from 'swr'
import type { AttestPerson, SupplierInvoiceAttestState } from '@/lib/supplier-invoices/attest-service'

/** Where the invoice's attest stands and what the signed-in person may do with it; null when it could not be read. */
export function useSupplierInvoiceAttest(invoiceId: string | null) {
  return useSWR<SupplierInvoiceAttestState | null>(
    invoiceId ? `/api/supplier-invoices/${invoiceId}/attestations` : null,
    async (url: string) => {
      const res = await fetch(url)
      if (!res.ok) return null
      const body = (await res.json()) as { data?: SupplierInvoiceAttestState }
      return body.data ?? null
    },
  )
}

/** How a person is named where their attest is shown. */
export const attestPersonName = (p: AttestPerson | null | undefined, fallback: string) => p?.name ?? p?.email ?? fallback
