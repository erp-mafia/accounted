/**
 * gnubok_update_company_settings and the register's note about a typed säte
 * (lib/company/registered-office-warning.ts), from the dry run to the
 * approval.
 *
 * The register (SCB) is asked best effort: it can answer at one call and be
 * silent, late or down at the next. Its note is advisory, so none of that may
 * decide whether a change is staged or committed:
 *   - the dry run and the staging carry the note under preview.register_notes,
 *     which the preview token leaves out, so a staging pinned to a dry run is
 *     never PREVIEW_STALE because the note came or went;
 *   - the approval asks the register nothing and commits the staged change.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

// The register: SCB's lookup by org number, answering the Säteskommun.
const scb = vi.hoisted(() => ({ lookupByOrgNumber: vi.fn() }))
vi.mock('@/lib/parties/scb/config', () => ({
  isScbConfigured: () => true,
  scbConfigFromEnv: () => ({ baseUrl: 'https://scb.test', pfx: Buffer.from(''), passphrase: 'x', timeoutMs: 20_000 }),
}))
vi.mock('@/lib/parties/scb/client', () => ({
  createScbClient: () => ({ lookupByOrgNumber: scb.lookupByOrgNumber }),
}))

import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { tools } from '../server'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OPERATION_ID = '44444444-4444-4444-8444-444444444444'
const updateSettings = tools.find((t) => t.name === 'gnubok_update_company_settings')!

/** An aktiebolag whose säte was filled from the register when it was created. */
const STORED = {
  id: 'cs-1',
  company_id: COMPANY,
  entity_type: 'aktiebolag',
  company_name: 'Exempelbolaget AB',
  org_number: '5560125790',
  registered_office: 'Göteborg',
}
const ARGS = { registered_office: 'Mölndal' }

type Register = 'Göteborg' | 'silent' | 'down'

/** What the register does at the next call: answers a Säteskommun, has no row, or fails. */
function register(state: Register) {
  if (state === 'down') scb.lookupByOrgNumber.mockRejectedValue(new Error('SCB svarade 500'))
  else if (state === 'silent') scb.lookupByOrgNumber.mockResolvedValue({ found: false, facts: [] })
  else scb.lookupByOrgNumber.mockResolvedValue({ found: true, facts: [{ field: 'seat', value: { municipality: state } }] })
}

/** One tool call's database: the stored settings, an owner, and the proposal the staging inserts. */
function db() {
  return createTableMockSupabase({
    company_settings: { data: STORED },
    company_members: { data: { company_id: COMPANY, role: 'owner' } },
    deadlines: { data: null, count: 5 },
    pending_operations: (calls) => {
      const insert = calls.find((c) => c.method === 'insert')
      return { data: insert ? { id: OPERATION_ID, ...(insert.args[0] as object) } : null }
    },
  })
}

type Staged = { staged: boolean; preview_token?: string; preview: Record<string, unknown> }
type StagedRow = { operation_type: string; params: Record<string, unknown>; preview_data: Record<string, unknown> }

async function dryRun(): Promise<Staged> {
  return (await updateSettings.execute({ ...ARGS, dry_run: true }, COMPANY, 'user-1', db().supabase as never)) as Staged
}

/** Stage the change pinned to a dry run's token; the refusal comes back as a value. */
async function stagePinned(previewToken: string | undefined) {
  const mock = db()
  const answer = await updateSettings
    .execute({ ...ARGS, preview_token: previewToken }, COMPANY, 'user-1', mock.supabase as never)
    .then((staged) => staged as Staged, (err: unknown) => err as { code: string })
  return { answer, inserted: mock.payloads('pending_operations', 'insert') as StagedRow[] }
}

