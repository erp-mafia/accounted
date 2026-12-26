import Link from 'next/link'
import { headers } from 'next/headers'
import { getTranslations } from 'next-intl/server'
import { StandaloneHeading, StandalonePage, StandaloneStack } from '@/components/standalone/StandalonePage'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/server'
import { resolveLandingDestination } from '@/lib/company/landing-server'

/**
 * Landing page for email-change confirmation clicks (/auth/callback redirects
 * here for type=email_change). It reads the language cookie like the other
 * (auth) surfaces, so it needs no session; without the cookie it is Swedish.
 *
 * Secure email change requires a click in BOTH mails (new address + current
 * address), and this page is the only feedback the user gets after each
 * click, so it must say exactly what remains.
 */

type EmailChangeStatus = 'partial' | 'done' | 'failed'

/** Each status's catalogue keys (auth_email_change) and where its button goes. */
const CONTENT: Record<
  EmailChangeStatus,
  {
    heading: 'partial_heading' | 'done_heading' | 'failed_heading'
    body: 'partial_body' | 'done_body' | 'failed_body'
    cta: 'cta_home' | 'cta_account_settings'
    href: string
  }
> = {
  partial: { heading: 'partial_heading', body: 'partial_body', cta: 'cta_home', href: '/' },
  done: { heading: 'done_heading', body: 'done_body', cta: 'cta_home', href: '/' },
  failed: { heading: 'failed_heading', body: 'failed_body', cta: 'cta_account_settings', href: '/settings/account' },
}

function isEmailChangeStatus(value: string | undefined): value is EmailChangeStatus {
  return value === 'partial' || value === 'done' || value === 'failed'
}

export default async function EmailChangeStatusPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>
}) {
  const { status } = await searchParams
  const resolved: EmailChangeStatus = isEmailChangeStatus(status) ? status : 'failed'
  const content = CONTENT[resolved]
  const t = await getTranslations('auth_email_change')

  // On completion the CTA goes where the callback would have sent the user
  // before this page existed (WL-14: byrå staff on their home domain land in
  // the cockpit, everyone else on the dashboard). Any failure degrades to '/'.
  let href = content.href
  if (resolved === 'done') {
    try {
      const supabase = await createClient()
      const {
        data: { user },
      } = await supabase.auth.getUser()
      if (user) {
        const headerStore = await headers()
        const host =
          headerStore.get('x-forwarded-host') ?? headerStore.get('host') ?? ''
        href = await resolveLandingDestination(supabase, user.id, host)
      }
    } catch {
      href = content.href
    }
  }
  return (
    <StandalonePage>
      <StandaloneHeading title={t(content.heading)} sub={t(content.body)} />
      <StandaloneStack>
        <Button asChild size="lg" className="w-full">
          <Link href={href}>{t(content.cta)}</Link>
        </Button>
      </StandaloneStack>
    </StandalonePage>
  )
}
