/**
 * PUT /api/settings and the säte (company_settings.registered_office).
 *
 * The säte is filled from the register (SCB's Säteskommun) and stays
 * editable. A save of the company details page that changes it to another
 * one than the register answers is stored, and the answer carries the
 * warning the page shows under the field
 * (lib/company/registered-office-warning.ts). The same warning reaches the
 * API and MCP doors through the shared service.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueueMany, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const isAdminMock = vi.fn()
// The real envelope builder stays: only the database predicate is mocked.
vi.mock('@/lib/auth/require-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-write')>()
  return {
    ...actual,
    requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
    isCompanyAdmin: (...args: unknown[]) => isAdminMock(...args),
  }
})

// The register: SCB's lookup by org number, answering the Säteskommun.
const scb = vi.hoisted(() => ({ lookupByOrgNumber: vi.fn() }))
vi.mock('@/lib/parties/scb/config', () => ({
  isScbConfigured: () => true,
  scbConfigFromEnv: () => ({ baseUrl: 'https://scb.test', pfx: Buffer.from(''), passphrase: 'x', timeoutMs: 20_000 }),
}))
vi.mock('@/lib/parties/scb/client', () => ({
  createScbClient: () => ({ lookupByOrgNumber: scb.lookupByOrgNumber }),
}))

import { eventBus } from '@/lib/events/bus'
import { PUT } from '../route'

const STORED = {
  id: 'cs-1',
  company_id: 'company-1',
  entity_type: 'aktiebolag',
  company_name: 'Exempelbolaget AB',
  org_number: '5560125790',
  registered_office: 'Göteborg',
}
const HAS_DEADLINES = { data: null, count: 5 }

/** One save of the company details page; the row the update returns carries what was sent. */
async function save(body: Record<string, unknown>) {
  enqueueMany([
    { data: STORED }, // the stored row
    { data: { ...STORED, ...body } }, // update ... returning
    HAS_DEADLINES,
  ])
  const response = await PUT(createMockRequest('/api/settings', { method: 'PUT', body }), {
    params: Promise.resolve({}),
  })
  const { status, body: answer } = await parseJsonResponse<Record<string, unknown>>(response)
  return { status, answer, updates: findCalls('company_settings', 'update') }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  reset()
  scb.lookupByOrgNumber.mockResolvedValue({ found: true, facts: [{ field: 'seat', value: { municipality: 'Göteborg' } }] })
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  isAdminMock.mockResolvedValue(true)
})

describe('PUT /api/settings: a säte typed over the register\'s', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await PUT(
      createMockRequest('/api/settings', { method: 'PUT', body: { registered_office: 'Mölndal' } }),
      { params: Promise.resolve({}) },
    )
    expect(response.status).toBe(401)
    expect(scb.lookupByOrgNumber).not.toHaveBeenCalled()
  })

  it('returns 400 for a säte longer than the column takes, before the register is asked', async () => {
    const { status, updates } = await save({ registered_office: 'x'.repeat(101) })
    expect(status).toBe(400)
    expect(updates).toHaveLength(0)
    expect(scb.lookupByOrgNumber).not.toHaveBeenCalled()
  })

  it('returns 404 when the company has no settings row, without asking the register', async () => {
    enqueueMany([
      { data: null }, // the stored row: none
      { data: null, error: { code: 'PGRST116', message: 'no rows' } }, // update ... single
    ])
    const response = await PUT(
      createMockRequest('/api/settings', { method: 'PUT', body: { registered_office: 'Mölndal' } }),
      { params: Promise.resolve({}) },
    )
    expect(response.status).toBe(404)
    // No org number to ask about: nothing is known of the company.
    expect(scb.lookupByOrgNumber).not.toHaveBeenCalled()
  })

  it('saves the typed säte and answers what the register says, for the note under the field', async () => {
    const { status, answer, updates } = await save({ registered_office: 'Mölndal', company_name: 'Exempelbolaget AB' })
    expect(status).toBe(200)
    expect(updates).toHaveLength(1)
    expect(answer.data).toMatchObject({ registered_office: 'Mölndal' })
    expect(answer.warnings).toEqual([
      expect.objectContaining({
        code: 'REGISTERED_OFFICE_DIFFERS_FROM_REGISTER',
        registered_office: 'Mölndal',
        register_registered_office: 'Göteborg',
      }),
    ])
  })

  it('answers no warnings when the page resends the stored säte with another change', async () => {
    const { status, answer } = await save({ registered_office: 'Göteborg', company_name: 'Exempelbolaget Nya AB' })
    expect(status).toBe(200)
    expect(answer).not.toHaveProperty('warnings')
    expect(scb.lookupByOrgNumber).not.toHaveBeenCalled()
  })

  it('answers no warnings when the register gives no säte for the company', async () => {
    scb.lookupByOrgNumber.mockResolvedValue({ found: false, facts: [] })
    const { status, answer, updates } = await save({ registered_office: 'Mölndal' })
    expect(status).toBe(200)
    expect(updates).toHaveLength(1)
    expect(answer).not.toHaveProperty('warnings')
  })
})
