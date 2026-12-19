/**
 * Sending the inventeringslista for BankID signing: the month's signing quota
 * and the signer are checked before the list is archived, so a refusal
 * leaves no archived PDF.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import type { StockCountRecord } from '../register'

const mocks = vi.hoisted(() => ({
  service: null as unknown,
  uploadDocument: vi.fn(),
  usageGateRefusal: vi.fn(),
  createSigningRequest: vi.fn(),
  signingStartRefusal: vi.fn(),
  loadStockCountRecord: vi.fn(),
  loadStockCountRows: vi.fn(),
  loadFiscalPeriod: vi.fn(),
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
vi.mock('../register', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../register')>()),
  loadStockCountRecord: mocks.loadStockCountRecord,
  loadStockCountRows: mocks.loadStockCountRows,
  loadFiscalPeriod: mocks.loadFiscalPeriod,
}))
vi.mock('../pdf', () => ({
  renderStockCountPdf: vi.fn(async () => Buffer.from('%PDF-1.7')),
  stockCountPdfFilename: () => 'inventeringslista.pdf',
}))

import { requestStockCountBankIdSignature } from '../signing'

const COMPANY = 'company-1'
const USER = 'user-1'

const RECORD: StockCountRecord = {
  id: 'count-1',
  company_id: COMPANY,
  fiscal_period_id: 'period-1',
  balance_date: '2026-12-31',
  count_date: '2026-12-31',
  roll_forward_note: null,
  note: null,
  status: 'draft',
  signer_name: null,
  signed_at: null,
  signed_document_id: null,
  signing_request_id: null,
  journal_entry_id: null,
  booked_at: null,
  created_at: '2027-01-02T08:00:00Z',
  updated_at: '2027-01-02T08:00:00Z',
}
const ROW = {
  id: 'row-1', position: 1, article_id: null, description: 'Kaffe', category: 'goods_for_resale', unit: 'st',
  quantity: 10, unit_cost: 100, write_down_percent: 10, value: 900,
}

let service: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  vi.clearAllMocks()
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
  const own = createTableMockSupabase({
    company_settings: { data: { company_name: 'Test AB', org_number: '5560000000' } },
    inventory_counts: { data: null },
  })
  ctx = { supabase: own.supabase as never, companyId: COMPANY, userId: USER, log }
  service = createTableMockSupabase({ company_members: { data: [] } })
  mocks.service = service.supabase
  mocks.signingStartRefusal.mockResolvedValue(null)
  mocks.loadStockCountRecord.mockResolvedValue(RECORD)
  mocks.loadStockCountRows.mockResolvedValue([ROW])
  mocks.loadFiscalPeriod.mockResolvedValue({ id: 'period-1', period_start: '2026-01-01', period_end: '2026-12-31' })
  mocks.uploadDocument.mockResolvedValue({ id: 'document-1' })
  mocks.usageGateRefusal.mockResolvedValue(null)
  // What the real call answers for a signer who is not a member of the company.
  mocks.createSigningRequest.mockResolvedValue({ ok: false, code: 'SIGNING_SIGNERS_INVALID', details: { reason: 'not_a_member' } })
})

describe('requestStockCountBankIdSignature', () => {
  it('refuses a signer who is not a member before the list is archived', async () => {
    const outcome = await requestStockCountBankIdSignature(ctx, 'count-1', { signerName: 'Anna Svensson', email: 'anna@example.se' })
    expect(outcome).toEqual({ ok: false, code: 'SIGNING_SIGNERS_INVALID', details: { reason: 'not_a_member' } })
    expect(mocks.uploadDocument).not.toHaveBeenCalled()
    expect(mocks.createSigningRequest).not.toHaveBeenCalled()
  })

  it("refuses past the month's signing quota before the list is archived", async () => {
    const quota = { ok: false, code: 'USAGE_SUBSCRIPTION_REQUIRED', details: { kind: 'signing' } }
    mocks.usageGateRefusal.mockResolvedValue(quota)
    mocks.createSigningRequest.mockResolvedValue(quota)
    service.setTable('company_members', { data: [{ user_id: USER }] })
    service.setTable('bankid_identities', { data: null })
    const outcome = await requestStockCountBankIdSignature(ctx, 'count-1', { signerName: 'Anna Svensson' })
    expect(outcome).toEqual(quota)
    expect(mocks.usageGateRefusal).toHaveBeenCalledWith(expect.anything(), COMPANY, 'signing')
    expect(mocks.uploadDocument).not.toHaveBeenCalled()
    expect(mocks.createSigningRequest).not.toHaveBeenCalled()
  })

  it('stops before the list is archived when the signer cannot be read', async () => {
    service.setTable('company_members', { data: null, error: { message: 'statement timeout' } })
    await expect(requestStockCountBankIdSignature(ctx, 'count-1', { signerName: 'Anna Svensson' })).rejects.toMatchObject({ message: 'statement timeout' })
    expect(mocks.uploadDocument).not.toHaveBeenCalled()
  })

  it('archives the list and sends it for signing when the signer holds', async () => {
    service.setTable('company_members', { data: [{ user_id: USER }] })
    service.setTable('bankid_identities', { data: null })
    mocks.createSigningRequest.mockResolvedValue({ ok: true, data: { signing_request_id: 'request-1' } })
    const outcome = await requestStockCountBankIdSignature(ctx, 'count-1', { signerName: ' Anna Svensson ', email: 'anna@example.se' })
    expect(outcome).toMatchObject({ ok: true })
    expect(mocks.uploadDocument).toHaveBeenCalledTimes(1)
    expect(mocks.createSigningRequest).toHaveBeenCalledWith(ctx, expect.objectContaining({
      documentId: 'document-1',
      signers: [{ name: 'Anna Svensson', email: 'anna@example.se', roleLabel: null, userId: USER }],
    }))
  })
})
