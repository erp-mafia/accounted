import { AllMessagesProvider } from '@/components/providers/AllMessagesProvider'

/**
 * /underlag/[id], the underlag in a window of its own, renders the viewer the
 * app uses, which reads app namespaces the root layout does not hand to
 * client components (src/i18n/root-client-namespaces.ts).
 */
export default function UnderlagWindowLayout({ children }: { children: React.ReactNode }) {
  return <AllMessagesProvider>{children}</AllMessagesProvider>
}
