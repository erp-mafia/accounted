import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { StandaloneMessage } from '@/components/standalone/StandalonePage'
import { BankIdLinkPage } from '@/components/pending-operations/BankIdLinkPage'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import { resolveBankIdLink } from '@/lib/pending-operations/bankid-link/links'
import { describeBankIdLink } from '@/lib/pending-operations/bankid-link/subject'

// The token is the authentication: no session, no company context. The page
// is never indexed. The link reads this one proposal and drives its BankID
// decision; the decision counts only for someone who may approve it.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('bankid_link_page')
  return { title: t('meta_title'), robots: { index: false, follow: false } }
}

export const dynamic = 'force-dynamic'

export default async function GodkannPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const t = await getTranslations('bankid_link_page')
  const service = createServiceClientNoCookies()
  // Never log the token: the logger gets the link id once it resolved.
  const resolved = await resolveBankIdLink(service, token).catch(() => 'error' as const)
  if (resolved === 'error') return <StandaloneMessage title={t('load_failed_title')} body={t('load_failed_body')} />
  // Unknown, malformed, expired and an archived company read the same.
  if (!resolved.ok) return <StandaloneMessage title={t('invalid_title')} body={t('invalid_body')} />

  const log = createLogger('godkann-page').child({ companyId: resolved.link.company_id, linkId: resolved.link.id })
  const initial = await describeBankIdLink(service, resolved.link).catch((error: unknown) => {
    log.error('BankID link page describe failed', error instanceof Error ? error : new Error(String(error)))
    return 'error' as const
  })
  if (initial === 'error') return <StandaloneMessage title={t('load_failed_title')} body={t('load_failed_body')} />
  if (!initial) return <StandaloneMessage title={t('invalid_title')} body={t('invalid_body')} />
  return <BankIdLinkPage token={token} initial={initial} />
}
