import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { hashRequest } from '@/lib/api/idempotency'
import { decryptPersonnummer } from '@/lib/salary/personnummer'
import { tools } from '../server'
import { findUnknownArgKeys } from '../arg-guard'

// The filed-momsperiod note (lib/pending-operations/filed-vat-note.ts). A new
// customer is never judged by it, so the stub answers what the real one
// does (none) until a test gives it a note.
const filedVat = vi.hoisted(() => ({ note: null as string | null }))
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({
  stagedFiledVatNote: async () => (filedVat.note ? { text: filedVat.note, periods: [] } : null),
}))

const tool = () => tools.find((candidate) => candidate.name === 'gnubok_create_customer')!

describe('gnubok_create_customer: customer_number input', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('exposes customer_number in the strict input schema', () => {
    const properties = tool().inputSchema.properties as Record<string, Record<string, unknown>>
    expect(tool().inputSchema.additionalProperties).toBe(false)
    expect(properties.customer_number).toMatchObject({ type: 'string', maxLength: 32 })
  })

  it('stages the trimmed customer_number in params and preview', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-create-customer-1' } })

    const result = (await tool().execute(
      {
        name: 'Kund AB',
        customer_type: 'swedish_business',
        customer_number: ' K-1001 ',
        email: 'faktura@example.test',
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; operation_id?: string; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.operation_id).toBe('op-create-customer-1')
    expect(result.preview).toMatchObject({
      customer_number: 'K-1001',
      email: 'faktura@example.test',
    })

    const inserted = findCall('pending_operations', 'insert')?.[0] as {
      params: Record<string, unknown>
    }
    expect(inserted.params).toMatchObject({ customer_number: 'K-1001' })
  })

  // Every staging tool answers through the one staging helper, so this is
  // the staged answer of all of them (lib/pending-operations/operation-number.ts).
  it('answers the number the database gave the proposal, in the envelope and in the message', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-create-customer-3', operation_number: 128 } })

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; operation_id?: string; operation_number?: number; message: string }

    expect(result.staged).toBe(true)
    expect(result.operation_id).toBe('op-create-customer-3')
    expect(result.operation_number).toBe(128)
    expect(result.message).toMatch(/^Staged as proposal 128, pending_operation op-create-customer-3 \(risk: /)
  })

  // The staged message is one line that two changes meet in: it opens with
  // the proposal's number and closes with the advisory note (the tool's own
  // and the filed-momsperiod one). Neither may push the other out.
  it('names the proposal first and still closes with the advisory note', async () => {
    const note = 'Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11). Godkänns förslaget kan deklarationen behöva rättas.'
    filedVat.note = note
    try {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      enqueue({ data: null }) // company_settings read (payment-terms default)
      enqueue({ data: { id: 'op-create-customer-5', operation_number: 129 } })

      const result = (await tool().execute(
        { name: 'Kund AB', customer_type: 'swedish_business' },
        'company-1',
        'user-1',
        supabase as never,
      )) as { staged: boolean; operation_number?: number; message: string; preview: Record<string, unknown> }

      expect(result.staged).toBe(true)
      expect(result.operation_number).toBe(129)
      expect(result.message).toMatch(/^Staged as proposal 129, pending_operation op-create-customer-5 \(risk: /)
      expect(result.message.endsWith(` WARNING: ${note}`)).toBe(true)
      // The approver reads the same note on the stored proposal.
      expect(result.preview.compliance_warning).toBe(note)
      const [inserted] = findCall('pending_operations', 'insert') as [{ preview_data: Record<string, unknown> }]
      expect(inserted.preview_data.compliance_warning).toBe(note)
    } finally {
      filedVat.note = null
    }
  })

  it('answers without a number while the column is not there yet', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-create-customer-4' } })

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; message: string }

    expect(result.staged).toBe(true)
    expect(result).not.toHaveProperty('operation_number')
    expect(result.message).toMatch(/^Staged as pending_operation op-create-customer-4 \(risk: /)
  })

  it('rejects a customer_number longer than 32 characters before staging', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Kund AB', customer_type: 'swedish_business', customer_number: 'X'.repeat(33) },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/32/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('rejects a non-string customer_number before staging', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Kund AB', customer_type: 'swedish_business', customer_number: 1001 },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/string/i)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('stages customer_number as null when omitted', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-create-customer-2' } })

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({ customer_number: null })

    const inserted = findCall('pending_operations', 'insert')?.[0] as {
      params: Record<string, unknown>
    }
    expect(inserted.params.customer_number ?? null).toBeNull()
  })
})

// ── personal_number (privatperson) ────────────────────────────────────
//
// Synthetic personnummer, never a real one. Ciphertext shape enforced by
// customers_personal_number_check (20260726110000).
const PERSONAL_NUMBER = '19900101-1234'
const MASKED = '********-1234'
const CIPHERTEXT_SHAPE = /^[0-9a-f]{76,255}$/

type StagedInsert = {
  title: string
  params: Record<string, unknown>
  preview_data: Record<string, unknown>
}

