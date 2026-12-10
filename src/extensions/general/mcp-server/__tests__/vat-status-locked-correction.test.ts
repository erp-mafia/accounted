/**
 * gnubok_vat_declaration_status after a correction (ändringsdeklaration) of a
 * filed period is locked for signing. The submit tool tells the agent to poll
 * this read once the user has signed, and Skatteverket's /inlamnat answer
 * lists every filing of the period, the one the correction corrects included
 * (lib/skatteverket/inlamnat.ts). Only a filing made after the lock files the
 * locked declaration, as the kvittens cron and the Moms panel read it.
 *
 * The real read service runs here; only Skatteverket's transport, the token
 * pick, the org number, the stored submission state and the filing record
 * are stood in for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { RAML_INLAMNAT_GET, inlamnadUppgift } from '@/tests/fixtures/skatteverket-momsdeklaration'

const mockSkvRequestWithAuth = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, skvRequestWithAuth: (...a: unknown[]) => mockSkvRequestWithAuth(...a) }
})

vi.mock('@/extensions/general/skatteverket/lib/resolve-auth', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    resolveReadAuth: async () => ({ ok: true, auth: { mode: 'user', userId: 'user-1', companyId: 'company-1' }, source: 'user', tokenUserId: 'user-1' }),
  }
})

vi.mock('@/extensions/general/skatteverket/lib/declaration-prep', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, resolveRedovisare: async () => RAML_INLAMNAT_GET[0].redovisare }
})

vi.mock('@/lib/vat/filing-record-store', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, recordVatFilingConfirmed: vi.fn(async () => ({ record: {}, created: true, changed: true })) }
})

const stored = vi.hoisted(() => ({ state: null as unknown }))
vi.mock('@/lib/extensions/context-factory', () => ({
  createExtensionContext: () => ({
    settings: { get: async () => stored.state, set: vi.fn() },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  }),
}))

import { tools } from '../server'
import { createQueuedMockSupabase } from '@/tests/helpers'

const vatStatus = tools.find((t) => t.name === 'gnubok_vat_declaration_status')!

const OCTOBER = { period_type: 'monthly', year: 2026, period: 10 }
const FY_2026 = { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }

/** October 2026 was filed on 12 November; a correction of it was locked for signing on 20 November. */
const ORIGINAL = inlamnadUppgift('K-original', '2026-11-12T08:00:00Z', '202610')
const CORRECTION_LOCKED = JSON.stringify({
  status: 'draft_locked',
  redovisningsperiod: '202610',
  periodType: 'monthly',
  year: 2026,
  period: 10,
  signeringsLank: 'https://skatteverket.se/signera',
  lockedAt: '2026-11-20T09:00:00.000Z',
  kvittenserAtLock: ['K-original'],
})

type StatusAnswer = {
  submitted: unknown
  next?: { description: string; tool: string; args: Record<string, unknown> }
}

/** Skatteverket's /inlamnat answer: the list of every filing of the period. */
function skatteverketLists(filings: unknown[]) {
  mockSkvRequestWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => filings, text: async () => JSON.stringify(filings) })
}

/** The agent's poll; the books are open through the period's last day, so a filed period gets the lock offer. */
async function poll(): Promise<StatusAnswer> {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { bookkeeping_locked_through: null } })
  enqueue({ data: [FY_2026] })
  return (await vatStatus.execute({ ...OCTOBER, state: 'submitted' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as StatusAnswer
}

let prevEnv: string | undefined
beforeEach(() => {
  vi.clearAllMocks()
  prevEnv = process.env.SKATTEVERKET_ENABLED
  process.env.SKATTEVERKET_ENABLED = 'true'
})
afterEach(() => {
  if (prevEnv === undefined) delete process.env.SKATTEVERKET_ENABLED
  else process.env.SKATTEVERKET_ENABLED = prevEnv
})

describe('gnubok_vat_declaration_status: a correction locked for signing over a filed period', () => {
  it('is not called filed while Skatteverket lists only the filing it corrects', async () => {
    stored.state = CORRECTION_LOCKED
    skatteverketLists([ORIGINAL])

    const answer = await poll()

    // Skatteverket's list is passed on as it came ...
    expect(answer.submitted).toEqual([ORIGINAL])
    // ... but the poll tells the agent the correction still waits for the user's signature, and to poll again.
    expect(answer.next?.description).not.toContain('The declaration is filed')
    expect(answer.next).toEqual({
      description: expect.stringMatching(/^Not filed yet: /),
      tool: 'gnubok_vat_declaration_status',
      args: OCTOBER,
    })
  })

  it('is filed once its own filing is listed: the lock is offered as for any filed period', async () => {
    stored.state = CORRECTION_LOCKED
    skatteverketLists([ORIGINAL, inlamnadUppgift('K-correction', '2026-11-21T10:30:00Z', '202610')])

    const answer = await poll()

    expect(answer.next).toMatchObject({
      description: expect.stringContaining('The declaration is filed: ask the user whether to lock the books through 2026-10-31'),
      tool: 'gnubok_update_bookkeeping_lock',
    })
  })

  it('with only the beslut asked for, offers nothing: a beslut cannot say which filing it decided', async () => {
    stored.state = CORRECTION_LOCKED
    mockSkvRequestWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ beslut: 'FASTSTALLT' }), text: async () => '{}' })
    const { supabase } = createQueuedMockSupabase()

    const answer = (await vatStatus.execute({ ...OCTOBER, state: 'decided' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })) as StatusAnswer

    expect(answer).toMatchObject({ submitted: null, decided: { beslut: 'FASTSTALLT' } })
    expect(answer).not.toHaveProperty('next')
  })

  it('a period with no declaration locked in the app is filed by what Skatteverket lists, as before', async () => {
    stored.state = null
    skatteverketLists([ORIGINAL])

    const answer = await poll()

    expect(answer.next).toMatchObject({ tool: 'gnubok_update_bookkeeping_lock' })
  })
})
