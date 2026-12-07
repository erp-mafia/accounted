/**
 * gnubok_remove_arsredovisning_signature: the refusal an agent gets when the
 * slot cannot be removed. The service answers ARSREDOVISNING_SIGNER_ROSTER_LOCKED
 * for every signature_id that is not a pending slot of this period with no
 * version bound (v1 keeps that answer), so a wrong or stale id read as "the
 * roster is locked". The binding's refusal hook says what is known instead,
 * and points at the tool that lists the slots when the key may call it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { tools } from '../server'

const removeSigner = tools.find((t) => t.name === 'gnubok_remove_arsredovisning_signature')!

const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SIGNATURE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

async function stage(slot: Record<string, unknown> | null, keyScopes?: string[]) {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: slot, error: null }) // the slot: pending, this period, no version bound
  const result = await removeSigner
    .execute(
      { fiscal_period_id: PERIOD_ID, signature_id: SIGNATURE_ID, ...(keyScopes ? { __keyScopes: keyScopes } : {}) },
      'company-1',
      'user-1',
      mock.supabase as never,
    )
    .catch((e: unknown) => e as Error & { code?: string; remediation?: { tool?: string; args?: Record<string, unknown> } })
  return { result, mock }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_remove_arsredovisning_signature: no removable slot with that id', () => {
  it('says no unbound pending slot with that id exists in the period, and points at the list tool', async () => {
    const { result, mock } = await stage(null, ['bookkeeping:write', 'reports:read'])

    expect(result).toBeInstanceOf(Error)
    const err = result as Error & { code?: string; remediation?: { tool?: string; args?: Record<string, unknown> } }
    // The same code v1 answers, so an agent branching on it is unaffected.
    expect(err.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
    expect(err.message).toContain(`No unbound pending signer slot with signature_id ${SIGNATURE_ID} exists in fiscal period ${PERIOD_ID}`)
    expect(err.message).toMatch(/may be wrong, or the slot may be bound to a locked version, signed, declined, already removed or in another fiscal period/)
    expect(err.remediation).toMatchObject({
      tool: 'gnubok_list_arsredovisning_signatories',
      args: { fiscal_period_id: PERIOD_ID },
    })
    // The way to drop a person a locked version has bound: re-add the rest, confirm, lock.
    expect((err.remediation as { description: string }).description).toMatch(
      /add every remaining signer again with gnubok_add_arsredovisning_signature, confirm the roster .*then lock a new version/,
    )
    // Nothing was staged.
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('reaches the agent as message_en with the remediation, and the registry Swedish unchanged', async () => {
    const { result } = await stage(null, ['bookkeeping:write', 'reports:read'])
    const structured = getStructuredError(result)

    expect(structured.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
    expect(structured.message_en).toContain(`signature_id ${SIGNATURE_ID}`)
    expect(structured.message_en).toContain('gnubok_list_arsredovisning_signatories')
    // English without Swedish letters rides message_en; message_sv stays the registry sentence.
    expect(structured.message_sv).toBe(getErrorEntry('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')!.message_sv)
    expect(structured.remediation?.tool).toBe('gnubok_list_arsredovisning_signatories')
  })

  it('does not point a key without reports:read at the list tool', async () => {
    const { result } = await stage(null, ['bookkeeping:write'])
    const err = result as Error & { code?: string; remediation?: { tool?: string; description: string } }

    expect(err.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
    expect(err.message).toContain('lacks the reports:read scope')
    expect(err.remediation?.tool).toBeUndefined()
    expect(err.remediation?.description).toMatch(/annual report page in Accounted/)
  })
})