/** The approval of the staged proposal, as the commit path runs it. */
async function approve(row: StagedRow) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: { id: OPERATION_ID } }) // the claim
  enqueue({ data: STORED }) // the stored row
  enqueue({ data: { role: 'owner' } }) // the approver's role
  enqueue({ data: { ...STORED, ...ARGS } }) // update ... returning
  enqueue({ data: null, count: 5 }) // system deadlines exist: no self-heal
  enqueue({ data: null }) // finalize
  const pendingOp = {
    id: OPERATION_ID,
    user_id: 'user-1',
    company_id: COMPANY,
    operation_type: row.operation_type,
    status: 'pending',
    title: 'Uppdatera företagsinställningar',
    params: row.params,
    preview_data: row.preview_data,
    result_data: null,
    actor_type: 'api_key',
    actor_id: 'key-1',
    actor_label: 'Agent key',
    risk_level: 'medium',
    agent_metadata: null,
    rejection_category: null,
    rejection_reason: null,
    created_at: '2026-12-12T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-12T00:00:00Z',
  } as unknown as PendingOperation
  const result = await commitPendingOperation(supabase as never, 'user-1', COMPANY, pendingOp)
  return { result, written: findCall('company_settings', 'update')?.[0] }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  register('Göteborg')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('gnubok_update_company_settings: the register\'s note never decides what is staged or committed', () => {
  it('shows the note in the dry run, beside the pinned preview', async () => {
    const answer = await dryRun()
    expect(answer.staged).toBe(false)
    expect(answer.preview_token).toMatch(/^pv1\.[A-Za-z0-9_-]{43}$/)
    expect(answer.preview.registered_office).toBe('Mölndal')
    expect(answer.preview.register_notes).toEqual([
      expect.objectContaining({
        code: 'REGISTERED_OFFICE_DIFFERS_FROM_REGISTER',
        registered_office: 'Mölndal',
        register_registered_office: 'Göteborg',
      }),
    ])
    expect(answer.preview.warnings).toEqual([])
  })

  it.each<[string, Register, Register, Register]>([
    ['the register answers at the dry run, then is silent', 'Göteborg', 'silent', 'silent'],
    ['the register answers at the dry run, then is down', 'Göteborg', 'down', 'down'],
    ['the register is silent at the dry run, then answers', 'silent', 'Göteborg', 'Göteborg'],
    ['the register is down at the dry run, then answers', 'down', 'Göteborg', 'Göteborg'],
    ['the register answers throughout', 'Göteborg', 'Göteborg', 'Göteborg'],
  ])('%s: the pinned staging is not PREVIEW_STALE, and the approval commits', async (_name, atDryRun, atStaging, atApproval) => {
    register(atDryRun)
    const shown = await dryRun()
    expect('register_notes' in shown.preview).toBe(atDryRun === 'Göteborg')

    register(atStaging)
    const { answer, inserted } = await stagePinned(shown.preview_token)
    expect(answer).not.toMatchObject({ code: 'PREVIEW_STALE' })
    expect(answer).toMatchObject({ staged: true })
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ operation_type: 'update_company_settings', params: ARGS })
    // The approver sees what the register said when the proposal was staged.
    expect('register_notes' in inserted[0].preview_data).toBe(atStaging === 'Göteborg')

    register(atApproval)
    scb.lookupByOrgNumber.mockClear()
    const { result, written } = await approve(inserted[0])
    expect(result.status).toBe('committed')
    expect(written).toMatchObject({ registered_office: 'Mölndal' })
    // The commit asks the register nothing: nothing it answers can refuse or delay an approval.
    expect(scb.lookupByOrgNumber).not.toHaveBeenCalled()
  })

  it('commits a staged change while the register never answers, without waiting for it', async () => {
    const { inserted } = await stagePinned((await dryRun()).preview_token)
    scb.lookupByOrgNumber.mockClear()
    scb.lookupByOrgNumber.mockReturnValue(new Promise(() => {}))
    // No fake timers: a commit that waited for the register would hang here until the test times out.
    const { result } = await approve(inserted[0])
    expect(result.status).toBe('committed')
    expect(scb.lookupByOrgNumber).not.toHaveBeenCalled()
  })

  it('still refuses a pinned staging when what the commit would write changed', async () => {
    const shown = await dryRun()
    const mock = db()
    const refusal = await updateSettings
      .execute({ registered_office: 'Kungsbacka', preview_token: shown.preview_token }, COMPANY, 'user-1', mock.supabase as never)
      .then(() => null, (err: unknown) => err as { code: string })
    expect(refusal?.code).toBe('PREVIEW_STALE')
    expect(mock.payloads('pending_operations', 'insert')).toHaveLength(0)
  })
})
