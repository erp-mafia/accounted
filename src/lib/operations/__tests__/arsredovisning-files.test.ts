/**
 * The årsredovisning files operation (lib/operations/arsredovisning-files.ts):
 * an MCP-only read that answers links, never bytes. The link service is
 * mocked; its rules are tested in lib/bokslut/arsredovisning/__tests__/
 * download-links.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TOOL_SCOPE_MAP, scopeSatisfied } from '@/lib/auth/scope-catalog'
import type { OperationContext } from '../types'

const mockLinks = vi.fn()
vi.mock('@/lib/bokslut/arsredovisning/download-links', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/arsredovisning/download-links')>()),
  getArsredovisningFileLinks: (...a: unknown[]) => mockLinks(...a),
}))

import { arsredovisningFiles } from '../arsredovisning-files'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const VERSION = '22222222-2222-4222-8222-222222222222'
const DOC = '44444444-4444-4444-8444-444444444444'

function ctx(): OperationContext {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  return { supabase: {} as never, companyId: COMPANY, userId: 'user-1', log: log as never }
}

const ANSWER = {
  fiscal_period_id: PERIOD,
  period: { start: '2026-01-01', end: '2026-12-31' },
  files: [
    {
      kind: 'pdf_draft',
      label: 'Årsredovisning, draft from the books as they are now (PDF)',
      annual_report_version_id: null,
      version_number: null,
      file_name: null,
      content_type: 'application/pdf',
      app_url: `https://app.accounted.se/api/bookkeeping/fiscal-periods/${PERIOD}/arsredovisning/pdf`,
      document_id: null,
      download_url: null,
      download_headers: {},
      expires_at: null,
    },
    {
      kind: 'signed_pdf',
      label: 'Årsredovisning version 2 (signed), signed with BankID: the signed PDF with its signature page',
      annual_report_version_id: VERSION,
      version_number: 2,
      file_name: 'arsredovisning-2026-12-31-signerad.pdf',
      content_type: 'application/pdf',
      app_url: `https://app.accounted.se/api/documents/${DOC}/inline?original=1`,
      document_id: DOC,
      download_url: `https://app.accounted.se/api/storage/sign/documents/documents/${COMPANY}/signed.pdf`,
      download_headers: { Authorization: 'Bearer eyJ.signed.token' },
      expires_at: '2027-03-10T13:00:00.000Z',
    },
  ],
  download_note: 'Give the user app_url: …',
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('arsredovisning.files (gnubok_get_arsredovisning_files)', () => {
  it('is an MCP-only read under reports:read, reached through search', () => {
    const op = arsredovisningFiles
    expect(op).toMatchObject({ id: 'arsredovisning.files', kind: 'read', scope: 'reports:read', risk: 'low' })
    expect(op.http).toBeUndefined()
    expect(op.mcp?.name).toBe('gnubok_get_arsredovisning_files')
    expect(op.mcp?.stage).toBeUndefined()
    expect(op.mcp?.visibility).toBe('search')
    expect(op.mcp!.description!.length).toBeLessThanOrEqual(280)
    expect(TOOL_SCOPE_MAP.gnubok_get_arsredovisning_files).toBe('reports:read')
  })

  // The MCP door's 401/403: a key without reports:read never reaches the read.
  it('is refused to a key without reports:read', () => {
    expect(scopeSatisfied(['invoices:read', 'bookkeeping:write'], TOOL_SCOPE_MAP.gnubok_get_arsredovisning_files)).toBe(false)
    expect(scopeSatisfied(['reports:read'], TOOL_SCOPE_MAP.gnubok_get_arsredovisning_files)).toBe(true)
  })

  it('refuses an input that is not a fiscal period id (the 400)', () => {
    expect(arsredovisningFiles.input.safeParse({ fiscal_period_id: 'period-1' }).success).toBe(false)
    expect(arsredovisningFiles.input.safeParse({ fiscal_period_id: PERIOD, annual_report_version_id: 'v2' }).success).toBe(false)
    expect(arsredovisningFiles.input.safeParse({}).success).toBe(false)
  })

  it('answers the links the service builds, in the documented shape, with no bytes', async () => {
    mockLinks.mockResolvedValue({ ok: true, data: ANSWER })
    const context = ctx()
    const input = arsredovisningFiles.input.parse({ fiscal_period_id: PERIOD, annual_report_version_id: VERSION })

    const outcome = await arsredovisningFiles.run(context, input, { dryRun: false })

    expect(mockLinks).toHaveBeenCalledWith(context, PERIOD, VERSION)
    expect(outcome).toEqual({ ok: true, data: ANSWER })
    expect(arsredovisningFiles.output.parse(ANSWER)).toEqual(ANSWER)
  })

  it('passes PERIOD_NOT_FOUND and NOT_FOUND through (the 404s)', async () => {
    mockLinks.mockResolvedValueOnce({ ok: false, code: 'PERIOD_NOT_FOUND' })
    expect(await arsredovisningFiles.run(ctx(), { fiscal_period_id: PERIOD }, { dryRun: false })).toEqual({
      ok: false,
      code: 'PERIOD_NOT_FOUND',
    })
    mockLinks.mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND', details: { annual_report_version_id: VERSION } })
    expect(
      await arsredovisningFiles.run(ctx(), { fiscal_period_id: PERIOD, annual_report_version_id: VERSION }, { dryRun: false }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    expect(arsredovisningFiles.errorCodes).toEqual(['PERIOD_NOT_FOUND', 'NOT_FOUND'])
  })
})
