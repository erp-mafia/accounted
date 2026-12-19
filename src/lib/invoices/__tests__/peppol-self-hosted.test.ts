import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

/**
 * Peppol on a self-hosted installation. The Peppol add-on is a charge on the
 * company's subscription at Accounted, and a company there has none: an order
 * waited for an add-on nobody on the installation could open, and Peppol never
 * switched on. Who pays is read with the real capability rule, so a
 * self-hosted company pays by itself here as it does in the app.
 */

const usageMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/usage/requests', () => ({
  requestMoreUsage: (...args: unknown[]) => usageMock(...args),
  askForMoreUsage: (...args: unknown[]) => usageMock(...args),
}))

import { applyPeppolPlanRule, PEPPOL_MONTHLY_SENDS } from '@/lib/invoices/peppol-plan-rule'
import { getPeppolRegistrationStatus, requestPeppolAccessForCompany } from '@/lib/invoices/peppol-settings-service'
import { countPeppolAddon, countPeppolAddonsByCompany, readPeppolInPlan } from '@/lib/usage/peppol-addon'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const ADDON_ORE = 4900

type Call = { method: string; args: unknown[] }
type AccessRow = Record<string, unknown>

/** The company's peppol_access row, kept between calls; null until it asks. */
let access: AccessRow | null

const eqOf = (calls: Call[], column: string) => calls.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]

/** peppol_access as Postgres answers it: the column defaults on insert, the guards on update. */
function accessTable(calls: Call[]) {
  const upsert = calls.find((c) => c.method === 'upsert')
  if (upsert) {
    access = {
      max_sends: null, receive_enabled: false, enabled_at: null, enabled_by: null, disabled_at: null,
      request_note: null, note: null, included_in_plan: false, ...(upsert.args[0] as AccessRow),
    }
    return { data: access }
  }
  const matches = access !== null
    && [['status', access.status], ['included_in_plan', access.included_in_plan]].every(([column, value]) => {
      const wanted = eqOf(calls, column as string)
      return wanted === undefined || wanted === value
    })
  const update = calls.find((c) => c.method === 'update')
  if (update) {
    if (!matches) return { data: [] }
    access = { ...access, ...(update.args[0] as AccessRow) }
    return { data: [{ company_id: COMPANY }] }
  }
  if (calls.some((c) => c.method === 'maybeSingle')) return { data: matches ? access : null }
  return { data: matches ? [access] : [] }
}

function db(tables: Record<string, { data: unknown }> = {}) {
  const settings = {
    company_id: COMPANY, org_number: '556677-8899', company_name: 'Kund AB', vat_number: null, city: 'Stockholm',
    country: 'SE', entity_type: 'aktiebolag', is_sandbox: false, peppol_gln: null,
  }
  const { supabase, calls } = createTableMockSupabase({
    peppol_access: accessTable,
    company_settings: (chain: Call[]) => ({ data: chain.some((c) => c.method === 'maybeSingle') ? settings : [settings] }),
    companies: { data: [{ id: COMPANY, team_id: null }] },
    company_capability_config: { data: [] },
    capability_grants: { data: [] },
    usage_consents: { data: [] },
    peppol_deliveries: { data: null },
    ...tables,
  })
  return { supabase: supabase as unknown as SupabaseClient, calls }
}

const context = (supabase: SupabaseClient): OperationContext => ({
  supabase, companyId: COMPANY, userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as OperationContext['log'],
})

const order = (supabase: SupabaseClient, options: { dryRun?: boolean } = {}) =>
  requestPeppolAccessForCompany(context(supabase), {}, { service: supabase, addonPriceStatedOre: ADDON_ORE, ...options })

beforeEach(() => {
  vi.clearAllMocks()
  access = null
  usageMock.mockResolvedValue({ ok: true, data: { opened: false } })
})
afterEach(() => vi.unstubAllEnvs())

