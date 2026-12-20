'use client'

import { useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import type { CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { offersClientLink } from '@/lib/clients/connect-link/offer'

/** The send dialog, loaded when it is first opened: Hem shows the button to few of its readers. */
const ClientLinkDialog = dynamic(() => import('./ClientLinkDialog').then((m) => m.ClientLinkDialog), { ssr: false })

/** Whether the open company is a client this person may send a connect link to (lib/clients/connect-link/offer.ts). */
export function useOffersClientLink(bankState?: CompanyBankState | null): boolean {
  const context = useCompanyOptional()
  return !!context && offersClientLink({ ...context, bankState })
}

/**
 * Skicka länk till kunden, inside the client: the same dialog the byrå's
 * client list opens, for the company that is open. The caller shows it where
 * useOffersClientLink says so. `trigger` draws the button, so it looks like
 * the others where it stands.
 */
export function SendClientLink({ trigger }: { trigger: (open: () => void) => ReactNode }) {
  const company = useCompanyOptional()?.company
  const [open, setOpen] = useState(false)
  // Kept after the first opening, so closing it plays its exit.
  const [loaded, setLoaded] = useState(false)
  if (!company) return null
  return (
    <>
      {trigger(() => {
        setLoaded(true)
        setOpen(true)
      })}
      {loaded && (
        <ClientLinkDialog
          target={open ? { companyId: company.id, name: company.name } : null}
          onClose={() => setOpen(false)}
          onSent={() => {}}
        />
      )}
    </>
  )
}