describe('gnubok_create_customer: personal_number', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('exposes personal_number in the strict input schema', () => {
    const properties = tool().inputSchema.properties as Record<string, Record<string, unknown>>
    expect(properties.personal_number).toMatchObject({ type: 'string' })
  })

  it('stages the personnummer encrypted and previews it masked, never in plaintext', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-pn-1' } }) // pending_operations insert

    const result = (await tool().execute(
      { name: 'Anna Andersson', customer_type: 'individual', personal_number: PERSONAL_NUMBER },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.preview.personal_number_masked).toBe(MASKED)
    expect(result.preview).not.toHaveProperty('personal_number')
    expect(result.preview).not.toHaveProperty('personal_number_encrypted')
    expect(JSON.stringify(result)).not.toContain(PERSONAL_NUMBER)

    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.personal_number_encrypted).toMatch(CIPHERTEXT_SHAPE)
    expect(decryptPersonnummer(inserted.params.personal_number_encrypted as string)).toBe(PERSONAL_NUMBER)
    expect(inserted.params).not.toHaveProperty('personal_number')
    expect(inserted.preview_data.personal_number_masked).toBe(MASKED)
    // Nothing persisted carries the plaintext: not params, not preview, not title.
    expect(JSON.stringify(inserted)).not.toContain(PERSONAL_NUMBER)
  })

  it('moves a personnummer-shaped org_number on an individual into personal_number', async () => {
    // What every agent had to do before this tool had a personal_number input.
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: { id: 'op-pn-2' } })

    const result = (await tool().execute(
      { name: 'Bertil Bengtsson', customer_type: 'individual', org_number: PERSONAL_NUMBER },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.preview.org_number).toBeNull()
    expect(result.preview.personal_number_masked).toBe(MASKED)

    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.org_number ?? null).toBeNull()
    expect(decryptPersonnummer(inserted.params.personal_number_encrypted as string)).toBe(PERSONAL_NUMBER)
    expect(JSON.stringify(inserted)).not.toContain(PERSONAL_NUMBER)
  })

  it('refuses a personnummer-shaped org_number on a foreign business before staging', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        {
          name: 'Auslandsfirma GmbH',
          customer_type: 'eu_business',
          country: 'DE',
          org_number: PERSONAL_NUMBER,
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/personnummer/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('refuses an org number that is not a personnummer on an individual before staging', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Bertil Bengtsson', customer_type: 'individual', org_number: '556677-8899' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/no org number/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  // #2367: a Swedish enskild firma has no org number of its own, so its
  // owner's personnummer is the firm's identifier and stages as org_number.
  it('stages a personnummer-shaped org_number on swedish_business as the org number', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-ef-1' } }) // pending_operations insert

    const result = (await tool().execute(
      { name: 'Enskild Firma X', customer_type: 'swedish_business', org_number: PERSONAL_NUMBER },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.preview.org_number).toBe(PERSONAL_NUMBER)
    expect(result.preview.personal_number_masked).toBeNull()

    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.org_number).toBe(PERSONAL_NUMBER)
    expect(inserted.params.personal_number_encrypted ?? null).toBeNull()
  })

  it('refuses personal_number on a business customer', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Kund AB', customer_type: 'swedish_business', personal_number: PERSONAL_NUMBER },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/individual/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('refuses a malformed personal_number', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Anna Andersson', customer_type: 'individual', personal_number: 'not-a-personnummer' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/personal_number/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('refuses an org_number that is a different personnummer than personal_number', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        {
          name: 'Anna Andersson',
          customer_type: 'individual',
          org_number: '19850505-5555',
          personal_number: PERSONAL_NUMBER,
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/differs/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('dry_run returns the masked preview without staging', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read

    const result = (await tool().execute(
      { name: 'Anna Andersson', customer_type: 'individual', personal_number: PERSONAL_NUMBER, dry_run: true },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; dry_run?: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(false)
    expect(result.dry_run).toBe(true)
    expect(result.preview.personal_number_masked).toBe(MASKED)
    expect(JSON.stringify(result)).not.toContain(PERSONAL_NUMBER)
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('replays an identical retry under the same idempotency_key despite the random-IV ciphertext', async () => {
    const args = {
      name: 'Anna Andersson',
      customer_type: 'individual',
      personal_number: PERSONAL_NUMBER,
      idempotency_key: '0f2b6f5e-3f2a-4b9e-9c1d-6e9c2a1b7d55',
    }

    // First call: miss, stage, store.
    const first = createQueuedMockSupabase()
    first.enqueue({ data: null }) // company_settings read
    first.enqueue({ data: null }) // idempotency_keys lookup: miss
    first.enqueue({ data: { id: 'op-pn-idem' } }) // pending_operations insert
    first.enqueue({ data: null }) // idempotency_keys store
    const firstResult = (await tool().execute(args, 'company-1', 'user-1', first.supabase as never)) as {
      operation_id?: string
      preview: Record<string, unknown>
    }
    expect(firstResult.operation_id).toBe('op-pn-idem')
    const stored = first.findCall('idempotency_keys', 'insert')?.[0] as {
      request_hash: string
      response_body: Record<string, unknown>
    }
    // The hash is over the masked preview, which is stable across calls;
    // hashing params (random-IV ciphertext) would make every retry look like
    // a different payload and fail with IDEMPOTENCY_KEY_REUSE.
    expect(stored.request_hash).toBe(
      hashRequest({ operationType: 'create_customer', params: firstResult.preview, companyId: 'company-1' }),
    )
    expect(JSON.stringify(stored)).not.toContain(PERSONAL_NUMBER)

    // Second call: hit with the stored hash; nothing new is staged.
    const second = createQueuedMockSupabase()
    second.enqueue({ data: null }) // company_settings read
    second.enqueue({
      data: {
        request_hash: stored.request_hash,
        response_status: 'success',
        response_body: stored.response_body,
        expires_at: '2999-01-01T00:00:00Z',
      },
    })
    const replay = (await tool().execute(args, 'company-1', 'user-1', second.supabase as never)) as {
      idempotency_replay?: boolean
      operation_id?: string
    }
    expect(replay.idempotency_replay).toBe(true)
    expect(replay.operation_id).toBe('op-pn-idem')
    expect(second.findCall('pending_operations', 'insert')).toBeUndefined()
  })
})

// ── payment terms ─────────────────────────────────────────────────────
//
// #1708: staging hardcoded `|| 30`, so the company's invoice_default_days
// never reached customers created through MCP even after the web/v1 fix.
describe('gnubok_create_customer: payment terms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('defaults to the company setting when payment_terms is omitted', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { invoice_default_days: 10 } }) // company_settings read
    enqueue({ data: { id: 'op-pt-1' } })

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.default_payment_terms).toBe(10)
    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.default_payment_terms).toBe(10)
  })

  it('falls back to 30 when the company has no default', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read: no row
    enqueue({ data: { id: 'op-pt-2' } })

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.default_payment_terms).toBe(30)
    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.default_payment_terms).toBe(30)
  })

  it('keeps an explicit payment_terms without reading the company setting', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-pt-3' } }) // only the insert: no settings read

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business', payment_terms: 14 },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.preview.default_payment_terms).toBe(14)
    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.default_payment_terms).toBe(14)
  })

  // #2070: 0 days (betalning direkt) is a valid choice, not "unset".
  it('keeps an explicit payment_terms of 0 without reading the company setting', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-pt-4' } }) // only the insert: no settings read

    const result = (await tool().execute(
      { name: 'Kund AB', customer_type: 'swedish_business', payment_terms: 0 },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.preview.default_payment_terms).toBe(0)
    const inserted = findCall('pending_operations', 'insert')?.[0] as StagedInsert
    expect(inserted.params.default_payment_terms).toBe(0)
  })

  it('gnubok_update_customer accepts 0 to 365 days', () => {
    const update = tools.find((t) => t.name === 'gnubok_update_customer')!
    const property = (update.inputSchema.properties as Record<string, { minimum?: number; maximum?: number }>)
      .default_payment_terms
    expect(property.minimum).toBe(0)
    expect(property.maximum).toBe(365)
  })
})

