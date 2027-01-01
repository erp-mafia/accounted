import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { StandaloneLinkUnread } from '@/components/standalone/StandaloneLinkUnread'
import { StandaloneMessage } from '@/components/standalone/StandalonePage'
import { AttestLinkPage } from '@/components/supplier-invoices/AttestLinkPage'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import { resolveAttestLink } from '@/lib/supplier-invoices/attest-links'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { attesterCanStillDecide, describeAttestLink } from '@/lib/supplier-invoices/attest-link-route'

// The token is the authentication: no session, no company context. The page
// is never indexed. The error shell reads the same language as the attest
// flow it stands in for (the locale cookie, Swedish when there is none), as
// /betala and /koppla do.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('standalone_link')
  return { title: t('meta_title_attest'), robots: { index: false, follow: false } }
}

export const dynamic = 'force-dynamic'

export default async function AttestPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>
  searchParams: Promise<{ beslut?: string }>
}) {
  const { token } = await params
  const { beslut } = await searchParams
  const service = createServiceClientNoCookies()
  const log = createLogger('attest-link-page')
  const resolved = await resolveAttestLink(service, token).catch((error) => {
    log.error('attest link not read', error)
    return null
  })
  if (!resolved) return <StandaloneLinkUnread />

  // Unknown, expired and used read the same: the link no longer opens
  // anything, and the invoice can still be attested in Accounted.
  const t = await getTranslations('standalone_link')
  const gone = (
    <StandaloneMessage title={t('gone_title')} body={t('attest_gone_body')}>
      <Button asChild size="lg" variant="outline">
        <Link href="/login">{t('attest_sign_in')}</Link>
      </Button>
    </StandaloneMessage>
  )
  if (!resolved.ok) return gone
  if (!(await attesterCanStillDecide(service, resolved.link))) return gone

  const data = await describeAttestLink(service, resolved.link, log, SUPPLIER_PAYMENT_PROOF_RULES)
  const preselected = beslut === 'neka' ? 'reject' : beslut === 'godkann' ? 'approve' : null
  return <AttestLinkPage token={token} initial={data} preselected={preselected} />
}
