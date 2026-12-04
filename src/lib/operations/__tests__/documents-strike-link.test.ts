import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'

const previewDocumentStrike = vi.fn()
const strikeDocumentLink = vi.fn()
vi.mock('@/lib/documents/strike-link', () => ({
  STRIKE_REASON_MAX_LENGTH: 500,
  previewDocumentStrike: (...args: unknown[]) => previewDocumentStrike(...args),
  strikeDocumentLink: (...args: unknown[]) => strikeDocumentLink(...args),
}))

import { documentsStrikeLink } from '../documents'
import { planStagedOperation } from '../stage'
import { needsPersonApproval, v1OperationHandler } from '../v1'
import { requiresWebApproval } from '@/lib/pending-operations/risk-tiers'
import { getEndpointForOperation, queryParameters } from '@/lib/api/v1/registry'

/**
 * The agent's and the API's door to striking a wrongly linked underlag: the
 * dry run is the preview the person approves, the approval runs the strike as
 * the approving user, and every refusal keeps the code the session route
 * answers. The rules themselves are lib/documents/__tests__/strike-link.test.ts
 * and tests/pg/document-link-strike.pg.test.ts.
 */

const DOC = '11111111-1111-4111-8111-111111111111'
const WRONG = '22222222-2222-4222-8222-222222222222'
const RIGHT = '33333333-3333-4333-8333-333333333333'
const COPY = '44444444-4444-4444-8444-444444444444'
const USER = '55555555-5555-4555-8555-555555555555'

const db = {} as SupabaseClient
const ctx = { supabase: db, companyId: 'company-1', userId: USER, log: {} as Logger }
const input = { document_id: DOC, journal_entry_id: RIGHT, reason: 'Kvittot hör till A37' }

const PREVIEW = {
  document_id: DOC,
  file_name: 'kvitto.pdf',
  struck_on: { journal_entry_id: WRONG, voucher_series: 'A', voucher_number: 36 },
  copy_to: { journal_entry_id: RIGHT, voucher_series: 'A', voucher_number: 37 },
  reason: 'Kvittot hör till A37',
}

