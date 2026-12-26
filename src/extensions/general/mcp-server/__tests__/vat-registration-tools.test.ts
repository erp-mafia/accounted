/**
 * VAT registrations in other countries over MCP: the tools generated from
 * src/lib/operations/vat-registrations.ts. The read runs directly; the writes
 * stage a pending operation after a dry run that refuses what could never
 * commit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { ALL_SCOPES, TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { tools, isDefaultCatalogTool } from '../server'

const ID = '6f1d0000-0000-4000-8000-000000000001'
const ROW = {
  id: ID,
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  rates: ['21.00', '9.00'],
  valid_from: null,
  valid_to: null,
  archived_at: null,
  accounts: [],
}
const NEW = { country: 'NL', vat_number: 'NL 1234.56.789 B01', rates: [21, 9] }

const tool = (name: string) => tools.find((t) => t.name === name)!
const run = (name: string, args: Record<string, unknown>, supabase: unknown) =>
  tool(name).execute(args, 'company-1', 'user-1', supabase as never)
const tables = (supabase: { from: unknown }) => (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])

beforeEach(() => {
  vi.clearAllMocks()
})

describe('VAT registration tools', () => {
  it('exist search-only, scoped like the registry, writes staging', () => {
    for (const [name, scope] of [
      ['gnubok_list_vat_registrations', 'reports:read'],
      ['gnubok_create_vat_registration', 'bookkeeping:write'],
      ['gnubok_update_vat_registration', 'bookkeeping:write'],
      ['gnubok_get_vat_registration_report', 'reports:read'],
    ] as const) {
      expect(tool(name), name).toBeDefined()
      expect(isDefaultCatalogTool(tool(name)), name).toBe(false)
      expect(TOOL_SCOPE_MAP[name]).toBe(scope)
    }
    expect(tool('gnubok_create_vat_registration').description).toMatch(/\bStage\b/)
    expect(tool('gnubok_update_vat_registration').description).toMatch(/\bStage\b/)
  })

  it.each([
    ['momsdeklaration', 'gnubok_get_vat_report'],
    ['vat return', 'gnubok_get_vat_report'],
    ['utländsk momsdeklaration', 'gnubok_get_vat_registration_report'],
    ['moms utomlands', 'gnubok_list_vat_registrations'],
  ])('a search for "%s" finds %s first', async (query, first) => {
    const { tools: hits } = (await run('gnubok_search_tools', { query, detail: 'name', __keyScopes: ALL_SCOPES }, {})) as {
      tools: Array<{ name: string }>
    }
    expect(hits[0]?.name).toBe(first)
  })

  it('lists the registrations with what is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [ROW] })
    const result = (await run('gnubok_list_vat_registrations', {}, supabase)) as { registrations: Array<Record<string, unknown>> }
    expect(result.registrations).toEqual([
      expect.objectContaining({ vat_registration_id: ID, country: 'NL', rates: [21, 9] }),
    ])
    expect(result.registrations[0]!.missing_accounts).toHaveLength(9)
  })

  it('reads the figures of a registration directly, monthly for France', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ ...ROW, country: 'FR', vat_number: 'FR12345678901', rates: ['20.00'] }] })
    const result = await run('gnubok_get_vat_registration_report', { vat_registration_id: ID, year: 2026, period: 8 }, supabase)
    expect(result).toMatchObject({
      registration: { vat_registration_id: ID, country: 'FR' },
      period: { period_type: 'monthly', start: '2026-08-01', end: '2026-08-31' },
      return_form: { form: 'FR', vat_to_pay: 0 },
      nil_return: true,
    })
    // No verifikat to read, and no invoice left to book: by the invoice date, and by the delivery.
    expect(tables(supabase)).toEqual(['vat_registrations', 'invoices', 'supplier_invoices', 'supplier_invoices'])
  })

  it('stages a new one with the input as params and the accounts it would add in the preview', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [] }) // kontoplan
    enqueue({ data: [] }) // registrations
    enqueue({ data: { id: 'op-1' } }) // pending_operations insert

    const result = (await run('gnubok_create_vat_registration', NEW, supabase)) as {
      staged: boolean
      preview: Record<string, unknown>
    }

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({ country: 'NL', vat_number: 'NL123456789B01', currency: 'EUR' })
    expect(result.preview.new_accounts).toHaveLength(9)
    expect(findCall('pending_operations', 'insert')?.[0]).toMatchObject({
      operation_type: 'create_vat_registration',
      title: 'Momsregistrering i NL: NL 1234.56.789 B01',
      params: NEW,
    })
    expect(supabase.rpc).not.toHaveBeenCalledWith('save_vat_registration', expect.anything())
  })

  it('refuses to stage a second one for the country', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    await expect(run('gnubok_create_vat_registration', NEW, supabase)).rejects.toMatchObject({ code: 'VAT_REGISTRATION_EXISTS' })
    expect(tables(supabase)).not.toContain('pending_operations')
  })

  it('stages a change with what differs, and refuses an unknown registration', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [ROW] })
    enqueue({ data: { id: 'op-2' } })
    const result = (await run('gnubok_update_vat_registration', { vat_registration_id: ID, archived: true }, supabase)) as {
      staged: boolean
      preview: Record<string, unknown>
    }
    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({ country: 'NL', changes: { archived: true } })
    expect(findCall('pending_operations', 'insert')?.[0]).toMatchObject({
      operation_type: 'update_vat_registration',
      title: 'Ändra momsregistrering i annat land',
      params: { vat_registration_id: ID, archived: true },
    })

    const unknown = createQueuedMockSupabase()
    unknown.enqueue({ data: [] })
    unknown.enqueue({ data: [] })
    await expect(
      run('gnubok_update_vat_registration', { vat_registration_id: ID, archived: true }, unknown.supabase),
    ).rejects.toMatchObject({ code: 'VAT_REGISTRATION_NOT_FOUND' })
  })
})
