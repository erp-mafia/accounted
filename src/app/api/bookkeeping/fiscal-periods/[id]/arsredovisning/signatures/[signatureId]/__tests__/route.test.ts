import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'
const SIGNATURE_1 = '81428555-f869-5e97-a025-1eada1aef99b'

const requireAuthMock = vi.fn()
const requireWriteMock = vi.fn()
const createServiceClientMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => createServiceClientMock(),
}))

import { DELETE, PATCH } from '../route'

const versionId = '123e4567-e89b-12d3-a456-426614174000'
const params = {
  params: Promise.resolve({ id: PERIOD_1, signatureId: SIGNATURE_1 }),
}
const signedBody = {
  status: 'signed',
  annual_report_version_id: versionId,
  signing_method: 'paper_original',
  evidence_reference: 'archive:A-1',
  signed_at: '2026-03-01T10:00:00.000Z',
}

function setup() {
  const mock = createQueuedMockSupabase()
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1' },
    supabase: mock.supabase,
    error: null,
  })
  createServiceClientMock.mockReturnValue(mock.supabase)
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('annual report signature transition', () => {
  it('returns 401 without authentication', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect(
      (
        await PATCH(
          createMockRequest('/x', { method: 'PATCH', body: signedBody }),
          params,
        )
      ).status,
    ).toBe(401)
  })

  it('returns 400 when signed evidence is missing', async () => {
    setup()
    const response = await PATCH(
      createMockRequest('/x', { method: 'PATCH', body: { status: 'signed' } }),
      params,
    )
    expect(response.status).toBe(400)
  })

  it('returns 400 for a free-text evidence reference', async () => {
    setup()
    const response = await PATCH(
      createMockRequest('/x', {
        method: 'PATCH',
        body: { ...signedBody, evidence_reference: 'Original i arkiv A-1' },
      }),
      params,
    )
    expect(response.status).toBe(400)
  })

  it('returns 409 when the version is not ready for signature', async () => {
    const { enqueue } = setup()
    enqueue({ data: null })
    const response = await PATCH(
      createMockRequest('/x', { method: 'PATCH', body: signedBody }),
      params,
    )
    expect(response.status).toBe(409)
  })

  it('refuses bankid typed by hand: only the BankID signing in Accounted sets it', async () => {
    setup()
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: { ...signedBody, signing_method: 'bankid' } }), params),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('SIGNING_METHOD_RESERVED')
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  it('refuses evidence by hand on a version that already carries a BankID signature, also after its request was cancelled', async () => {
    const { enqueue } = setup()
    enqueue({ data: [] })
    enqueue({ data: { id: versionId, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' } })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Styrelseledamot' } })
    // The version's signed slots: one filled by a BankID signature.
    enqueue({ data: [{ role: 'Styrelseledamot', signing_method: 'bankid' }] })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNING_TRACK_MIXED')
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  describe("the board's medium (ÅRL 2 kap. 5 och 7 §§)", () => {
    const pendingBoard = { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Styrelseledamot' }
    const electronicBody = { ...signedBody, signing_method: 'advanced_e_signature', evidence_reference: 'receipt:esign-1' }

    /** Up to the version's signed slots: no BankID request covers the slot, the version, the board slot. */
    function boardSlot(enqueue: (result: { data?: unknown }) => void, signedSlots: unknown[]) {
      enqueue({ data: [] })
      enqueue({ data: { id: versionId, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' } })
      enqueue({ data: pendingBoard })
      enqueue({ data: signedSlots })
    }

    it('refuses an e-signature for a board member when another signed the paper original', async () => {
      const { enqueue, findCall } = setup()
      boardSlot(enqueue, [{ role: 'Styrelseledamot', signing_method: 'paper_original' }])
      const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: electronicBody }), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('ARSREDOVISNING_BOARD_MEDIUM_MIXED')
      expect(body.error.message).toMatch(/ÅRL 2 kap\. 5 och 7 §§/)
      expect(findCall('arsredovisning_signature_requests', 'update')).toBeUndefined()
      expect(createServiceClientMock).not.toHaveBeenCalled()
    })

    it('refuses a paper signature for a board member when another signed electronically in another service', async () => {
      const { enqueue } = setup()
      boardSlot(enqueue, [{ role: 'Verkställande direktör', signing_method: 'advanced_e_signature' }])
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('ARSREDOVISNING_BOARD_MEDIUM_MIXED')
      expect(createServiceClientMock).not.toHaveBeenCalled()
    })

    it('records a board signature in the medium the board already signed in', async () => {
      const { enqueue, findCall } = setup()
      boardSlot(enqueue, [{ role: 'Styrelseledamot', signing_method: 'advanced_e_signature' }])
      // No version of the period was locked after it.
      enqueue({ data: [] })
      enqueue({ data: { id: SIGNATURE_1, status: 'signed', signing_method: 'advanced_e_signature' } })
      const { status } = await parseJsonResponse(await PATCH(createMockRequest('/x', { method: 'PATCH', body: electronicBody }), params))
      expect(status).toBe(200)
      expect(findCall('arsredovisning_signature_requests', 'update')?.[0]).toMatchObject({
        status: 'signed',
        signing_method: 'advanced_e_signature',
      })
    })
  })

  describe("the revisor's påteckning", () => {
    const pendingRevisor = { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Auktoriserad revisor' }
    const bankidBoard = [
      { role: 'Styrelseledamot', status: 'signed', signing_method: 'bankid', pateckning_opinion: null, pateckning_firm_name: null },
      { role: 'Verkställande direktör', status: 'signed', signing_method: 'bankid', pateckning_opinion: null, pateckning_firm_name: null },
      { role: 'Auktoriserad revisor', status: 'pending', signing_method: null, pateckning_opinion: null, pateckning_firm_name: null },
    ]
    const electronicBody = { ...signedBody, signing_method: 'advanced_e_signature', evidence_reference: 'receipt:esign-1' }

    /** Up to the påteckning gate: no BankID request covers the slot, the version, the revisor's slot, no later lock. */
    function revisorSlot(enqueue: (result: { data?: unknown }) => void) {
      enqueue({ data: [] })
      enqueue({ data: { id: versionId, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' } })
      enqueue({ data: pendingRevisor })
      enqueue({ data: [] })
    }

    it('records an electronic påteckning on a version the board signed with BankID, and freezes the opinion on the slot', async () => {
      const { enqueue, findCall } = setup()
      revisorSlot(enqueue)
      // No BankID-track query for a revisor: the next result is the gate's read of the version's slots.
      enqueue({ data: bankidBoard })
      enqueue({ data: { auditor_report_required: true, auditor_firm_name: ' Revisionsbyrån AB ', auditor_opinion: 'unmodified' } })
      enqueue({
        data: { id: SIGNATURE_1, company_id: 'company-1', fiscal_period_id: PERIOD_1, status: 'signed', signing_method: 'advanced_e_signature' },
      })
      const { status, body } = await parseJsonResponse<{ data: { status: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: electronicBody }), params),
      )
      expect(status).toBe(200)
      expect(body.data.status).toBe('signed')
      expect(findCall('arsredovisning_signature_requests', 'update')?.[0]).toMatchObject({
        status: 'signed',
        signing_method: 'advanced_e_signature',
        pateckning_opinion: 'unmodified',
        pateckning_firm_name: 'Revisionsbyrån AB',
      })
    })

    it('refuses a paper påteckning on a version the board signed electronically (ÅRL 2 kap. 5 och 7 §§)', async () => {
      const { enqueue } = setup()
      revisorSlot(enqueue)
      enqueue({ data: bankidBoard })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('ARSREDOVISNING_PATECKNING_MEDIUM_MIXED')
      expect(createServiceClientMock).not.toHaveBeenCalled()
    })

    it('refuses an electronic påteckning on a paper original', async () => {
      const { enqueue } = setup()
      revisorSlot(enqueue)
      enqueue({
        data: [
          { role: 'Styrelseledamot', status: 'signed', signing_method: 'paper_original', pateckning_opinion: null, pateckning_firm_name: null },
          { role: 'Auktoriserad revisor', status: 'pending', signing_method: null, pateckning_opinion: null, pateckning_firm_name: null },
        ],
      })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: electronicBody }), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('ARSREDOVISNING_PATECKNING_MEDIUM_MIXED')
    })

    it('refuses the påteckning before the whole board has signed', async () => {
      const { enqueue } = setup()
      revisorSlot(enqueue)
      enqueue({
        data: [
          { role: 'Styrelseledamot', status: 'signed', signing_method: 'paper_original', pateckning_opinion: null, pateckning_firm_name: null },
          { role: 'Styrelseledamot', status: 'pending', signing_method: null, pateckning_opinion: null, pateckning_firm_name: null },
          { role: 'Auktoriserad revisor', status: 'pending', signing_method: null, pateckning_opinion: null, pateckning_firm_name: null },
        ],
      })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('ARSREDOVISNING_PATECKNING_BEFORE_BOARD')
    })

    it('refuses the påteckning while the revisionsberättelse\'s opinion is unanswered', async () => {
      const { enqueue } = setup()
      revisorSlot(enqueue)
      enqueue({ data: bankidBoard })
      enqueue({ data: { auditor_report_required: true, auditor_firm_name: null, auditor_opinion: null } })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await PATCH(createMockRequest('/x', { method: 'PATCH', body: electronicBody }), params),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('ARSREDOVISNING_PATECKNING_OPINION_MISSING')
      expect(createServiceClientMock).not.toHaveBeenCalled()
    })

    it("gives a second revisor the påteckning the first one froze, not the profile's", async () => {
      const { enqueue, findCall } = setup()
      revisorSlot(enqueue)
      enqueue({
        data: [
          { role: 'Styrelseledamot', status: 'signed', signing_method: 'paper_original', pateckning_opinion: null, pateckning_firm_name: null },
          { role: 'Huvudansvarig revisor', status: 'signed', signing_method: 'paper_original', pateckning_opinion: 'modified', pateckning_firm_name: 'Revisionsbyrån AB' },
          { role: 'Auktoriserad revisor', status: 'pending', signing_method: null, pateckning_opinion: null, pateckning_firm_name: null },
        ],
      })
      // No profile read: the next result is the recorded slot.
      enqueue({ data: { id: SIGNATURE_1, status: 'signed', signing_method: 'paper_original' } })
      const { status } = await parseJsonResponse(await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params))
      expect(status).toBe(200)
      expect(findCall('arsredovisning_signature_requests', 'update')?.[0]).toMatchObject({
        pateckning_opinion: 'modified',
        pateckning_firm_name: 'Revisionsbyrån AB',
      })
    })
  })

  it('refuses evidence by hand on a slot a BankID signing request covers', async () => {
    const { enqueue } = setup()
    enqueue({ data: [{ signing_request_id: 'request-1', status: 'pending' }] })
    enqueue({ data: [{ id: 'request-1' }] })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNING_TRACK_MIXED')
  })

  it('refuses a signature on a version a later lock replaced: the later version is signed', async () => {
    const { enqueue, findCall } = setup()
    // No BankID signing request covers the slot (slotCoveredByBankIdSigning).
    enqueue({ data: [] })
    enqueue({ data: { id: versionId, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' } })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Styrelseledamot' } })
    // No slot of the version carries a BankID signature.
    enqueue({ data: [] })
    // A draft saved between two locks left this version out for signature next to the later one.
    enqueue({ data: [{ id: 'version-3', version_number: 3 }] })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; details: Record<string, unknown> } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_VERSION_REPLACED')
    expect(body.error.message).toMatch(/nyare låst version/)
    expect(body.error.details).toMatchObject({ replaced_by_version_id: 'version-3', replaced_by_version_number: 3 })
    expect(findCall('annual_report_versions', 'gt')).toEqual(['finalized_at', '2026-03-01T08:00:00.000Z'])
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  it('refuses a signature on a slot no version has bound: the roster changed after the lock', async () => {
    const { enqueue, findCall } = setup()
    // No BankID signing request covers the slot (slotCoveredByBankIdSigning).
    enqueue({ data: [] })
    enqueue({ data: { id: versionId, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' } })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: null, status: 'pending', role: 'Styrelseledamot' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_CHANGED')
    expect(findCall('arsredovisning_signature_requests', 'update')).toBeUndefined()
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  it('says the roster changed, not the signing track, for an unbound slot on a version that carries a BankID signature', async () => {
    const { enqueue, findCalls } = setup()
    enqueue({ data: [] })
    enqueue({ data: { id: versionId, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' } })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: null, status: 'pending', role: 'Styrelseledamot' } })
    // What the version's signed slots would answer: one signed with BankID.
    enqueue({ data: [{ role: 'Styrelseledamot', signing_method: 'bankid' }] })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: signedBody }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_CHANGED')
    // The slot's binding is decided first: the version's signed slots are never read.
    expect(findCalls('arsredovisning_signature_requests', 'eq').filter(([column, value]) => column === 'status' && value === 'signed')).toHaveLength(0)
  })

  it('refuses a decline on a slot no version has bound: the person would leave the roster the next lock binds', async () => {
    const { enqueue, findCall } = setup()
    // No BankID signing request covers the slot (slotCoveredByBankIdSigning).
    enqueue({ data: [] })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: null } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: { status: 'declined' } }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_CHANGED')
    expect(findCall('arsredovisning_signature_requests', 'update')).toBeUndefined()
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  it('declines a slot the locked version has bound, and the write reaches no unbound slot', async () => {
    const { enqueue, findCall } = setup()
    enqueue({ data: [] })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: versionId } })
    enqueue({ data: { id: SIGNATURE_1, status: 'declined', annual_report_version_id: versionId } })
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(
      await PATCH(createMockRequest('/x', { method: 'PATCH', body: { status: 'declined' } }), params),
    )
    expect(status).toBe(200)
    expect(body.data.status).toBe('declined')
    expect(findCall('arsredovisning_signature_requests', 'update')?.[0]).toEqual({ status: 'declined' })
    expect(findCall('arsredovisning_signature_requests', 'not')).toEqual(['annual_report_version_id', 'is', null])
  })

  it('stores version-bound signature evidence', async () => {
    const { enqueue } = setup()
    // No BankID signing request covers the slot (slotCoveredByBankIdSigning).
    enqueue({ data: [] })
    enqueue({
      data: {
        id: versionId,
        status: 'ready_for_signature',
        finalized_at: '2026-03-01T08:00:00.000Z',
      },
    })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Styrelseledamot' } })
    // No slot of the version carries a BankID signature.
    enqueue({ data: [] })
    // No version of the period was locked after it.
    enqueue({ data: [] })
    enqueue({
      data: {
        id: SIGNATURE_1,
        company_id: 'company-1',
        fiscal_period_id: PERIOD_1,
        status: 'signed',
        signing_method: 'paper_original',
        evidence_reference: 'archive:A-1',
      },
    })
    const { status, body } = await parseJsonResponse<{
      data: { status: string; evidence_reference: string }
    }>(
      await PATCH(
        createMockRequest('/x', { method: 'PATCH', body: signedBody }),
        params,
      ),
    )
    expect(status).toBe(200)
    expect(body.data.status).toBe('signed')
    expect(body.data.evidence_reference).toBe('archive:A-1')
    expect(createServiceClientMock).toHaveBeenCalledOnce()
  })

  it('rejects a signature date before the version was finalized', async () => {
    const { enqueue } = setup()
    // No BankID signing request covers the slot (slotCoveredByBankIdSigning).
    enqueue({ data: [] })
    enqueue({
      data: {
        id: versionId,
        status: 'ready_for_signature',
        finalized_at: '2026-03-02T08:00:00.000Z',
      },
    })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Styrelseledamot' } })
    // No slot of the version carries a BankID signature.
    enqueue({ data: [] })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(
        createMockRequest('/x', { method: 'PATCH', body: signedBody }),
        params,
      ),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNATURE_DATE_INVALID')
    expect(createServiceClientMock).not.toHaveBeenCalled()
  })

  it('rejects a future signature date', async () => {
    const { enqueue } = setup()
    // No BankID signing request covers the slot (slotCoveredByBankIdSigning).
    enqueue({ data: [] })
    enqueue({
      data: {
        id: versionId,
        status: 'ready_for_signature',
        finalized_at: '2026-03-01T08:00:00.000Z',
      },
    })
    enqueue({ data: { id: SIGNATURE_1, annual_report_version_id: versionId, status: 'pending', role: 'Styrelseledamot' } })
    // No slot of the version carries a BankID signature.
    enqueue({ data: [] })
    const response = await PATCH(
      createMockRequest('/x', {
        method: 'PATCH',
        body: { ...signedBody, signed_at: '2999-03-01T10:00:00.000Z' },
      }),
      params,
    )
    expect(response.status).toBe(400)
  })
})

describe('annual report draft signer removal', () => {
  it('returns 401 without authentication', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await DELETE(createMockRequest('/x', { method: 'DELETE' }), params)).status).toBe(401)
  })

  it('returns 409 when nothing on the roster can be removed under that id', async () => {
    const { enqueue } = setup()
    // remove_annual_report_signer answers no row: not on the roster, or its last signer whom the locked version has.
    enqueue({ data: [], error: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
  })

  it('removes a signer through the database, whether the slot is unbound or bound by the last locked version', async () => {
    const { enqueue, supabase, findCall } = setup()
    enqueue({ data: [{ role: 'Styrelseledamot', signer_name: 'Anna Andersson' }], error: null })
    expect((await DELETE(createMockRequest('/x', { method: 'DELETE' }), params)).status).toBe(204)
    // The database decides, copies the locked roster when needed and deletes the unbound slot: the door deletes no row.
    expect(supabase.rpc).toHaveBeenCalledWith('remove_annual_report_signer', {
      p_company_id: 'company-1',
      p_fiscal_period_id: PERIOD_1,
      p_signature_id: SIGNATURE_1,
      p_user_id: 'user-1',
    })
    expect(findCall('arsredovisning_signature_requests', 'delete')).toBeUndefined()
  })

  it('removes an unbound pending slot as before when the code is deployed ahead of its migration', async () => {
    const { enqueue, findCall } = setup()
    // PostgREST knows no remove_annual_report_signer yet.
    enqueue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.remove_annual_report_signer' } })
    enqueue({ data: { role: 'Styrelseledamot', signer_name: 'Anna Andersson' } })
    expect((await DELETE(createMockRequest('/x', { method: 'DELETE' }), params)).status).toBe(204)
    expect(findCall('arsredovisning_signature_requests', 'delete')).toBeDefined()
    expect(findCall('arsredovisning_signature_requests', 'is')).toEqual(['annual_report_version_id', null])
  })

  it('answers 409 for a bound slot when the code is deployed ahead of its migration', async () => {
    const { enqueue } = setup()
    enqueue({ data: null, error: { code: '42883', message: 'function public.remove_annual_report_signer does not exist' } })
    // The delete is scoped to an unbound pending slot: a bound one matches nothing.
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await DELETE(createMockRequest('/x', { method: 'DELETE' }), params),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
  })
})
