import type { ReactNode } from 'react'
import { AllMessagesProvider } from '@/components/providers/AllMessagesProvider'

/**
 * The client connect link pages (/anslut/[token]) render client components
 * that read the anslut and signing_page namespaces: the root provider ships
 * only the public-page namespaces, so this layout hands them the full
 * catalog, as the /koppla layout does.
 */
export default function AnslutLayout({ children }: { children: ReactNode }) {
  return <AllMessagesProvider>{children}</AllMessagesProvider>
}
