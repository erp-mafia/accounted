import type { ReactNode } from 'react'
import { AllMessagesProvider } from '@/components/providers/AllMessagesProvider'

/**
 * A proposal's BankID link (/godkann/[token]) renders client components that
 * read the bankid_link_page, signing_page and attribution namespaces: the
 * root provider ships only the public-page namespaces, so this layout hands
 * them the full catalog, as the signing pages under /signera and /betala do.
 */
export default function GodkannLayout({ children }: { children: ReactNode }) {
  return <AllMessagesProvider>{children}</AllMessagesProvider>
}
