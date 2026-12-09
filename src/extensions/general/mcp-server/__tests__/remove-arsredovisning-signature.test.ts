/**
 * gnubok_remove_arsredovisning_signature: the refusal an agent gets when
 * nothing can be removed. The service answers ARSREDOVISNING_SIGNER_ROSTER_LOCKED
 * for every signature_id that is not on the roster and for the last signer
 * on it whom the locked version has (v1 keeps that answer). The binding's refusal hook says
 * what is known instead, points at the tool that lists the roster when the
 * key may call it, and says that the person who signs instead is added first.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { tools } from '../server'

const removeSigner = tools.find((t) => t.name === 'gnubok_remove_arsredovisning_signature')!

const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SIGNATURE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

async function stage(removable: { role: string; signer_name: string } | null, keyScopes?: string[]) {
  const mock = createQueuedMockSupabase()
  // remove_annual_report_signer_preview: who the removal takes off the roster, no row when nobody.
  mock.enqueue({ data: removable ? [removable] : [], error: null })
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
  it('says no signer with that id can be removed from the roster, and points at the list tool', async () => {
    const { result, mock } = await stage(null, ['bookkeeping:write', 'reports:read'])

    expect(result).toBeInstanceOf(Error)
    const err = result as Error & { code?: string; remediation?: { tool?: string; args?: Record<string, unknown> } }
    // The same code v1 answers, so an agent branching on it is unaffected.
    expect(err.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
    expect(err.message).toContain(`No signer with signature_id ${SIGNATURE_ID} can be removed from the roster of fiscal period ${PERIOD_ID}`)
    expect(err.message).toMatch(/may be wrong, already removed, in another fiscal period, signed or declined while unbound, or bound to a version older than the last locked one; the person may be on a version filed or registered at Bolagsverket, which keeps its signers; or the person is the last signer on the roster and the locked version has them/)
    expect(err.remediation).toMatchObject({
      tool: 'gnubok_list_arsredovisning_signatories',
      args: { fiscal_period_id: PERIOD_ID },
    })
    // The last signer on the roster, whom the locked version has: the person who signs instead is added first.
    expect((err.remediation as { description: string }).description).toMatch(
      /add the person who signs instead with gnubok_add_arsredovisning_signature first, then remove this one/,
    )
    // Re-adding the remaining signers is no longer the way: the roster starts from the locked one.
    expect(JSON.stringify(err.remediation)).not.toMatch(/every remaining signer/)
    // The dry run asked the read-only preview, never the removal itself.
    expect(mock.supabase.rpc).toHaveBeenCalledWith('remove_annual_report_signer_preview', {
      p_company_id: 'company-1',
      p_fiscal_period_id: PERIOD_ID,
      p_signature_id: SIGNATURE_ID,
    })
    expect(mock.supabase.rpc).not.toHaveBeenCalledWith('remove_annual_report_signer', expect.anything())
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