// crm#1198: the tool listed its arguments by hand and the dispatcher refuses
// any key a tool does not list, so contact_person never reached the schema.
describe('gnubok_create_customer: contact person, invoice copies and the rest of the card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  const card = {
    name: 'Kund AB',
    customer_type: 'swedish_business',
    contact_person: ' Anna Andersson ',
    invoice_email_cc_addresses: ['ekonomi@kund.example'],
    phone: '08-123 45',
    address: 'Gatan 1',
    address_line2: 'c/o Kontoret',
    language: 'en',
    notes: 'Märk fakturan med projektnummer.',
  }

  it('lets every field of the card past the dispatcher\'s argument guard', () => {
    expect(findUnknownArgKeys(tool().inputSchema as Record<string, unknown>, card)).toEqual([])
  })

  it('stages the contact person, the cc list and the rest of the card in params and preview', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings read (payment-terms default)
    enqueue({ data: { id: 'op-create-customer-card' } })

    const result = (await tool().execute(card, 'company-1', 'user-1', supabase as never)) as {
      staged: boolean
      preview: Record<string, unknown>
    }

    const expected = {
      contact_person: 'Anna Andersson',
      invoice_email_cc_addresses: ['ekonomi@kund.example'],
      phone: '08-123 45',
      address_line1: 'Gatan 1',
      address_line2: 'c/o Kontoret',
      language: 'en',
      notes: 'Märk fakturan med projektnummer.',
    }
    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject(expected)
    const inserted = findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }
    expect(inserted.params).toMatchObject(expected)
  })

  it('refuses a cc address that is not an email before staging, naming the field', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Kund AB', customer_type: 'swedish_business', invoice_email_cc_addresses: ['ekonomi'] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      issues: [expect.objectContaining({ field: 'invoice_email_cc_addresses.0' })],
    })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('refuses a contact person over 200 characters before staging', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { name: 'Kund AB', customer_type: 'swedish_business', contact_person: 'A'.repeat(201) },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [expect.objectContaining({ field: 'contact_person' })] })
    expect(supabase.from).not.toHaveBeenCalled()
  })
})
