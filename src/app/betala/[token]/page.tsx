import { StandaloneLinkUnread } from '@/components/standalone/StandaloneLinkUnread'
import { StandaloneMessage } from '@/components/standalone/StandalonePage'
import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { PaymentSigningLinkPage } from '@/components/payments/PaymentSigningLinkPage'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { CONSUMED_SIGNING_LINK_GRACE_MS, describePaymentSigningLink, resolvePaymentSigningLink } from '@/lib/payments/orders/signing-links'
import { openPaymentsDoor } from '@/lib/payments/orders/switched-on'

// The token is the authentication: no session, no company context. The
// firmatecknare has no account, so the page is never indexed. The error
// shells read the same language as the signing flow they stand in for (the
// locale cookie, Swedish when there is none), as /koppla and /attest do.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('standalone_link')
  return { title: t('meta_title_betala'), robots: { index: false, follow: false } }
}

export const dynamic = 'force-dynamic'

function MessageShell({ title, body }: { title: string; body: string }) {
  return <StandaloneMessage title={title} body={body} />
}

export default async function BetalaPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const service = createServiceClientNoCookies()
  // A link its signing consumed still opens for a short while, on the done screen.
  const resolved = await resolvePaymentSigningLink(service, token, { allowConsumedWithinMs: CONSUMED_SIGNING_LINK_GRACE_MS }).catch((error: unknown) => {
    createLogger('betala-page').error('payment signing link not read', toError(error))
    return null
  })
  if (!resolved) return <StandaloneLinkUnread />

  // Unknown, expired, cancelled and long consumed read the same: the link no
  // longer opens anything, and whoever sent it can make a new one.
  const t = await getTranslations('standalone_link')
  if (!resolved.ok) {
    return <MessageShell title={t('gone_title')} body={t('gone_body')} />
  }
  const { link } = resolved

  // The same door as the session routes: a company that may not pay through
  // the bank right now gets a plain answer, not a flow that fails at the first call.
  const door = await openPaymentsDoor({ supabase: service, companyId: link.company_id })
  if (!door.ok && !link.consumed_at) {
    return (
      <MessageShell title={t('payments_off_title')} body={t('payments_off_body')} />
    )
  }

  return <PaymentSigningLinkPage token={token} initial={await describePaymentSigningLink(service, link)} />
}
