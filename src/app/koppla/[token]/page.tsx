import { StandaloneLinkUnread } from '@/components/standalone/StandaloneLinkUnread'
import { StandaloneMessage } from '@/components/standalone/StandalonePage'
import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { SignatoryConnectPage } from '@/components/bank-feed/SignatoryConnectPage'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { openBankFeedDoor } from '@/lib/bank-feed/door'
import { describeInvite, resolveInviteToken } from '@/lib/bank-feed/invites'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'

// The token is the authentication: no session, no company context. The
// firmatecknare has no account, so the page is never indexed. The error
// shells read the same language as the connect flow they stand in for (the
// locale cookie, Swedish when there is none), as /betala and /attest do.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('standalone_link')
  return { title: t('meta_title_koppla'), robots: { index: false, follow: false } }
}

export const dynamic = 'force-dynamic'

function MessageShell({ title, body }: { title: string; body: string }) {
  return <StandaloneMessage title={title} body={body} />
}

export default async function KopplaPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const service = createServiceClientNoCookies()
  const unread = (error: unknown) => {
    createLogger('koppla-page').error('bank connection link not read', toError(error))
    return null
  }
  const resolved = await resolveInviteToken(service, token).catch(unread)
  if (!resolved) return <StandaloneLinkUnread />

  // Unknown, expired and consumed read the same: the link no longer opens
  // anything, and whoever sent it can make a new one.
  const t = await getTranslations('standalone_link')
  if (!resolved.ok) {
    return <MessageShell title={t('gone_title')} body={t('gone_body')} />
  }
  const { invite } = resolved

  // The same door as the session routes: a company the pilot does not admit
  // gets a plain answer, not a flow that fails at the first call.
  const door = await openBankFeedDoor({ supabase: service, companyId: invite.company_id }).catch(unread)
  if (!door) return <StandaloneLinkUnread />
  if (!door.ok) {
    return (
      <MessageShell title={t('bank_feed_off_title')} body={t('bank_feed_off_body')} />
    )
  }

  const [description, companyRow] = await Promise.all([
    describeInvite(service, invite),
    service.from('companies').select('entity_type').eq('id', invite.company_id).maybeSingle(),
  ])
  const entityType = (companyRow.data as { entity_type?: string | null } | null)?.entity_type
  const soleTrader = isEntityType(entityType) && usesPersonnummerAsOrgNumber(entityType)
  const replaced = description.replaced

  return (
    <SignatoryConnectPage
      token={token}
      companyName={description.companyName}
      requester={description.requester}
      soleTrader={soleTrader}
      mode={replaced ? replaced.kind : 'new'}
      bic={invite.bic ?? replaced?.bic ?? null}
      replace={replaced ? { connectionId: replaced.connection_id, bankName: replaced.bank_name, psuType: replaced.psu_type } : null}
      offerPayments={invite.offer_payments}
    />
  )
}
