import { randomUUID } from 'node:crypto'
import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { cookies } from 'next/headers'
import DashboardContent from '@/components/dashboard/DashboardContent'
import { ChecklistSkeleton, PanesSkeleton } from '@/components/dashboard/HemSkeletons'
import { HemDone } from '@/components/dashboard/HemDone'
import { HemGjortLazy } from '@/components/dashboard/HemGjortLazy'
import { HemPhoneUpload } from '@/components/dashboard/HemPhoneUpload'
import { HEM_ACTION_SLOT_ID } from '@/components/dashboard/hem-slot'
import { parseHemView } from '@/components/dashboard/need-model'
import { RefreshWhenRestored } from '@/components/system/RefreshWhenRestored'
import { COMPANY_PICKED_COOKIE } from '@/lib/company/context'
import { isCockpitLandingRole } from '@/lib/company/home-domain'
import { resolveStartPath } from '@/lib/company/start-page-server'
import { HEM_HREF } from '@/lib/navigation/hem-address'
import { decideHemGate } from '@/lib/onboarding/hem-gate'
import {
  getDashboardAuthContext,
  getDashboardCompanyId,
  getDashboardSettings,
  getDashboardTeamMemberships,
  redirectInvoicerOffPage,
} from './request-context'
import { HemChecklistSection, HemLeftAfterKnownSection, HemNoticesSection, HemPanesSection } from './hem-sections'
import { HemFirstThingSection } from './hem-first-thing-section'
import { isHemFirstThingEnabled } from '@/lib/onboarding/first-thing-rollout'
import { isAttGoraListEnabled } from '@/lib/env/att-gora-list-switch'
import { isHemOverviewEnabled } from '@/lib/env/hem-overview-switch'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { getTranslations } from 'next-intl/server'

export const dynamic = 'force-dynamic'

// Home route = Hem (concept scene 14): greeting + Att göra + Fortsätt.
// The KPI/revenue/deadline widgets left the page (product direction),
// which also pruned their fetches:
// the journal-line YTD aggregation, unpaid-invoice totals and deadline
// queries are gone and the page got faster.
//
// Streaming: the page itself awaits only what the bar and the redirects need
// (the memberships and the settings, which the layout reads too).
// The notice line, the setup checklist and the Att göra + Fortsätt panes are
// async server components behind their own <Suspense> (hem-sections.tsx),
// so ~30 queries fill three blocks in as they land instead of holding the
// whole page behind the slowest one. What a block shows is read in that
// block (hem-reads.ts shares the reads several need): a read the page waits
// for starts every one of those queries that much later. RSC streaming
// applies to client navigations too, not only hard loads.