describe('documents.strike-link', () => {
  beforeEach(() => vi.clearAllMocks())

  it('answers the dry run with the preview and never strikes', async () => {
    previewDocumentStrike.mockResolvedValue({ ok: true, preview: PREVIEW })

    const outcome = await documentsStrikeLink.run(ctx, input, { dryRun: true })

    expect(outcome).toEqual({ ok: true, dryRun: true, preview: PREVIEW })
    expect(previewDocumentStrike).toHaveBeenCalledWith(db, 'company-1', input)
    expect(strikeDocumentLink).not.toHaveBeenCalled()
  })

  it('strikes as the user the door names and answers the struck row and the copy', async () => {
    const document = {
      id: DOC,
      file_name: 'kvitto.pdf',
      journal_entry_id: WRONG,
      link_struck_at: '2026-11-30T10:00:00Z',
      link_struck_by: USER,
      link_struck_reason: 'Kvittot hör till A37',
      link_struck_copy_id: COPY,
    }
    const copy = { id: COPY, journal_entry_id: RIGHT, reused: false }
    strikeDocumentLink.mockResolvedValue({ ok: true, document, copy })

    const outcome = await documentsStrikeLink.run(ctx, input, { dryRun: false })

    expect(outcome).toEqual({ ok: true, data: { document, copy } })
    expect(strikeDocumentLink).toHaveBeenCalledWith(db, 'company-1', USER, input)
    expect(previewDocumentStrike).not.toHaveBeenCalled()
    expect(documentsStrikeLink.output.safeParse({ document, copy }).success).toBe(true)
  })

  it.each([
    [{ ok: false, code: 'NOT_FOUND', resource: 'document' }, 'DOC_NOT_FOUND'],
    [{ ok: false, code: 'NOT_FOUND', resource: 'journal_entry' }, 'DOC_LINK_ENTRY_NOT_FOUND'],
    [{ ok: false, code: 'DOC_STRIKE_PERIOD_LOCKED' }, 'DOC_STRIKE_PERIOD_LOCKED'],
    [{ ok: false, code: 'DOC_STRIKE_PINNED_TRANSACTION' }, 'DOC_STRIKE_PINNED_TRANSACTION'],
  ] as const)('answers the refusal %j as %s, on the dry run and on the approval', async (refusal, code) => {
    previewDocumentStrike.mockResolvedValue(refusal)
    strikeDocumentLink.mockResolvedValue(refusal)

    expect(await documentsStrikeLink.run(ctx, input, { dryRun: true })).toEqual({ ok: false, code })
    expect(await documentsStrikeLink.run(ctx, input, { dryRun: false })).toEqual({ ok: false, code })
  })

  it('every code it answers is one it documents', () => {
    for (const code of ['DOC_NOT_FOUND', 'DOC_LINK_ENTRY_NOT_FOUND', 'DOC_STRIKE_PERIOD_LOCKED', 'DOC_STRIKE_TARGET_PERIOD_LOCKED']) {
      expect(documentsStrikeLink.errorCodes).toContain(code)
    }
  })

  it('refuses an empty or too long reason before any door runs it', () => {
    expect(documentsStrikeLink.input.safeParse({ ...input, reason: '   ' }).success).toBe(false)
    expect(documentsStrikeLink.input.safeParse({ ...input, reason: 'x'.repeat(501) }).success).toBe(false)
    expect(documentsStrikeLink.input.safeParse({ ...input, journal_entry_id: 'A37' }).success).toBe(false)
  })

  it('stages a high-risk strike whose title and card name both verifikat by number', () => {
    const stage = documentsStrikeLink.mcp?.stage
    if (!stage) throw new Error('documents.strike-link has no staging binding')

    const plan = planStagedOperation(stage, input, PREVIEW)

    expect(documentsStrikeLink.risk).toBe('high')
    expect(plan.pendingType).toBe('strike_document_link')
    expect(plan.title.text).toBe('Stryk underlag på A36, kopia till A37')
    // The approval holds to the verifikat the card names.
    expect(plan.params).toEqual({ ...input, holder_journal_entry_id: WRONG })
    expect(documentsStrikeLink.input.safeParse(plan.params).success).toBe(true)
    expect(plan.preview).toEqual({
      document_file_name: 'kvitto.pdf',
      struck_on: 'A36',
      copy_to: 'A37',
      reason: 'Kvittot hör till A37',
    })
  })

  it('is only ever staged: a person approves it in the app, never a key, over v1 or MCP', () => {
    // v1 answers STAGE_REQUIRED to a strike sent without ?stage=true, and the
    // MCP and v1 approve doors and commitPendingOperation refuse every
    // approval that is not a person's own in the app.
    expect(requiresWebApproval('strike_document_link', { ...input, holder_journal_entry_id: WRONG })).toBe(true)
    expect(needsPersonApproval(documentsStrikeLink, input)).toBe(true)

    // The documented stage parameter says so too, not the commit-or-stage text of other writes.
    v1OperationHandler(documentsStrikeLink)
    const endpoint = getEndpointForOperation('documents.strike-link', 'POST')
    expect(endpoint?.stageRequired).toBe(true)
    const stage = queryParameters(endpoint!).find((p) => p.name === 'stage')
    expect(stage?.description).toContain('400 STAGE_REQUIRED')
    expect(stage?.description).not.toContain('Absent or false commits')
  })

  it('names a verifikat without a number by its id', () => {
    const stage = documentsStrikeLink.mcp?.stage
    if (!stage) throw new Error('documents.strike-link has no staging binding')

    const plan = planStagedOperation(stage, input, {
      ...PREVIEW,
      struck_on: { journal_entry_id: WRONG, voucher_series: null, voucher_number: null },
    })

    expect(plan.title.text).toBe(`Stryk underlag på ${WRONG}, kopia till A37`)
  })
})
