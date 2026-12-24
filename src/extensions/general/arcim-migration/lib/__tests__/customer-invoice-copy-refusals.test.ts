import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExtensionSettings } from '@/lib/extensions/types'
import { BokioApiError } from '@/lib/providers/bokio/client'
import { FortnoxApiError } from '@/lib/providers/fortnox/client'
import {
  COPY_REFUSAL_RETRY_AFTER_MS,
  MAX_KEPT_COPY_REFUSALS,
  currentCopyRefusals,
  keepCopyRefusals,
  permanentCopyRefusal,
  readCopyRefusals,
  withRefusedCopies,
  type CopyRefusal,
} from '../customer-invoice-copy-refusals'
import type { DocumentImportRunSummary } from '../document-import-run'

const NOW = Date.parse('2026-11-13T02:00:00Z')
const fortnoxBody = (code: number, message: string) => JSON.stringify({ ErrorInformation: { error: 1, message, code } })
const refusal = (over: Partial<CopyRefusal> = {}): CopyRefusal => ({
  status: 400,
  code: '2000999',
  message: 'Kan inte skapa utskrift.',
  at: new Date(NOW - 60_000).toISOString(),
  ...over,
})

/** extension_data holding one value; records what is upserted. */
function store(initial: unknown = null, failWith?: string) {
  const state: { value: unknown; rows: Record<string, unknown>[] } = { value: initial, rows: [] }
  const supabase = {
    from: () => {
      const node = {
        select: () => node,
        eq: () => node,
        maybeSingle: () =>
          Promise.resolve(
            failWith
              ? { data: null, error: { message: failWith } }
              : { data: state.value === null ? null : { value: state.value }, error: null },
          ),
        upsert: (row: Record<string, unknown>) => {
          state.rows.push(row)
          state.value = row.value
          return Promise.resolve({ error: null })
        },
      }
      return node
    },
  } as unknown as SupabaseClient
  return { supabase, state }
}

describe('permanentCopyRefusal', () => {
  it("keeps Fortnox's status, code and sentence for a client error on the one invoice", () => {
    const error = new FortnoxApiError('Fortnox API error: 400 Bad Request', 400, fortnoxBody(2000999, 'Kan inte skapa utskrift.'))
    expect(permanentCopyRefusal(error, NOW)).toEqual({
      status: 400,
      code: '2000999',
      message: 'Kan inte skapa utskrift.',
      at: '2026-11-13T02:00:00.000Z',
    })
  })

  it('reads a body without a code or a sentence as a refusal with neither', () => {
    expect(permanentCopyRefusal(new FortnoxApiError('gone', 404), NOW)).toMatchObject({ status: 404, code: null, message: null })
  })

  it.each([401, 408, 425, 429, 500, 502, 503])('is not final for %i: a later call may be answered', (status) => {
    expect(permanentCopyRefusal(new FortnoxApiError('x', status), NOW)).toBeNull()
  })

  it('is not final for anything that is not a provider answer', () => {
    expect(permanentCopyRefusal(new Error('CUSTOMER_INVOICE_PREVIEW_NOT_PDF'), NOW)).toBeNull()
    expect(permanentCopyRefusal(new DOMException('timeout', 'TimeoutError'), NOW)).toBeNull()
  })

  // Bokio's documented answer for a sales document that is not in published
  // status, such as a credited invoice (docs.bokio.se/reference/download-invoice).
  const bokioNotPublished = () =>
    new BokioApiError(
      'Bokio API error: 400 Bad Request',
      400,
      JSON.stringify({
        code: 'operation-not-allowed',
        message: 'The invoice must be in a published status to download',
        bokioErrorId: '9b408943-7a1e-47ac-85a7-ac52b2c210d3',
      }),
    )

  it("keeps Bokio's status and code for an invoice it will not render, never its free text", () => {
    expect(permanentCopyRefusal(bokioNotPublished(), NOW)).toEqual({
      status: 400,
      code: 'operation-not-allowed',
      message: null,
      at: '2026-11-13T02:00:00.000Z',
    })
  })

  it.each([401, 408, 425, 429, 500, 503])('is not final for a Bokio %i either', (status) => {
    expect(permanentCopyRefusal(new BokioApiError('x', status), NOW)).toBeNull()
  })
})

describe('currentCopyRefusals', () => {
  it("answers the account's refusals that are younger than the retry window", () => {
    const stored = {
      acct: {
        '1001': refusal(),
        '1002': refusal({ at: new Date(NOW - COPY_REFUSAL_RETRY_AFTER_MS - 1).toISOString() }),
        '1003': { status: 'x' },
      },
      other: { '2001': refusal() },
    }
    expect([...currentCopyRefusals(stored, 'acct', NOW).keys()]).toEqual(['1001'])
  })

  it('answers nothing for a value it does not know', () => {
    expect(currentCopyRefusals(null, 'acct', NOW).size).toBe(0)
    expect(currentCopyRefusals('x', 'acct', NOW).size).toBe(0)
    expect(currentCopyRefusals({ acct: 'x' }, 'acct', NOW).size).toBe(0)
  })
})

