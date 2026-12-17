/**
 * The record of each INK2 or INK3 put in Skatteverket's eget utrymme: what an
 * attempt writes for each of Skatteverket's answers, and the reads the INK2
 * page makes, before and after the table reaches the database.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { latestIncomeTaxSubmissions, recordIncomeTaxSubmission } from '../lib/income-tax-submissions'

beforeEach(() => {
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const BASE_ROW = {
  companyId: 'company-1',
  fiscalPeriodId: 'fp-1',
  form: 'INK2' as const,
  raTom: '2025-12-31',
  taxonomyVersion: '2024-09-12',
  environment: 'test' as const,
  xbrlSha256: 'a'.repeat(64),
  documentId: 'doc-1',
  userId: 'user-1',
}

function insertingClient(error: { code?: string; message: string } | null = null) {
  const insert = vi.fn(async () => ({ error }))
  return { client: { from: vi.fn(() => ({ insert })) } as never, insert }
}

describe('recordIncomeTaxSubmission', () => {
  it('records a saved upload with its deep link and mottaget', async () => {
    const { client, insert } = insertingClient()

    await recordIncomeTaxSubmission(client, {
      ...BASE_ROW,
      result: { kind: 'saved', mottaget: 'e525c595', signingUrl: 'https://www7.skatteverket.se/x' },
    })

    expect(insert).toHaveBeenCalledWith({
      company_id: 'company-1',
      fiscal_period_id: 'fp-1',
      form: 'INK2',
      ra_tom: '2025-12-31',
      taxonomy_version: '2024-09-12',
      environment: 'test',
      outcome: 'saved',
      mottaget: 'e525c595',
      signing_url: 'https://www7.skatteverket.se/x',
      skv_errors: null,
      opens_on: null,
      xbrl_sha256: 'a'.repeat(64),
      document_id: 'doc-1',
      user_id: 'user-1',
    })
  })

  it("keeps a refusal's findings and a closed period's opening day, and no link", async () => {
    const refused = insertingClient()
    await recordIncomeTaxSubmission(refused.client, {
      ...BASE_ROW,
      documentId: null,
      result: { kind: 'refused', httpStatus: 400, messageSv: 'x', errors: ['Identifier är inte deklarant'] },
    })
    expect(refused.insert).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'refused', skv_errors: ['Identifier är inte deklarant'], signing_url: null, document_id: null }),
    )

    const closed = insertingClient()
    await recordIncomeTaxSubmission(closed.client, {
      ...BASE_ROW,
      documentId: null,
      result: { kind: 'not_open', httpStatus: 503, messageSv: 'x', opensOn: '2027-01-07' },
    })
    expect(closed.insert).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'not_open', opens_on: '2027-01-07' }))

    const unanswered = insertingClient()
    await recordIncomeTaxSubmission(unanswered.client, { ...BASE_ROW, result: { kind: 'unknown', messageSv: 'x' } })
    expect(unanswered.insert).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'unknown', mottaget: null }))
  })

  it('never throws: the upload already happened, before the table exists or after', async () => {
    const missing = insertingClient({ code: '42P01', message: 'relation does not exist' })
    await expect(
      recordIncomeTaxSubmission(missing.client, { ...BASE_ROW, result: { kind: 'unknown', messageSv: 'x' } }),
    ).resolves.toBeUndefined()

    const failing = insertingClient({ code: '23503', message: 'foreign key' })
    await expect(
      recordIncomeTaxSubmission(failing.client, { ...BASE_ROW, result: { kind: 'unknown', messageSv: 'x' } }),
    ).resolves.toBeUndefined()
  })
})

describe('latestIncomeTaxSubmissions', () => {
  function readingClient(answers: Array<{ data: unknown; error: unknown }>) {
    const eq = vi.fn()
    const from = vi.fn(() => {
      const answer = answers.shift()
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'limit']) chain[m] = vi.fn(() => chain)
      chain.eq = vi.fn((...args: unknown[]) => {
        eq(...args)
        return chain
      })
      chain.maybeSingle = vi.fn(async () => answer)
      return chain
    })
    return { client: { from } as never, eq }
  }

  it('answers the newest attempt and the newest saved one', async () => {
    const latest = { id: 'r2', outcome: 'refused' }
    const saved = { id: 'r1', outcome: 'saved' }
    const { client, eq } = readingClient([
      { data: latest, error: null },
      { data: saved, error: null },
    ])

    await expect(latestIncomeTaxSubmissions(client, 'company-1', 'fp-1')).resolves.toEqual({ latest, latestSaved: saved })
    expect(eq).toHaveBeenCalledWith('company_id', 'company-1')
    expect(eq).toHaveBeenCalledWith('fiscal_period_id', 'fp-1')
    expect(eq).toHaveBeenCalledWith('outcome', 'saved')
    // Both reads leave out what was sent to Skatteverket's test service.
    expect(eq.mock.calls.filter(([column, value]) => column === 'environment' && value === 'production')).toHaveLength(2)
  })

  it('answers none before the table reaches the database, and throws on any other failure', async () => {
    const missing = readingClient([
      { data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } },
      { data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } },
    ])
    await expect(latestIncomeTaxSubmissions(missing.client, 'company-1', 'fp-1')).resolves.toEqual({
      latest: null,
      latestSaved: null,
    })

    const failing = readingClient([
      { data: null, error: { code: '57014', message: 'statement timeout' } },
      { data: null, error: null },
    ])
    await expect(latestIncomeTaxSubmissions(failing.client, 'company-1', 'fp-1')).rejects.toThrow(/statement timeout/)
  })
})
