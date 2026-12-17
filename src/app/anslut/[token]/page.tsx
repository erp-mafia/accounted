import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { getTranslations } from 'next-intl/server'
import { ClientLinkPage } from '@/components/client-link/ClientLinkPage'
import { StandaloneMessage } from '@/components/standalone/StandalonePage'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { resolveClientLinkToken } from '@/lib/clients/connect-link/links'
import { readSitting } from '@/lib/clients/connect-link/sitting'
import { bankIdCookieName, sittingCookieName } from '@/lib/clients/connect-link/tokens'
import { buildClientLinkView } from '@/lib/clients/connect-link/view'
import { createLogger } from '@/lib/logger'

// The token opens the start screen; the BankID sitting opens the rest. The
// person has no account, so the page is never indexed.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('anslut')
  return { title: t('meta_title'), robots: { index: false, follow: false } }
}

export const dynamic = 'force-dynamic'

export default async function AnslutPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const t = await getTranslations('anslut')
  const log = createLogger('anslut-page')
  const service = createServiceClientNoCookies()
  const resolved = await resolveClientLinkToken(service, token).catch((error: unknown) => {
    log.warn('client link read failed', { message: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (!resolved) return <StandaloneMessage title={t('load_failed_title')} body={t('load_failed_body')} />
  // Unknown, expired, replaced by a newer link or sent by someone who left the
  // byrå read the same: the link no longer opens anything, and the byrå can
  // send a new one.
  if (!resolved.ok) return <StandaloneMessage title={t('gone_title')} body={t('gone_body')} />

  const { link } = resolved
  const linkLog = log.child({ companyId: link.company_id, clientLinkId: link.id })
  const jar = await cookies()
  // A sitting that cannot be read opens the start screen: the person identifies again.
  const identity = await readSitting(service, link, jar.get(sittingCookieName(link.id))?.value).catch((error: unknown) => {
    linkLog.warn('client link sitting read failed', { message: error instanceof Error ? error.message : String(error) })
    return null
  })
  const view = await buildClientLinkView(service, link, identity, linkLog).catch((error: unknown) => {
    linkLog.warn('client link view failed', { message: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (!view) return <StandaloneMessage title={t('load_failed_title')} body={t('load_failed_body')} />
  // A BankID started in this browser and not finished yet: the page was
  // reopened (a reload, the BankID app's return), so it waits for that one
  // instead of offering a new start.
  const identifyPending = !identity && jar.has(bankIdCookieName(link.id))
  return <ClientLinkPage token={token} initial={view} identifyPending={identifyPending} />
}