describe('readCopyRefusals / keepCopyRefusals', () => {
  const scope = { companyId: 'company-1', userId: 'user-1', accountKey: 'acct' }

  it('adds to what is stored, for this account only, and drops what expired or settled', async () => {
    const { supabase, state } = store({
      acct: {
        '1001': refusal(),
        '1002': refusal({ at: new Date(NOW - COPY_REFUSAL_RETRY_AFTER_MS - 1).toISOString() }),
        '1003': refusal(),
      },
      other: { '2001': refusal() },
    })

    await keepCopyRefusals(supabase, scope, new Map([['1004', refusal({ status: 404, code: null, message: null })]]), new Set(['1003']), NOW)

    expect(state.rows[0]).toMatchObject({ company_id: 'company-1', user_id: 'user-1', extension_id: 'arcim-migration', key: 'customer_invoice_copy_refusals' })
    const value = state.value as Record<string, Record<string, CopyRefusal>>
    expect(Object.keys(value.acct).sort()).toEqual(['1001', '1004'])
    expect(value.other).toEqual({ '2001': refusal() })
    expect([...(await readCopyRefusals(supabase, 'company-1', 'acct', NOW)).keys()].sort()).toEqual(['1001', '1004'])
  })

  it('stops keeping at the cap, so the value cannot grow without bound', async () => {
    const full = Object.fromEntries(Array.from({ length: MAX_KEPT_COPY_REFUSALS }, (_, index) => [String(index + 1), refusal()]))
    const { supabase, state } = store({ acct: full })

    await keepCopyRefusals(supabase, scope, new Map([['999999', refusal()]]), new Set(), NOW)

    const kept = (state.value as Record<string, Record<string, CopyRefusal>>).acct
    expect(Object.keys(kept)).toHaveLength(MAX_KEPT_COPY_REFUSALS)
    expect(kept['999999']).toBeUndefined()
  })

  it('throws when the store cannot be read: the caller decides it is best effort', async () => {
    const { supabase } = store(null, 'timeout')
    await expect(readCopyRefusals(supabase, 'company-1', 'acct', NOW)).rejects.toThrow(/not read: timeout/)
  })
})

// The companies whose runs were refused hundreds of invoices are told apart
// from what a new run brings without running it again.
describe('withRefusedCopies', () => {
  const STARTED = NOW - 60 * 60_000
  /** A run stored before runs counted their refused copies. */
  const OLDER: DocumentImportRunSummary = {
    provider: 'fortnox',
    startedAt: new Date(STARTED).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    complete: true,
    total: 50,
    scanned: 50,
    linked: 40,
    skipped: 0,
    unmatched: 0,
    failed: 10,
    locked: 0,
    lockedPeriods: [],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: null,
  }
  const at = (ms: number) => ({ at: new Date(ms).toISOString() })
  const settings = (stored: unknown) => {
    const get = vi.fn(async () => stored as never)
    return { get, set: vi.fn(), clear: vi.fn() } as ExtensionSettings & { get: typeof get }
  }

  it('counts the refusals the run was answered, and the ones still kept when it began', async () => {
    const stored = settings({
      acct: {
        '1001': refusal(at(STARTED + 60_000)),
        '1002': refusal({ ...at(STARTED - COPY_REFUSAL_RETRY_AFTER_MS + 60_000), code: '2005057', message: 'Din fakturahantering har flyttat.' }),
        '1003': refusal(at(STARTED + 120_000)),
        // Too old when the run began: it asked again, and kept no new refusal.
        '1004': refusal(at(STARTED - COPY_REFUSAL_RETRY_AFTER_MS - 1)),
      },
    })

    const run = await withRefusedCopies(stored, OLDER)

    expect(stored.get).toHaveBeenCalledWith('customer_invoice_copy_refusals')
    expect(run).toEqual({
      ...OLDER,
      refused: 3,
      refusedAnswers: [
        { status: 400, code: '2000999', message: 'Kan inte skapa utskrift.', count: 2 },
        { status: 400, code: '2005057', message: 'Din fakturahantering har flyttat.', count: 1 },
      ],
    })
  })

  it('says none were refused when nothing is kept for the account, and never more than failed', async () => {
    expect(await withRefusedCopies(settings({ acct: {} }), OLDER)).toMatchObject({ refused: 0, refusedAnswers: [] })
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [String(i), refusal(at(STARTED))]))
    expect(await withRefusedCopies(settings({ acct: many }), OLDER)).toMatchObject({ failed: 10, refused: 10 })
  })

  it('leaves the run as it is when it does not say which of several accounts it read, or none has a refusal', async () => {
    const both = { acct: { '1001': refusal(at(STARTED)) }, other: { '2001': refusal(at(STARTED)) } }
    expect(await withRefusedCopies(settings(both), OLDER)).toEqual(OLDER)
    expect(await withRefusedCopies(settings(null), OLDER)).toEqual(OLDER)
  })

  it('does not read for a run that counted its own, is not done, or failed nothing', async () => {
    const stored = settings({ acct: { '1001': refusal(at(STARTED)) } })
    for (const run of [{ ...OLDER, refused: 0 }, { ...OLDER, complete: false }, { ...OLDER, failed: 0 }]) {
      expect(await withRefusedCopies(stored, run)).toBe(run)
    }
    expect(stored.get).not.toHaveBeenCalled()
  })
})
