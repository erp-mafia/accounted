/**
 * Sending the minutes for BankID signing: the month's signing quota and the
 * signers are checked before the minutes are archived, so a refusal leaves no
 * archived PDF.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

const mocks = vi.hoisted(() => ({
  service: null as unknown,
  uploadDocument: vi.fn(),
  usageGateRefusal: vi.fn(),
  createSigningRequest: vi.fn(),
  signingStartRefusal: vi.fn(),
  loadMeetingRecord: vi.fn(),
  loadDecisionRecords: vi.fn(),
  registerEffectsRefusal: vi.fn(),
  buildMeetingView: vi.fn(),
  loadRegisterParties: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mocks.service }))
vi.mock('@/lib/usage/gate', () => ({ usageGateRefusal: mocks.usageGateRefusal }))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument: mocks.uploadDocument,
}))
vi.mock('@/lib/signing/requests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/signing/requests')>()),
  createSigningRequest: mocks.createSigningRequest,
  signingStartRefusal: mocks.signingStartRefusal,
}))
vi.mock('../store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store')>()),
  loadMeetingRecord: mocks.loadMeetingRecord,
  loadDecisionRecords: mocks.loadDecisionRecords,
}))
vi.mock('../effects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../effects')>()),
  registerEffectsRefusal: mocks.registerEffectsRefusal,
}))
vi.mock('../view', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../view')>()),
  buildMeetingView: mocks.buildMeetingView,
}))
vi.mock('../../people', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../people')>()),
  loadRegisterParties: mocks.loadRegisterParties,
}))
vi.mock('../../session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session')>()),
  companyForPdf: vi.fn(async () => ({ name: 'Test AB', org_number: '5560000000' })),
}))
vi.mock('../minutes-pdf-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../minutes-pdf-data')>()),
  buildMinutesPdfData: vi.fn(() => ({})),
}))
vi.mock('../minutes-pdf', () => ({ renderMinutesPdf: vi.fn(async () => Buffer.from('%PDF-1.7')) }))

import { requestMeetingSignatures } from '../signing'

const COMPANY = 'company-1'
const VIEW = {
  kind: 'styrelsemote',
  title: 'Protokoll fört vid styrelsemöte',
  sequence_number: 4,
  meeting_date: '2027-03-01',
  signers: [
    { party_id: 'party-a', name: 'Anna Svensson', role_label: 'Ordförande', has_email: true },
    { party_id: 'party-b', name: 'Bo Berg', role_label: 'Justerare', has_email: true },
  ],
}

let ctx: OperationContext

beforeEach(() => {
  vi.clearAllMocks()
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
  const own = createTableMockSupabase({ corporate_meetings: { data: null } })
  ctx = { supabase: own.supabase as never, companyId: COMPANY, userId: 'user-1', log }
  mocks.service = createTableMockSupabase().supabase
  mocks.signingStartRefusal.mockResolvedValue(null)
  mocks.loadMeetingRecord.mockResolvedValue({ id: 'meeting-1', status: 'held', signing_request_id: null, meeting_date: '2027-03-01' })
  mocks.loadDecisionRecords.mockResolvedValue([])
  mocks.registerEffectsRefusal.mockResolvedValue(null)
  mocks.buildMeetingView.mockResolvedValue(VIEW)
  mocks.uploadDocument.mockResolvedValue({ id: 'document-1' })
  mocks.usageGateRefusal.mockResolvedValue(null)
  // The register gives both signers one address: what the real call answers.
  mocks.loadRegisterParties.mockResolvedValue(new Map([
    ['party-a', { email: 'styrelsen@example.se' }],
    ['party-b', { email: 'styrelsen@example.se' }],
  ]))
  mocks.createSigningRequest.mockResolvedValue({ ok: false, code: 'SIGNING_SIGNERS_INVALID', details: { reason: 'duplicate_email' } })
})

describe('requestMeetingSignatures', () => {
  it('refuses signers who share an address before the minutes are archived', async () => {
    const outcome = await requestMeetingSignatures(ctx, 'meeting-1')
    expect(outcome).toEqual({ ok: false, code: 'SIGNING_SIGNERS_INVALID', details: { reason: 'duplicate_email' } })
    expect(mocks.uploadDocument).not.toHaveBeenCalled()
    expect(mocks.createSigningRequest).not.toHaveBeenCalled()
  })

  it("refuses past the month's signing quota before the minutes are archived", async () => {
    const quota = { ok: false, code: 'USAGE_SUBSCRIPTION_REQUIRED', details: { kind: 'signing' } }
    mocks.usageGateRefusal.mockResolvedValue(quota)
    mocks.createSigningRequest.mockResolvedValue(quota)
    mocks.loadRegisterParties.mockResolvedValue(new Map([['party-a', { email: 'anna@example.se' }], ['party-b', { email: null }]]))
    const outcome = await requestMeetingSignatures(ctx, 'meeting-1')
    expect(outcome).toEqual(quota)
    expect(mocks.usageGateRefusal).toHaveBeenCalledWith(expect.anything(), COMPANY, 'signing')
    expect(mocks.uploadDocument).not.toHaveBeenCalled()
    expect(mocks.createSigningRequest).not.toHaveBeenCalled()
  })

  it('archives the minutes and sends them for signing when the signers hold', async () => {
    mocks.loadRegisterParties.mockResolvedValue(new Map([['party-a', { email: 'anna@example.se' }], ['party-b', { email: null }]]))
    mocks.createSigningRequest.mockResolvedValue({ ok: true, data: { signing_request_id: 'request-1' } })
    const outcome = await requestMeetingSignatures(ctx, 'meeting-1')
    expect(outcome).toMatchObject({ ok: true })
    expect(mocks.uploadDocument).toHaveBeenCalledWith(expect.anything(), 'user-1', COMPANY, expect.objectContaining({ name: 'Protokoll_styrelsemote_nr_4_2027-03-01.pdf' }), expect.anything())
    expect(mocks.createSigningRequest).toHaveBeenCalledWith(ctx, expect.objectContaining({
      documentId: 'document-1',
      signers: [
        { name: 'Anna Svensson', email: 'anna@example.se', roleLabel: 'Ordförande' },
        { name: 'Bo Berg', email: null, roleLabel: 'Justerare' },
      ],
    }))
  })
})
