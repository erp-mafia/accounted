import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { getDashboardAuthContext } from '@/app/(dashboard)/request-context'
import { BrowserSessionGuard } from '@/components/auth/BrowserSessionGuard'
import { SessionTimeoutController } from '@/components/auth/SessionTimeoutController'
import { UnderlagWindow } from '@/components/bookkeeping/UnderlagWindow'
import { isUuid } from '@/lib/invariants/uuid'

export const dynamic = 'force-dynamic'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('document_viewer')
  return { title: t('header_label'), robots: { index: false, follow: false } }
}

/**
 * The underlag in a window of its own, for a second screen (the viewer's
 * "own window", components/bookkeeping/DocumentViewerPane.tsx): the document,
 * its name and the viewer's tools, outside the app shell. It follows the tab
 * that opened it (lib/documents/viewer/pop-out.ts).
 *
 * The session is the app's: the proxy signs in and steps up to two-factor as
 * for every page, and the session timeouts run here too. The page reads
 * nothing itself; the viewer reads the document through /api/documents/:id
 * and its inline proxy like the pane in the app, which answer only for the
 * active company.
 */
export default async function UnderlagWindowPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!isUuid(id)) notFound()
  const { user } = await getDashboardAuthContext()
  if (!user) redirect('/login')

  return (
    <>
      <SessionTimeoutController />
      <BrowserSessionGuard />
      <UnderlagWindow documentId={id} />
    </>
  )
}