describe('Peppol on a self-hosted installation', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true'))

  it('asks for neither a plan nor the add-on before the order, and says Peppol is part of what the company has', async () => {
    const { supabase } = db()
    const status = await getPeppolRegistrationStatus(context(supabase), { service: supabase })
    expect(status).toMatchObject({
      ok: true,
      data: { plan_required: false, addon_required: false, access: { status: 'none', included_in_plan: true } },
    })
    expect(await order(supabase, { dryRun: true })).toMatchObject({
      preview: { switches_on_now: true, plan_required: false, addon_required: false },
    })
    expect(await readPeppolInPlan(supabase, COMPANY)).toBe(true)
  })

  it('switches Peppol on with the order, and asks nobody for the add-on', async () => {
    const { supabase } = db()
    expect(await order(supabase)).toMatchObject({
      ok: true,
      data: {
        plan_required: false,
        addon_required: false,
        access: { status: 'enabled', send_enabled: true, max_sends: PEPPOL_MONTHLY_SENDS, included_in_plan: true },
      },
    })
    expect(usageMock).not.toHaveBeenCalled()
  })

  it('switches on an order that has waited for the add-on, at the next run', async () => {
    access = {
      company_id: COMPANY, status: 'requested', max_sends: null, receive_enabled: true, request_note: null,
      enabled_at: null, included_in_plan: false,
    }
    const { supabase } = db()
    expect(await applyPeppolPlanRule({ service: supabase })).toEqual({ enabled: [COMPANY], paused: [], failed: [] })
    expect(access).toMatchObject({ status: 'enabled', receive_enabled: true })
  })

  it('counts no add-on for a company that has Peppol on, so the usage page states no price for it', async () => {
    access = { company_id: COMPANY, status: 'enabled', max_sends: null, receive_enabled: true, enabled_at: '2026-12-01T08:00:00Z', included_in_plan: false }
    const { supabase } = db()
    expect(await countPeppolAddon(supabase, COMPANY)).toBe(0)
    expect(await countPeppolAddonsByCompany(supabase)).toEqual(new Map())
    // The same row on the hosted service is the add-on.
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    expect(await countPeppolAddon(supabase, COMPANY)).toBe(1)
    expect(await countPeppolAddonsByCompany(supabase)).toEqual(new Map([[COMPANY, 1]]))
  })

  describe('an archived company', () => {
    // The companies read as Postgres answers it for an archived company: no
    // row once the query leaves archived companies out.
    const archived = {
      companies: (chain: Call[]) => ({
        data: chain.some((c) => c.method === 'is' && c.args[0] === 'archived_at' && c.args[1] === null)
          ? []
          : [{ id: COMPANY, team_id: null }],
      }),
    } as unknown as Record<string, { data: unknown }>

    it('never switches Peppol on, and the preview and the settings page say so', async () => {
      const { supabase } = db(archived)
      expect(await order(supabase, { dryRun: true })).toMatchObject({
        preview: { switches_on_now: false, plan_required: true },
      })
      const status = await getPeppolRegistrationStatus(context(supabase), { service: supabase })
      expect(status).toMatchObject({ ok: true, data: { plan_required: true } })

      access = {
        company_id: COMPANY, status: 'requested', max_sends: null, receive_enabled: true, request_note: null,
        enabled_at: null, included_in_plan: false,
      }
      expect(await applyPeppolPlanRule({ service: supabase })).toEqual({ enabled: [], paused: [], failed: [] })
      expect(access).toMatchObject({ status: 'requested' })
    })

    it('pauses Peppol that is on, at the next run', async () => {
      access = {
        company_id: COMPANY, status: 'enabled', max_sends: PEPPOL_MONTHLY_SENDS, receive_enabled: true, request_note: null,
        enabled_at: '2026-12-01T08:00:00Z', included_in_plan: true,
      }
      const { supabase } = db(archived)
      expect(await applyPeppolPlanRule({ service: supabase })).toEqual({ enabled: [], paused: [COMPANY], failed: [] })
      expect(access).toMatchObject({ status: 'requested' })
    })
  })
})

describe('Peppol on the hosted service, which has a connector key of its own', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
  })

  it('still waits for the add-on at a company that pays, and for a plan at one that does not', async () => {
    const paying = db({ capability_grants: { data: [{ company_id: COMPANY, team_id: null, expires_at: null, source: 'stripe' }] } })
    expect(await order(paying.supabase)).toMatchObject({
      ok: true,
      data: { plan_required: false, addon_required: true, access: { status: 'requested', send_enabled: false, included_in_plan: false } },
    })
    expect(usageMock).toHaveBeenCalledTimes(1)

    access = null
    const free = db()
    expect(await order(free.supabase, { dryRun: true })).toMatchObject({
      preview: { switches_on_now: false, plan_required: true, addon_required: true },
    })
  })
})
