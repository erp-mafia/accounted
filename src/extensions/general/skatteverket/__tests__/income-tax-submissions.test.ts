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
  const YEAR = { fiscalPeriodId: 'fp-1', raTom: '2025-12-31' }
  const NONE = { latest: null, latestSaved: null, latestUnclear: null }
  /** Attempts as the read answers them, newest first. */
  const attempts = (...outcomes: string[]) =>
    outcomes.map((outcome, index) => ({ id: `r${index}`, outcome, created_at: `2026-05-04T1${9 - index}:00:00.000Z` }))

  function readingClient(answer: { data: unknown; error: unknown }) {
    const eq = vi.fn()
    const order = vi.fn()
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn(() => chain)
    for (const [name, spy] of Object.entries({ eq, order })) {
      chain[name] = vi.fn((...args: unknown[]) => {
        spy(...args)
        return chain
      })
    }
    chain.limit = vi.fn(async () => answer)
    return { client: { from: vi.fn(() => chain) } as never, eq, order }
  }
  const read = (...outcomes: string[]) =>
    latestIncomeTaxSubmissions(readingClient({ data: attempts(...outcomes), error: null }).client, 'company-1', YEAR)

  it("reads the year as it ends now, newest first, without what was sent to Skatteverket's test service", async () => {
    const { client, eq, order } = readingClient({ data: [], error: null })
    await expect(latestIncomeTaxSubmissions(client, 'company-1', YEAR)).resolves.toEqual(NONE)
    expect(eq.mock.calls).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['fiscal_period_id', 'fp-1'],
        ['ra_tom', '2025-12-31'],
        ['environment', 'production'],
      ]),
    )
    expect(order).toHaveBeenCalledWith('created_at', { ascending: false })
  })

  it('answers the newest attempt and the newest saved one', async () => {
    const [refused, saved] = attempts('refused', 'saved')
    await expect(read('refused', 'saved')).resolves.toEqual({
      latest: { submission: refused, earlierAt: saved.created_at },
      latestSaved: { submission: saved, earlierAt: null },
      latestUnclear: null,
    })
    const { latest, latestSaved } = await read('saved')
    expect(latest).toEqual(latestSaved)
    await expect(read('refused')).resolves.toMatchObject({ latestSaved: null })
  })

  it('answers the newest one without an answer, until one saved after it takes its place', async () => {
    const unclear = async (...outcomes: string[]) => (await read(...outcomes)).latestUnclear?.submission.id ?? null
    expect(await unclear('unknown')).toBe('r0')
    expect(await unclear('refused', 'skv_failing', 'unknown', 'saved')).toBe('r1')
    expect(await unclear('refused', 'saved', 'unknown')).toBeNull()
    expect(await unclear('refused', 'not_open')).toBeNull()
  })

  it('says when the newest one before it that may have been saved was sent: without an answer it may, refused it was not', async () => {
    const earlierAt = async (...outcomes: string[]) => (await read(...outcomes)).latestSaved?.earlierAt
    expect(await earlierAt('saved', 'saved', 'saved')).toBe('2026-05-04T18:00:00.000Z')
    expect(await earlierAt('saved', 'unknown')).toBe('2026-05-04T18:00:00.000Z')
    expect(await earlierAt('saved', 'skv_failing')).toBe('2026-05-04T18:00:00.000Z')
    for (const kept of ['refused', 'not_found', 'not_open', 'request_refused']) {
      expect(await earlierAt('saved', kept, 'saved'), kept).toBe('2026-05-04T17:00:00.000Z')
      expect(await earlierAt('saved', kept), kept).toBeNull()
    }
  })

  it('answers none before the table reaches the database, and throws on any other failure', async () => {
    const missing = readingClient({ data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } })
    await expect(latestIncomeTaxSubmissions(missing.client, 'company-1', YEAR)).resolves.toEqual(NONE)

    const failing = readingClient({ data: null, error: { code: '57014', message: 'statement timeout' } })
    await expect(latestIncomeTaxSubmissions(failing.client, 'company-1', YEAR)).rejects.toThrow(/statement timeout/)
  })
})