export default async function DashboardPage({
  searchParams,
}: {
  searchParams?: Promise<{ vy?: string | string[]; steg?: string | string[] }>
} = {}) {
  const query = (await searchParams) ?? {}
  const vy = parseHemView(query.vy)
  const initialStep = (Array.isArray(query.steg) ? query.steg[0] : query.steg) ?? null
  // The bare address is the app's front door (a bookmark, a typed address, the
  // installed app, the logo): it opens the person's start page. Any query
  // names something on Hem, and Hem's own links carry one (HEM_HREF).
  const frontDoor = Object.values(query).every((value) => value === undefined)
  const [{ supabase, user }, companyId] = await Promise.all([
    getDashboardAuthContext(),
    getDashboardCompanyId(),
  ])

  if (!user) {
    redirect('/login')
  }

  if (!companyId) {
    redirect('/onboarding')
  }

  // Byrå landing: byrå owners/admins home to the cockpit, not to an
  // auto-resolved client company. Role-gated 2026-08-27 (superseding the
  // 2026-08-05 all-members widening): plain members land like regular users
  // and open the cockpit from the nav when they want it; the middleware's
  // zero-company steer stays ungated since a member with no client companies
  // has nowhere else to land. companyId above can be the middleware's
  // fallback (which it also writes back to user_preferences, so the DB can't
  // tell picked from auto-picked); the session cookie stamped by
  // setActiveCompany is the explicit-choice signal. Once they enter a client
  // this session, "/" is that company's Hem again. Memberships are
  // request-cached and shared with the layout.
  const [cookieStore, teamMemberships] = await Promise.all([
    cookies(),
    getDashboardTeamMemberships(),
    // An invoicer goes to the invoices before any Hem read below: the
    // database does not count the role as a member, so each of them would be
    // refused and logged. The layout's own redirect does not stop this page
    // rendering beside it.
    redirectInvoicerOffPage(),
  ])
  if (!cookieStore.has(COMPANY_PICKED_COOKIE)) {
    if (
      teamMemberships.some(
        (m) => m.teams?.kind === 'byra' && isCockpitLandingRole(m.role),
      )
    ) {
      redirect('/byra')
    }
  }

  const now = new Date()

  // A FAILED settings read must not masquerade as "onboarding not done":
  // that sent fully onboarded users back to the wizard on a transient query
  // failure (issue #1053). Throw to the error boundary (retryable) and only
  // redirect on a genuinely incomplete or missing settings row.
  const [{ data: settings, error: settingsError }, startPath] = await Promise.all([
    getDashboardSettings(),
    frontDoor ? resolveStartPath(supabase, user.id, companyId) : '/',
  ])
  if (settingsError) {
    throw new Error(`company_settings fetch failed: ${settingsError.message}`)
  }

  // The decision lives in lib/onboarding/hem-gate.ts (pure, unit-tested): a
  // company that never finished onboarding goes to the journey, except a byrå
  // member who did not explicitly pick it this session, who goes to the
  // cockpit. Before the owner/admin landing gate the /byra bounce above
  // shielded every byrå member from this path; this keeps that shield without
  // the gate. A migration-reset replacement is an onboarded company and
  // renders (20260920190800).
  const hemGate = decideHemGate({
    onboardingComplete: settings?.onboarding_complete,
    companyPicked: cookieStore.has(COMPANY_PICKED_COOKIE),
    isByraMember: teamMemberships.some((m) => m.teams?.kind === 'byra'),
  })
  if (hemGate === 'byra') redirect('/byra')
  // `!settings` cannot be true once the gate says 'render' (a missing row
  // reads as not onboarded); it is here to narrow the type for the code below.
  if (hemGate === 'onboarding' || !settings) redirect('/onboarding')

  // People stay signed in for months, so the sign-in landing alone never
  // reached them: the choice (lib/company/start-page.ts) holds here too, after
  // the gates above. '/' is no choice, or one this person cannot open.
  if (startPath !== '/') redirect(startPath)

  const initialSetup = {
    path: settings.initial_setup_path ?? null,
    completedAt: settings.initial_setup_completed_at ?? null,
    dismissedAt: settings.initial_setup_dismissed_at ?? null,
  }
  const setupOpen = !settings.initial_setup_completed_at && !settings.initial_setup_dismissed_at

  // The streamed sections. The notice line stands above the pane, so on Hem
  // it waits inside the pane's own boundary: streamed on its own with nothing
  // kept for it, it pushed a pane someone was already reading down the page.
  const noticesSection = <HemNoticesSection companyId={companyId} userId={user.id} now={now} />
  const notices = <Suspense fallback={null}>{noticesSection}</Suspense>
  // A completed or dismissed setup renders no checklist (NewUserChecklist
  // returns null from its initial state), so the section is skipped outright:
  // otherwise every onboarded user saw a bordered skeleton box flash in and
  // collapse on each visit, and paid for nine count queries nobody reads.
  const checklist = setupOpen ? (
    <Suspense fallback={<ChecklistSkeleton />}>
      <HemChecklistSection
        companyId={companyId}
        userId={user.id}
        now={now}
        initialSetup={initialSetup}
        vatRegistered={settings.vat_registered}
        momsPeriod={settings.moms_period ?? null}
      />
    </Suspense>
  ) : null

  // Hem (Att göra V8): the notice line, then the streamed pane, which opens
  // with the date and the headline and carries Kom igång right under it.
  // Hem lists what needs the person; Börja and Gjort are views of the same
  // page (?vy=), so every count comes from one read.
  const [tHem, tOverview] = await Promise.all([getTranslations('hem'), getTranslations('hem_overview')])
  const hem = (
    <DashboardContent
      panes={
        vy === 'gjort' ? (
          // Everything handled where Gjort's switch is on, else the decided proposals.
          isAttGoraListEnabled(companyId) ? <HemGjortLazy /> : <HemDone />
        ) : (
          <Suspense fallback={<PanesSkeleton view={vy} />}>
            {vy === 'hem' ? noticesSection : null}
            <HemPanesSection
              view={vy}
              initialStep={initialStep}
              checklist={checklist}
              companyId={companyId}
              userId={user.id}
              now={now}
              setupOpen={setupOpen}
            />
          </Suspense>
        )
      }
    />
  )

  // The top bar: the view's title (the menu label), Hem as the parent of the
  // views under it, and the slot the view puts its one primary in.
  const title = vy === 'borja' ? tHem('borja_title') : vy === 'gjort' ? tHem('done_title') : tHem('title')
  // Hem's facts line, what is left after the known payments: its own
  // boundary with no fallback, so the bar never waits for it and shows no
  // placeholder; the line appears when its read lands, or not at all. Its
  // line on a phone is kept either way (reserveMeta). Hem as an overview
  // draws the same figure as a block, so the bar carries none there.
  const overview = vy === 'hem' && isHemOverviewEnabled(companyId)
  const factsLine = vy === 'hem' && !overview
  const header = (
    <PageHeader
      title={title}
      parent={vy === 'borja' ? { label: tHem('title'), href: HEM_HREF } : undefined}
      help={vy === 'hem' ? <HelpPopover>{overview ? tOverview('help') : tHem('help')}</HelpPopover> : undefined}
      meta={
        factsLine ? (
          <Suspense fallback={null}>
            <HemLeftAfterKnownSection companyId={companyId} now={now} />
          </Suspense>
        ) : undefined
      }
      reserveMeta={factsLine}
      action={
        vy === 'gjort' ? undefined : (
          <>
            {/* On a phone the bar holds the upload, the start page's most common job there (HemPhoneUpload). */}
            {vy === 'hem' && <HemPhoneUpload />}
            {/* The view's primary is drawn here from md up only (on a phone it is a button in the
                page), so on a phone the slot takes no room beside the upload. */}
            <div id={HEM_ACTION_SLOT_ID} className="hidden items-center justify-end gap-2 md:flex" />
          </>
        )
      }
    />
  )

  // Att göra is a live worklist: when the client router shows this render
  // again from its cache (back/forward, or a link click within
  // staleTimes.dynamic), it re-renders from the server instead of showing the
  // counts from the earlier visit.
  return (
    <>
      <RefreshWhenRestored renderId={randomUUID()} />
      {header}
      {vy === 'hem' && isHemFirstThingEnabled(user.id) ? (
        <Suspense fallback={<PanesSkeleton view={vy} />}>
          <HemFirstThingSection
            companyId={companyId}
            userId={user.id}
            now={now}
            notices={notices}
            hem={hem}
          />
        </Suspense>
      ) : (
        hem
      )}
    </>
  )
}
