/**
 * What Hem ("/") reads before it answers. The request-context loaders run for
 * real here; only the Supabase client underneath them is fake, and it records
 * every read.
 *
 * The invoicing-only role (lib/auth/invoicer-role.ts): the database does not
 * count an invoicer as a member of the company, so Hem's reads (the worklist
 * RPCs, the capability grants) are refused and logged for it. The dashboard
 * layout redirects the role to the invoices, but Next renders the page beside
 * the layout, so the page sends the role away itself before its first read.
 *
 * Everyone else: the page waits for the memberships and the settings and for
 * nothing a section shows. A read it waits for holds up every section.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// React's cache() memoizes only inside a server render: the same per-module
// memo stands in for one request (as in request-context.test.ts).
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <A extends unknown[], R>(fn: (...args: A) => R) => {
    const memo = new Map<string, R>()
    return (...args: A): R => {
      const key = JSON.stringify(args)
      if (!memo.has(key)) memo.set(key, fn(...args))
      return memo.get(key) as R
    }
  },
}))

const db = vi.hoisted(() => ({
  tables: [] as string[],
  rpcs: [] as string[],
  memberships: [] as { company_id: string; role: string }[],
  settings: null as Record<string, unknown> | null,
  startPage: null as Record<string, string> | null,
}))

const loaders = vi.hoisted(() => ({
  createServiceClient: vi.fn(async () => ({})),
  readAiConnection: vi.fn(async () => ({ connected: false, client: null })),
  readFirstTaskClient: vi.fn(async () => null),
  hasSkatteverketOmbudReadAccess: vi.fn(async () => false),
}))

function fakeUserClient() {
  return {
    auth: {
      getClaims: async () => ({ data: null }),
      getUser: async () => ({ data: { user: { id: 'user-1' } } }),
    },
    rpc: (name: string) => {
      db.rpcs.push(name)
      return Promise.resolve({ data: null, error: null })
    },
    from: (table: string) => {
      db.tables.push(table)
      const result =
        table === 'company_members'
          ? { data: db.memberships, error: null }
          : table === 'team_members'
            ? { data: [], error: null }
            : { data: null, error: null, count: 0 }
      const chain: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'order', 'limit', 'in', 'is', 'not']) chain[method] = () => chain
      chain.maybeSingle = async () => ({
        data:
          table === 'company_settings'
            ? db.settings
            : table === 'user_preferences'
              ? { ui_state: db.startPage ? { start_page: db.startPage } : {} }
              : table === 'company_members'
                ? (db.memberships[0] ?? null)
                : null,
        error: null,
      })
      chain.then = (resolve: (value: unknown) => void) => resolve(result)
      return chain
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => fakeUserClient(),
  createServiceClient: loaders.createServiceClient,
}))
vi.mock('@/lib/company/context', () => ({
  COMPANY_PICKED_COOKIE: 'company-picked',
  getActiveCompanyId: async () => 'company-1',
}))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-pathname': '/' }),
  cookies: async () => ({ has: () => false }),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`)
  },
}))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }))
vi.mock('@/lib/sandbox/ensure-agent', () => ({ ensureSandboxAgentProfile: vi.fn() }))
vi.mock('@/lib/onboarding/ai-clients.server', () => ({
  readAiConnection: loaders.readAiConnection,
  readFirstTaskClient: loaders.readFirstTaskClient,
}))
vi.mock('@/lib/skatteverket/ombud-access', () => ({
  hasSkatteverketOmbudReadAccess: loaders.hasSkatteverketOmbudReadAccess,
}))
vi.mock('@/lib/company/home-domain', () => ({ isCockpitLandingRole: () => false }))
vi.mock('../hem-sections', () => ({
  HemChecklistSection: () => null,
  HemLeftAfterKnownSection: () => null,
  HemNoticesSection: () => null,
  HemPanesSection: () => null,
}))
vi.mock('@/components/dashboard/DashboardContent', () => ({ default: () => null }))
vi.mock('@/components/dashboard/HemDone', () => ({ HemDone: () => null }))
vi.mock('@/components/dashboard/HemSkeletons', () => ({ ChecklistSkeleton: () => null, PanesSkeleton: () => null }))
vi.mock('@/components/system/RefreshWhenRestored', () => ({ RefreshWhenRestored: () => null }))
vi.mock('@/components/ui/page-header', () => ({ PageHeader: () => null }))
vi.mock('@/components/ui/help-popover', () => ({ HelpPopover: () => null }))

async function renderHem(vy?: string) {
  vi.resetModules()
  const { default: DashboardPage } = await import('../page')
  return DashboardPage({ searchParams: Promise.resolve({ vy }) })
}

// Each test loads the page's whole module graph afresh (resetModules), which
// alone takes seconds on a busy runner: the limit covers the load, not the redirect.
vi.setConfig({ testTimeout: 20_000 })

beforeEach(() => {
  vi.clearAllMocks()
  db.tables = []
  db.rpcs = []
  db.settings = null
  db.startPage = null
})

describe('Hem for an invoicer', () => {
  it('redirects to the invoices before any Hem read', async () => {
    db.memberships = [{ company_id: 'company-1', role: 'invoicer' }]

    await expect(renderHem()).rejects.toThrow('redirect:/invoices')

    // Only the memberships (shared with the layout) and the byrå landing
    // check, which runs beside the guard; no company read, no RPC.
    expect(new Set(db.tables)).toEqual(new Set(['company_members', 'team_members']))
    expect(db.rpcs).toEqual([])
    expect(loaders.createServiceClient).not.toHaveBeenCalled()
    expect(loaders.readAiConnection).not.toHaveBeenCalled()
    expect(loaders.readFirstTaskClient).not.toHaveBeenCalled()
    expect(loaders.hasSkatteverketOmbudReadAccess).not.toHaveBeenCalled()
  })

  it('lets every other role through to the settings', async () => {
    db.memberships = [{ company_id: 'company-1', role: 'owner' }]

    // The fake company has no settings row, so Hem ends at the onboarding gate.
    await expect(renderHem()).rejects.toThrow('redirect:/onboarding')

    expect(db.tables).toContain('company_settings')
  })
})

describe('Hem for a member', () => {
  it.each(['hem', 'borja', 'gjort'])('answers the %s view before any section has read anything', async (vy) => {
    db.memberships = [{ company_id: 'company-1', role: 'owner' }]
    // Kom igång open, so its section is on the page too.
    db.settings = { onboarding_complete: true, vat_registered: true, moms_period: 'quarterly' }

    await expect(renderHem(vy)).resolves.toBeTruthy()

    expect(new Set(db.tables)).toEqual(new Set(['company_members', 'team_members', 'company_settings']))
    expect(db.rpcs).toEqual([])
    expect(loaders.readAiConnection).not.toHaveBeenCalled()
    expect(loaders.readFirstTaskClient).not.toHaveBeenCalled()
    expect(loaders.hasSkatteverketOmbudReadAccess).not.toHaveBeenCalled()
  })
})

describe('the front door', () => {
  beforeEach(() => {
    db.memberships = [{ company_id: 'company-1', role: 'owner' }]
    db.settings = { onboarding_complete: true }
  })

  it('opens the start page the person chose for the company', async () => {
    db.startPage = { 'company-1': 'kpi' }

    await expect(renderHem()).rejects.toThrow('redirect:/kpi')
  })

  it('shows Hem without a choice, or with one for another company only', async () => {
    await expect(renderHem()).resolves.toBeTruthy()

    db.startPage = { 'company-2': 'kpi' }
    await expect(renderHem()).resolves.toBeTruthy()
  })

  it("shows Hem at Hem's own address whatever was chosen, without reading the choice", async () => {
    db.startPage = { 'company-1': 'kpi' }

    await expect(renderHem('hem')).resolves.toBeTruthy()

    expect(db.tables).not.toContain('user_preferences')
  })

  it('sends a company that never finished onboarding there first', async () => {
    db.startPage = { 'company-1': 'kpi' }
    db.settings = { onboarding_complete: false }

    await expect(renderHem()).rejects.toThrow('redirect:/onboarding')
  })
})
