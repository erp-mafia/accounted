import type { Metadata } from 'next'
import { headers } from 'next/headers'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import {
  STANDALONE_LINK_CLASS,
  StandaloneHeading,
  StandalonePage,
  StandaloneSmall,
  StandaloneStack,
} from '@/components/standalone/StandalonePage'
import { Button } from '@/components/ui/button'
import { resolveBrandByHost } from '@/lib/branding/resolve'
import { getBranding } from '@/lib/branding/service'
import { resolveBrandsForTeams } from '@/lib/branding/team-brands'
import { readLiveMembership } from '@/lib/company/company-access'
import {
  decideOpenCompany,
  linkedCompanyId,
  openCompanyDestination,
  openCompanyHref,
  openedByPerson,
  type OpenCompanyTarget,
} from '@/lib/company/open-link'
import { createClient } from '@/lib/supabase/server'
import { OpenCompanySwitch, SignInWithAnotherAccount } from './open-company-client'

// The address names a company: never indexed, never cached.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('open_company')
  return { title: t('meta_title'), robots: { index: false, follow: false } }
}

export const dynamic = 'force-dynamic'

/**
 * /oppna/<company id>?next=<path>: open a named company on a given page
 * (lib/company/open-link.ts). The proxy has already made the person sign in
 * (keeping this link as the destination) and passed the MFA gates; a person
 * without any company reaches the page too, so they are told the account has
 * no access instead of being walked into onboarding.
 */
export default async function OpenCompanyPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const [{ companyId: segment }, query] = await Promise.all([params, searchParams])
  const companyId = linkedCompanyId(segment)
  const destination = openCompanyDestination(query.next)
  const selfHref = openCompanyHref(companyId ?? segment, destination)
  // This link behind /login: where every way back to sign in goes.
  const loginHref = `/login?next=${encodeURIComponent(selfHref)}`

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect(loginHref)

  // Membership first, through the one rule for a live company (an archived
  // company and a stranger's read alike), and only then anything about the
  // company: where it is homed is no outsider's business.
  const membership = companyId ? await readLiveMembership(supabase, user.id, companyId) : null
  let target: OpenCompanyTarget | null = null
  if (membership && companyId) {
    const { data: company, error } = await supabase
      .from('companies')
      .select('team_id')
      .eq('id', companyId)
      .maybeSingle()
    if (error) throw error
    target = {
      name: membership.companyName,
      teamId: (company?.team_id as string | null | undefined) ?? null,
    }
  }

  const headerStore = await headers()
  const host = headerStore.get('x-forwarded-host') ?? headerStore.get('host') ?? ''
  const [hostBrand, brandByTeam] = await Promise.all([
    target && host ? resolveBrandByHost(host) : Promise.resolve(null),
    resolveBrandsForTeams(target ? [target.teamId] : []),
  ])
  const canonicalDomain = (() => {
    try {
      return new URL(getBranding().appUrl).hostname
    } catch {
      // No parseable app URL names no domain: the link then opens the company
      // and leaves homing to the dashboard's signpost (decideOpenCompany).
      return ''
    }
  })()

  const decision = decideOpenCompany({
    companyId: companyId ?? segment,
    target,
    destination,
    brandByTeam,
    hostBrandTeamId: hostBrand?.teamId ?? null,
    canonicalDomain,
  })

  const t = await getTranslations('open_company')
  const companyName = target?.name ?? t('this_company')

  if (decision.kind === 'no_access' || !companyId) {
    return (
      <StandalonePage>
        <StandaloneHeading
          title={t('no_access_title')}
          sub={user.email ? t('no_access_body', { email: user.email }) : t('no_access_body_no_email')}
        />
        <StandaloneStack>
          <SignInWithAnotherAccount
            loginHref={loginHref}
            label={t('switch_account')}
            failedLabel={t('sign_out_failed')}
          />
        </StandaloneStack>
        <StandaloneSmall>
          <Link href="/" className={STANDALONE_LINK_CLASS}>
            {t('go_home')}
          </Link>
        </StandaloneSmall>
      </StandalonePage>
    )
  }

  if (decision.kind === 'elsewhere') {
    return (
      <StandalonePage>
        <StandaloneHeading
          title={t('elsewhere_title')}
          sub={t('elsewhere_body', { company: companyName, domain: decision.domain })}
        />
        <StandaloneStack>
          <Button asChild size="lg" className="w-full">
            <a href={decision.href}>{t('open_there', { domain: decision.domain })}</a>
          </Button>
        </StandaloneStack>
      </StandalonePage>
    )
  }

  const tSwitcher = await getTranslations('company_switcher')
  const tCommon = await getTranslations('common')
  return (
    <StandalonePage>
      <OpenCompanySwitch
        companyId={companyId}
        destination={destination}
        loginHref={loginHref}
        confirmFirst={!openedByPerson(headerStore)}
        copy={{
          confirmTitle: t('confirm_title', { company: companyName }),
          confirmBody: t('confirm_body'),
          confirmButton: t('confirm_button'),
          opening: t('opening', { company: companyName }),
          errorNoAccess: tSwitcher('error_no_access'),
          errorLocked: tSwitcher('error_locked'),
          errorSwitchFailed: tSwitcher('error_switch_failed'),
          retry: tCommon('retry'),
          goHome: t('go_home'),
        }}
      />
    </StandalonePage>
  )
}
