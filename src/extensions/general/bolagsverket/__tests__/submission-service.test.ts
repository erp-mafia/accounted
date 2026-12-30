import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/bokslut/ixbrl/build-input', () => ({
  buildIxbrlInput: vi.fn(async () => ({
    entryPointId: 'k2-ab-risbs-2024-09-12',
    period: { start: '2025-01-01', end: '2025-12-31' },
  })),
}))
vi.mock('@/lib/bokslut/ixbrl/document/generate', () => ({
  generateIxbrlDocument: vi.fn(() => ({ xhtml: '<?xml version="1.0"?><html></html>' })),
  embedKontrollsumma: vi.fn(
    (xhtml: string, checksum: string) => `${xhtml}<!-- checksum:${checksum} -->`,
  ),
}))
vi.mock('@/lib/bokslut/ixbrl/validate/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/ixbrl/validate/rules')>()),
  runPreflightChecks: vi.fn(() => ({ ok: true, issues: [] })),
}))
vi.mock('@/lib/bokslut/ixbrl/validate/arelle-client', () => ({
  validateIxbrlWithArelle: vi.fn(async () => ({
    status: 'passed',
    validator_version: 'test',
    issues: [],
  })),
}))
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn(async () => ({ id: 'doc-1' })),
}))
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => {
    throw new Error('service client not expected in these tests')
  }),
}))
vi.mock('../lib/first-filing-notice', () => ({
  noticeFirstProdFiling: vi.fn(async () => 'not_prod'),
}))

import { uploadDocument } from '@/lib/core/documents/document-service'
import { validateIxbrlWithArelle } from '@/lib/bokslut/ixbrl/validate/arelle-client'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { noticeFirstProdFiling } from '../lib/first-filing-notice'
import { runPreflightChecks } from '@/lib/bokslut/ixbrl/validate/rules'
import {
  applyHandelse,
  arsredovisningHandlingTyp,
  inspectRevisionsberattelse,
  submitRevisionsberattelse,
  BolagsverketSubmissionError,
  checkArsredovisningFilable,
  checkFilingPreflight,
  ensureSubscription,
  handleWebhook,
  hashPnr,
  getOrgnr,
  settleStaleSending,
  STALE_SENDING_MESSAGE,
  STALE_SENDING_MS,
  submitArsredovisning,
} from '../lib/submission-service'
import { BolagsverketApiError } from '../lib/client'
import type { HandelseMeddelande } from '../types'
import { makeInput, makeK3Input } from '@/lib/bokslut/ixbrl/__tests__/fixtures'

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

/**
 * Recording mock: chainable builder consuming queued results per terminal
 * (single/maybeSingle/await), capturing update payloads per table so tests
 * can assert what was written.
 */
function makeRecordingSupabase(results: Array<{ data?: unknown; error?: unknown }>) {
  let idx = 0
  const updates: Array<{ table: string; payload: Record<string, unknown> }> = []
  const inserts: Array<{ table: string; payload: Record<string, unknown> }> = []
  const next = () => results[idx++] ?? { data: null, error: null }
  const makeBuilder = (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'order', 'limit']) {
      b[m] = () => b
    }
    b.insert = (payload: Record<string, unknown>) => {
      inserts.push({ table, payload })
      return b
    }
    b.update = (payload: Record<string, unknown>) => {
      updates.push({ table, payload })
      return b
    }
    b.single = async () => next()
    b.maybeSingle = async () => next()
    b.then = (resolve: (v: unknown) => void) => resolve(next())
    return b
  }
  return { supabase: { from: (table: string) => makeBuilder(table) } as never, updates, inserts }
}

function makeClientMock(overrides: Record<string, unknown> = {}) {
  return {
    environment: 'test',
    createInlamningToken: vi.fn(async () => ({
      token: 'tok-1',
      avtalstext: 'Avtalstext',
      avtalstextAndrad: '2017-12-06',
    })),
    createChecksumToken: vi.fn(async () => ({ token: 'tok-2', avtalstext: '', avtalstextAndrad: '' })),
    createChecksum: vi.fn(async () => ({ kontrollsumma: 'ksum', algoritm: 'SHA-256' })),
    kontrollera: vi.fn(async () => ({ orgnr: '5560001111', utfall: [] })),
    lamnaIn: vi.fn(async () => ({
      orgnr: '5560001111',
      avsandare: 'avs',
      undertecknare: 'und',
      handlingsinfo: {
        typ: 'arsredovisning_komplett',
        dokumentlangd: 1,
        idnummer: '49679',
        sha256checksumma: 'sha256',
      },
      url: 'https://ext.bolagsverket.se/eu/49679',
    })),
    ...overrides,
  } as never
}

const submitParams = {
  companyId: 'company-1',
  userId: 'user-1',
  fiscalPeriodId: 'period-1',
  annualReportVersionId: 'version-1',
  avsandarePnr: '198001019879',
  undertecknare: {
    pnr: '198001019879',
    fornamn: 'Karl',
    efternamn: 'Karlsson',
    roll: 'Styrelseledamot',
    epost: 'anna@example.com',
  },
}

const eligibleValidation = {
  digital_filing_eligible: true,
  digital_issues: [],
}

function message(overrides: Partial<HandelseMeddelande> = {}): HandelseMeddelande {
  return {
    typ: 'AR-v2',
    id: '5560001111',
    nr: 3,
    tid: '2026-06-01T10:00:00.000+02:00',
    data: {
      version: '2.0',
      handlingsinfo: [{ handling: 'arsredovisning', idnummer: '49679' }],
      status: 'arsred_inkommen',
    },
    ...overrides,
  }
}

/** A read the database did not answer. */
const UNREAD = { data: null, error: { message: 'TypeError: fetch failed', code: '' } }

describe('ensureSubscription', () => {
  const HOOK = 'https://app.test/api/extensions/ext/bolagsverket/webhook'

  beforeEach(() => {
    vi.clearAllMocks()
  })

  /**
   * auth_secret is withheld from end-user roles and the table is written by
   * the server only (20260929173432): a session client that is touched at
   * all fails the test.
   */
  function sessionThatMustNotBeUsed() {
    return {
      from: vi.fn(() => {
        throw new Error('the session client must not touch bolagsverket_subscriptions')
      }),
    }
  }

  function serviceReturning(...results: Array<{ data?: unknown; error?: unknown }>) {
    const service = createQueuedMockSupabase()
    for (const result of results) service.enqueue(result)
    vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(service.supabase as never)
    return service
  }

  it('registers a new subscription on the service role, never the session client', async () => {
    const service = serviceReturning(
      { data: null }, // no subscription for this company
      { data: null }, // no other company shares the orgnr
      { data: null }, // insert
    )
    const session = sessionThatMustNotBeUsed()
    const createSubscription = vi.fn(async (_url: string, _orgnr: string, _secret: string) => undefined)
    const client = makeClientMock({ createSubscription })

    const registered = await ensureSubscription(
      { supabase: session as never, client: client as never, appUrl: 'https://app.test', log: makeLog() },
      'company-1',
      'user-1',
      '5560001111',
    )

    // The status refresh polls with the URL it answers.
    expect(registered).toEqual({ url: HOOK })
    expect(session.from).not.toHaveBeenCalled()
    expect(service.findCall('bolagsverket_subscriptions', 'select')).toEqual(['id, auth_secret'])
    expect(service.findCalls('bolagsverket_subscriptions', 'eq')[0]).toEqual(['company_id', 'company-1'])
    const inserted = service.findCall('bolagsverket_subscriptions', 'insert')![0] as {
      company_id: string
      user_id: string
      auth_secret: string
    }
    expect(inserted).toMatchObject({ company_id: 'company-1', user_id: 'user-1', orgnr: '5560001111', url: HOOK })
    expect(createSubscription).toHaveBeenCalledWith(HOOK, '5560001111', inserted.auth_secret)
  })

  // Taken for "no subscription", a new secret was registered over the stored
  // one, and every delivery after that was refused.
  it.each([
    ["this company's subscription", [UNREAD]],
    ["another company's subscription for the number", [{ data: null }, UNREAD]],
  ] as const)('registers nothing when %s could not be read', async (_case, results) => {
    const service = serviceReturning(...results)
    const createSubscription = vi.fn(async (_url: string, _orgnr: string, _secret: string) => undefined)

    await expect(
      ensureSubscription(
        { supabase: sessionThatMustNotBeUsed() as never, client: makeClientMock({ createSubscription }) as never, appUrl: 'https://app.test', log: makeLog() },
        'company-1',
        'user-1',
        '5560001111',
      ),
    ).rejects.toMatchObject({ code: 'TRANSIENT_ERROR' })
    expect(createSubscription).not.toHaveBeenCalled()
    expect(service.findCall('bolagsverket_subscriptions', 'insert')).toBeUndefined()
  })

  it("renews this company's subscription with its stored secret, scoped to the company", async () => {
    const service = serviceReturning(
      { data: { id: 'sub-1', auth_secret: 'stored-secret' } },
      { data: null }, // renewal update
    )
    const session = sessionThatMustNotBeUsed()
    const createSubscription = vi.fn(async (_url: string, _orgnr: string, _secret: string) => undefined)
    const client = makeClientMock({ createSubscription })

    await ensureSubscription(
      { supabase: session as never, client: client as never, appUrl: 'https://app.test', log: makeLog() },
      'company-1',
      'user-1',
      '5560001111',
    )

    expect(session.from).not.toHaveBeenCalled()
    expect(createSubscription).toHaveBeenCalledWith(HOOK, '5560001111', 'stored-secret')
    expect(service.findCall('bolagsverket_subscriptions', 'insert')).toBeUndefined()
    const eqs = service.findCalls('bolagsverket_subscriptions', 'eq')
    expect(eqs).toContainEqual(['id', 'sub-1'])
    expect(eqs.filter(([column]) => column === 'company_id')).toHaveLength(2) // lookup + renewal
  })
})

describe('getOrgnr / hashPnr', () => {
  it('gives the 10-digit API form whichever written form is stored, and refuses none', async () => {
    const stored = (org_number: string | null) => createTableMockSupabase({
      company_settings: { data: { org_number }, error: null },
      companies: { data: { org_number: null }, error: null },
    }).supabase as never
    expect(await getOrgnr(stored('556677-8899'), 'c')).toBe('5566778899')
    expect(await getOrgnr(stored('165566778899'), 'c')).toBe('5566778899')
    // A refusal with the code that says where the number is filled in, never a bare Error.
    await expect(getOrgnr(stored(`83${'5566778899'}`), 'c')).rejects.toMatchObject({
      name: 'BolagsverketSubmissionError',
      code: 'SKV_ORG_NUMBER_MISSING',
    })
    await expect(getOrgnr(stored(null), 'c')).rejects.toMatchObject({ code: 'SKV_ORG_NUMBER_MISSING' })
  })

  it('hashes personnummer with company salt: never the raw value', () => {
    const hash = hashPnr('company-1', '19830101-9876', 'test-secret')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain('9876')
    expect(hashPnr('company-2', '198301019876', 'test-secret')).not.toBe(hash)
    // Same pnr + company → stable.
    expect(hashPnr('company-1', '198301019876', 'test-secret')).toBe(hash)
  })
})

describe('handleWebhook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('rejects messages without a matching auth header (401)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ company_id: 'company-1', auth_secret: 'right-secret' }], error: null })

    const result = await handleWebhook(supabase as never, message(), 'wrong-secret')
    expect(result.status).toBe(401)
  })

  it('throws, and does not refuse the secret, when the subscriptions could not be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(UNREAD)
    await expect(handleWebhook(supabase as never, message(), 'right-secret')).rejects.toMatchObject({ code: 'TRANSIENT_ERROR' })
  })

  it('rejects messages for unknown orgnr (401)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [], error: null })

    const result = await handleWebhook(supabase as never, message(), 'any')
    expect(result.status).toBe(401)
  })

  it('acks the subscription test message without touching submissions', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ company_id: 'company-1', auth_secret: 's3cret' }], error: null })

    const result = await handleWebhook(
      supabase as never,
      message({ nr: -1, data: { version: '2.0', status: 'test' } }),
      's3cret',
    )
    expect(result.status).toBe(200)
    expect(result.body.ok).toBe(true)
  })

  it('applies a real status event to the matching submission and emits events', async () => {
    const emitted: string[] = []
    eventBus.on('arsredovisning.status_changed', (payload) => {
      emitted.push(`changed:${payload.status}`)
    })
    eventBus.on('arsredovisning.registered', () => {
      emitted.push('registered')
    })

    const { supabase, enqueue } = createQueuedMockSupabase()
    // 1) subscription lookup
    enqueue({ data: [{ company_id: 'company-1', auth_secret: 's3cret' }], error: null })
    // 2) submission lookup by idnummer
    enqueue({
      data: [
        {
          id: 'sub-1',
          status: 'uploaded',
          fiscal_period_id: 'period-1',
          user_id: 'user-1',
          company_id: 'company-1',
        },
      ],
      error: null,
    })
    // 3) update
    enqueue({ data: null, error: null })

    const result = await handleWebhook(
      supabase as never,
      message({ data: { version: '2.0', handlingsinfo: [{ handling: 'arsredovisning', idnummer: '49679' }], status: 'arsred_registrerad' } }),
      's3cret',
    )
    expect(result.status).toBe(200)
    expect(emitted).toContain('changed:registrerad')
    expect(emitted).toContain('registered')
  })

  // Bolagsverket sends a message again after any answer but a success, and
  // never one that was acknowledged.
  describe('a message the database did not let it apply', () => {
    const SUBSCRIPTION = { data: [{ company_id: 'company-1', auth_secret: 's3cret', environment: 'prod' }] }
    const filed = {
      id: 'sub-1',
      status: 'uploaded',
      fiscal_period_id: 'period-1',
      user_id: 'user-1',
      company_id: 'company-1',
      annual_report_version_id: null,
      handling_typ: 'arsredovisning_kompletteras',
      idnummer: '49679',
    }
    const report = { ...filed, id: 'sub-2', handling_typ: 'revisionsberattelse', idnummer: '49680' }
    const unknown = {
      ...filed,
      status: 'unknown',
      idnummer: null,
      annual_report_version_id: 'version-1',
      upload_started_at: '2026-06-01T07:00:00.000Z',
    }
    const registered = message({
      data: {
        version: '2.0',
        handlingsinfo: [
          { handling: 'arsredovisning', idnummer: '49679', kontrollsumma: { digest: 'ksum', algoritm: 'SHA-256', upplysning: null } },
          { handling: 'revisionsberattelse', idnummer: '49680' },
        ],
        status: 'arsred_registrerad',
      },
    })

    it.each([
      ['the filing it is about was not read', [UNREAD]],
      ['the upload with its kontrollsumma was not looked for', [{ data: [] }, UNREAD]],
      ['the version of that upload was not read', [{ data: [] }, { data: [unknown] }, UNREAD]],
      ['the new status was not saved', [{ data: [filed] }, UNREAD]],
    ])('is not acknowledged when %s', async (_what, answers) => {
      const emitted: string[] = []
      eventBus.on('arsredovisning.status_changed', (payload) => {
        emitted.push(payload.submissionId)
      })
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      enqueueMany([SUBSCRIPTION, ...answers])

      await expect(handleWebhook(supabase as never, registered, 's3cret', makeLog())).rejects.toMatchObject({ outage: true })
      expect(emitted).toEqual([])
    })

    it('is not acknowledged either when the filing was locked by another transaction', async () => {
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      enqueueMany([SUBSCRIPTION, { data: [filed] }, { error: { message: 'canceling statement due to lock timeout', code: '55P03' } }])

      await expect(handleWebhook(supabase as never, registered, 's3cret', makeLog())).rejects.toMatchObject({ code: '55P03' })
    })

    it('is applied in full when it comes again, and tells nothing twice', async () => {
      const emitted: string[] = []
      eventBus.on('arsredovisning.status_changed', (payload) => {
        emitted.push(payload.submissionId)
      })
      const { supabase, enqueueMany } = createQueuedMockSupabase()

      enqueueMany([SUBSCRIPTION, { data: [filed, report] }, {}, UNREAD]) // the årsredovisning is saved, the revisionsberättelse is not
      await expect(handleWebhook(supabase as never, registered, 's3cret', makeLog())).rejects.toMatchObject({ outage: true })
      expect(emitted).toEqual(['sub-1'])

      enqueueMany([SUBSCRIPTION, { data: [{ ...filed, status: 'registrerad' }, report] }, {}])
      expect((await handleWebhook(supabase as never, registered, 's3cret', makeLog())).status).toBe(200)
      expect(emitted).toEqual(['sub-1', 'sub-2'])
    })

    it.each([
      ['the state machine', 'P0001', 'Ogiltig statusövergång för årsredovisningsinlämning: avslutad till registrerad'],
      ['a constraint', '23505', 'duplicate key value violates unique constraint'],
    ])('is acknowledged when %s refused the step: it would refuse it again', async (_what, code, refusal) => {
      const log = makeLog()
      const { supabase, enqueueMany } = createQueuedMockSupabase()
      enqueueMany([
        SUBSCRIPTION,
        { data: [{ ...filed, status: 'avslutad' }] },
        { error: { message: refusal, code } },
      ])

      expect((await handleWebhook(supabase as never, registered, 's3cret', log)).status).toBe(200)
      expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/rejected/), expect.objectContaining({ submissionId: 'sub-1' }))
    })
  })

  it('rejects malformed payloads (400)', async () => {
    const { supabase } = createQueuedMockSupabase()
    const result = await handleWebhook(
      supabase as never,
      {} as never,
      's3cret',
    )
    expect(result.status).toBe(400)
  })
})

describe('applyHandelse', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('emits forelagd event on föreläggande and skips unknown statuses', async () => {
    const emitted: string[] = []
    eventBus.on('arsredovisning.forelagd', () => {
      emitted.push('forelagd')
    })

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        {
          id: 'sub-1',
          status: 'inkommen',
          fiscal_period_id: 'period-1',
          user_id: 'user-1',
          company_id: 'company-1',
        },
      ],
      error: null,
    })
    enqueue({ data: null, error: null })

    await applyHandelse(
      supabase as never,
      message({ data: { version: '2.0', handlingsinfo: [{ handling: 'arsredovisning', idnummer: '49679' }], status: 'arsred_forelaggande_skickat' } }),
      ['company-1'],
    )
    expect(emitted).toEqual(['forelagd'])

    // Unknown status: nothing should be queried or emitted.
    await applyHandelse(
      supabase as never,
      message({ data: { version: '2.0', status: 'test' } }),
      ['company-1'],
    )
    expect(emitted).toEqual(['forelagd'])
  })

  it('does not emit when the stored status already matches', async () => {
    const emitted: string[] = []
    eventBus.on('arsredovisning.status_changed', () => {
      emitted.push('changed')
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        {
          id: 'sub-1',
          status: 'inkommen',
          fiscal_period_id: 'period-1',
          user_id: 'user-1',
          company_id: 'company-1',
        },
      ],
      error: null,
    })

    await applyHandelse(supabase as never, message(), ['company-1'])
    expect(emitted).toEqual([])
  })

  it('logs rejected transitions instead of silently continuing', async () => {
    const emitted: string[] = []
    eventBus.on('arsredovisning.status_changed', () => {
      emitted.push('changed')
    })
    const log = makeLog()
    const { supabase, enqueue } = createQueuedMockSupabase()
    // Stored status differs from the incoming one, but the DB trigger
    // rejects the transition.
    enqueue({
      data: [
        {
          id: 'sub-1',
          status: 'registrerad',
          fiscal_period_id: 'period-1',
          user_id: 'user-1',
          company_id: 'company-1',
        },
      ],
      error: null,
    })
    enqueue({ data: null, error: { message: 'Ogiltig statusövergång: registrerad → inkommen', code: 'P0001' } })

    await applyHandelse(supabase as never, message(), ['company-1'], log)
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0][0]).toMatch(/rejected/)
    expect(emitted).toEqual([])
  })
})

describe('submitArsredovisning', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(uploadDocument).mockResolvedValue({ id: 'doc-1' } as never)
  })

  it('refuses when an active submission already exists for the fiscal period', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { org_number: '556000-1111' }, error: null }) // company_settings
    enqueue({
      data: {
        id: 'version-1',
        status: 'signed',
        ixbrl_data: makeInput(),
        validation_summary: eligibleValidation,
      },
      error: null,
    })
    enqueue({ data: [{ id: 'sub-0', status: 'uploaded' }], error: null }) // active submissions

    await expect(
      submitArsredovisning(
        { supabase: supabase as never, client: makeClientMock(), appUrl: 'https://app.test', log: makeLog() },
        submitParams,
      ),
    ).rejects.toMatchObject({
      name: 'BolagsverketSubmissionError',
      code: 'BOLAGSVERKET_SUBMISSION_EXISTS',
    })
  })

  it('blocks a signed version that is not eligible for connected filing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { org_number: '556000-1111' }, error: null })
    enqueue({
      data: {
        id: 'version-1',
        status: 'signed',
        ixbrl_data: makeInput(),
        validation_summary: {
          digital_filing_eligible: false,
          digital_issues: [{ code: 'AR-DIGITAL-AUDIT' }],
        },
      },
      error: null,
    })

    await expect(
      submitArsredovisning(
        {
          supabase: supabase as never,
          client: makeClientMock(),
          appUrl: 'https://app.test',
          log: makeLog(),
        },
        submitParams,
      ),
    ).rejects.toMatchObject({ code: 'BOLAGSVERKET_DIGITAL_INELIGIBLE' })
  })

  it('does not file a K3 version once the K3 flag is off, even one locked while it was on', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    try {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { org_number: '556000-1111' }, error: null })
      enqueue({
        data: {
          id: 'version-k3',
          status: 'signed',
          ixbrl_data: makeK3Input(),
          entry_point: 'k3-ab-risbs-2021-10-31',
          taxonomy_version: '2021-10-31',
          validation_summary: eligibleValidation,
        },
        error: null,
      })
      await expect(
        submitArsredovisning(
          { supabase: supabase as never, client: makeClientMock(), appUrl: 'https://app.test', log: makeLog() },
          submitParams,
        ),
      ).rejects.toMatchObject({ code: 'BOLAGSVERKET_K3_FILING_CLOSED', details: { annual_report_version_id: 'version-k3' } })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("does not file a K3 version for a company its own K3 switch names while the K3 flags are off: no call reaches Bolagsverket's production", async () => {
    // The company that makes Bolagsverket's K3 test files is named by the
    // switch: while the K3 flags are off it files nothing, not even through a
    // client set for Bolagsverket's production.
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', submitParams.companyId)
    try {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { org_number: '556000-1111' }, error: null })
      enqueue({
        data: {
          id: 'version-k3',
          status: 'signed',
          ixbrl_data: makeK3Input(),
          entry_point: 'k3-ab-risbs-2021-10-31',
          taxonomy_version: '2021-10-31',
          // Eligible as if frozen so: the kill switch still holds.
          validation_summary: eligibleValidation,
        },
        error: null,
      })
      const client = makeClientMock({ environment: 'prod' })
      await expect(
        submitArsredovisning(
          { supabase: supabase as never, client, appUrl: 'https://app.test', log: makeLog() },
          submitParams,
        ),
      ).rejects.toMatchObject({ code: 'BOLAGSVERKET_K3_FILING_CLOSED', details: { annual_report_version_id: 'version-k3' } })
      const mock = client as unknown as Record<string, ReturnType<typeof vi.fn>>
      for (const call of ['createInlamningToken', 'createChecksumToken', 'createChecksum', 'kontrollera', 'lamnaIn']) {
        expect(mock[call]).not.toHaveBeenCalled()
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('requires the certificate signer to match the immutable version', async () => {
    const { supabase } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      {
        data: {
          id: 'version-1',
          status: 'signed',
          ixbrl_data: makeInput(),
          taxonomy_version: '2024-09-12',
          validation_summary: eligibleValidation,
        },
      },
      { data: [] },
      { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions: version-1 is the newest locked
      { data: { id: 'acc-1' } },
      {
        data: [
          {
            signer_name: 'Anna Svensson',
            role: 'VD',
            signed_at: '2026-03-01T10:00:00Z',
            status: 'signed',
            signing_method: 'paper_original',
            evidence_reference: 'Arkiv A-1',
          },
        ],
      },
    ])

    await expect(
      submitArsredovisning(
        {
          supabase,
          client: makeClientMock(),
          appUrl: 'https://app.test',
          log: makeLog(),
        },
        {
          ...submitParams,
          undertecknare: { ...submitParams.undertecknare, fornamn: 'Någon annan' },
        },
      ),
    ).rejects.toMatchObject({
      code: 'BOLAGSVERKET_CERTIFICATE_SIGNER_MISMATCH',
    })
  })

  it.each([
    ['failed', 'BOLAGSVERKET_ARELLE_FAILED'],
    ['unavailable', 'BOLAGSVERKET_ARELLE_UNAVAILABLE'],
  ] as const)('stops an årsredovisning Arelle reports as %s before it is checked, archived or uploaded', async (status, code) => {
    const issues = [{ code: 'ARELLE', severity: 'error' as const, message: 'Arelle reported a validation issue.' }]
    vi.mocked(validateIxbrlWithArelle).mockResolvedValueOnce({ status, validator_version: null, issues })
    const { supabase, inserts } = makeRecordingSupabase(queueToUpload())
    const client = makeClientMock()

    await expect(
      submitArsredovisning({ supabase, client, appUrl: 'https://app.test', log: makeLog() }, submitParams),
    ).rejects.toMatchObject({ code, details: { issues } })

    // The run is kept as it was read, and no submission row exists.
    expect(inserts.map((insert) => [insert.table, insert.payload.validation_layer, insert.payload.status])).toEqual([
      ['annual_report_validation_runs', 'local', 'passed'],
      ['annual_report_validation_runs', 'arelle', status],
    ])
    const mock = client as unknown as Record<string, ReturnType<typeof vi.fn>>
    expect(mock.kontrollera).not.toHaveBeenCalled()
    expect(mock.lamnaIn).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('marks the submission as unknown and blocks an automatic retry when upload is uncertain', async () => {
    const { supabase, updates } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } }, // getOrgnr
      {
        data: {
          id: 'version-1',
          status: 'signed',
          ixbrl_data: makeInput(),
          taxonomy_version: '2024-09-12',
          validation_summary: eligibleValidation,
        },
      },
      { data: [] },                            // no active submission
      { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions: version-1 is the newest locked
      { data: { id: 'acc-1' } },               // avtal acceptance exists
      { data: [{ signer_name: 'Anna Svensson', role: 'VD', signed_at: '2026-03-01T10:00:00Z', status: 'signed', signing_method: 'paper_original', evidence_reference: 'Arkiv A-1' }] },
      { data: null },                          // no AGM recorded after the lock
      { data: null },                          // no profile: no revisorspåteckning
      {},                                      // local validation run
      {},                                      // Arelle validation run
      { data: null },                          // no exact request
      { data: { id: 'sub-1' } },               // insert submission row
      {},                                      // update → kontrollerad
      {},                                      // archive link update
      {},                                      // update → sending
      {},                                      // update → unknown
    ])
    const client = makeClientMock({
      lamnaIn: vi.fn(async () => {
        throw new Error('inlamning exploded')
      }),
    })
    const log = makeLog()

    const result = await submitArsredovisning(
      { supabase, client, appUrl: 'https://app.test', log },
      submitParams,
    )

    expect(result.outcome).toBe('state_unknown')
    const unknownUpdate = updates.find((u) => u.payload.status === 'unknown')
    expect(unknownUpdate).toBeDefined()
    expect(unknownUpdate!.payload.error_message).toContain('inlamning exploded')
    // Bolagsverket never confirmed it: not a filing to tell anyone about.
    expect(noticeFirstProdFiling).not.toHaveBeenCalled()
  })

  it('offers an upload Bolagsverket confirmed to the first-filing notice even when the local status cannot be saved', async () => {
    const { supabase } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } }, // getOrgnr
      {
        data: {
          id: 'version-1',
          status: 'signed',
          ixbrl_data: makeInput(),
          taxonomy_version: '2024-09-12',
          validation_summary: eligibleValidation,
        },
      },
      { data: [] },                            // no active submission
      { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions: version-1 is the newest locked
      { data: { id: 'acc-1' } },               // avtal acceptance exists
      { data: [{ signer_name: 'Anna Svensson', role: 'VD', signed_at: '2026-03-01T10:00:00Z', status: 'signed', signing_method: 'paper_original', evidence_reference: 'Arkiv A-1' }] },
      { data: null },                          // no AGM recorded after the lock
      { data: null },                          // no profile: no revisorspåteckning
      {},                                      // local validation run
      {},                                      // Arelle validation run
      { data: null },                          // no exact request
      { data: { id: 'sub-1' } },               // insert submission row
      {},                                      // update → kontrollerad
      {},                                      // archive link update
      {},                                      // update → sending
      { error: { message: 'connection reset' } }, // update → uploaded fails
    ])
    const recovery = makeRecordingSupabase([{}])
    vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(recovery.supabase as never)

    const result = await submitArsredovisning(
      { supabase, client: makeClientMock(), appUrl: 'https://app.test', log: makeLog() },
      submitParams,
    )

    expect(result.outcome).toBe('state_unknown')
    expect(recovery.updates[0]?.payload).toMatchObject({ status: 'unknown', idnummer: '49679' })
    expect(noticeFirstProdFiling).toHaveBeenCalledTimes(1)
    expect(noticeFirstProdFiling).toHaveBeenCalledWith(
      expect.objectContaining({ submissionId: 'sub-1', idnummer: '49679' }),
      expect.anything(),
    )
  })

  it('blocks filing when the exact uploaded bytes cannot be archived first', async () => {
    vi.mocked(uploadDocument).mockRejectedValueOnce(new Error('magic bytes rejected'))
    const { supabase, updates } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } }, // getOrgnr
      {
        data: {
          id: 'version-1',
          status: 'signed',
          ixbrl_data: makeInput(),
          taxonomy_version: '2024-09-12',
          validation_summary: eligibleValidation,
        },
      },
      { data: [] },                            // no active submission
      { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions: version-1 is the newest locked
      { data: { id: 'acc-1' } },               // avtal acceptance exists
      { data: [{ signer_name: 'Anna Svensson', role: 'VD', signed_at: '2026-03-01T10:00:00Z', status: 'signed', signing_method: 'paper_original', evidence_reference: 'Arkiv A-1' }] },
      { data: null },                          // no AGM recorded after the lock
      { data: null },                          // no profile: no revisorspåteckning
      {},                                      // local validation run
      {},                                      // Arelle validation run
      { data: null },                          // no exact request
      { data: { id: 'sub-1' } },               // insert submission row
      {},                                      // update → kontrollerad
      {},                                      // archive failure update
      {},                                      // mark submission error
    ])
    const log = makeLog()

    await expect(
      submitArsredovisning(
        { supabase, client: makeClientMock(), appUrl: 'https://app.test', log },
        submitParams,
      ),
    ).rejects.toThrow('Dokumentarkivering misslyckades')

    // The failure is logged AND visible on the row.
    const docFailureUpdate = updates.find(
      (u) => typeof u.payload.error_message === 'string' && !u.payload.status,
    )
    expect(docFailureUpdate).toBeDefined()
    expect(docFailureUpdate!.payload.error_message).toContain('magic bytes rejected')

    expect(updates.some((update) => update.payload.status === 'sending')).toBe(false)
  })

  it('reuses a stopped kontrollera row when the user explicitly accepts warnings', async () => {
    const { supabase, updates } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      {
        data: {
          id: 'version-1',
          status: 'signed',
          ixbrl_data: makeInput(),
          taxonomy_version: '2024-09-12',
          validation_summary: eligibleValidation,
        },
      },
      { data: [] },
      { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions: version-1 is the newest locked
      { data: { id: 'acc-1' } },
      {
        data: [
          {
            signer_name: 'Anna Svensson',
            role: 'VD',
            signed_at: '2026-03-01T10:00:00Z',
            status: 'signed',
            signing_method: 'paper_original',
            evidence_reference: 'Arkiv A-1',
          },
        ],
      },
      { data: null }, // no AGM recorded after the lock
      { data: null }, // no profile: no revisorspåteckning
      {},
      {},
      { data: { id: 'sub-1', status: 'kontrollerad' } },
      { data: { id: 'sub-1' } },
      {},
      {},
      {},
      {},
      {},
    ])

    const result = await submitArsredovisning(
      { supabase, client: makeClientMock(), appUrl: '', log: makeLog() },
      { ...submitParams, ignoreWarnings: true },
    )

    expect(result.outcome).toBe('uploaded')
    expect(updates.some((update) => update.payload.status === 'draft')).toBe(true)
    expect(updates.some((update) => update.payload.status === 'uploaded')).toBe(true)
    // A confirmed upload is offered to the first-filing notice, which decides itself.
    expect(noticeFirstProdFiling).toHaveBeenCalledTimes(1)
    expect(noticeFirstProdFiling).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: 'test',
        submissionId: 'sub-1',
        companyId: submitParams.companyId,
        handlingTyp: 'arsredovisning_komplett',
        idnummer: '49679',
        // The version it files picks the framework's notice (first-filing-notice.ts).
        fiscalPeriodId: 'period-1',
        annualReportVersionId: 'version-1',
      }),
      expect.anything(),
    )
    expect(validateIxbrlWithArelle).toHaveBeenCalledWith(
      expect.stringContaining('checksum:ksum'),
    )
    const archivedFile = vi.mocked(uploadDocument).mock.calls[0][3]
    expect(Buffer.from(archivedFile.buffer).toString('utf8')).toContain('checksum:ksum')
  })

  it('exports BolagsverketSubmissionError with a stable code', () => {
    const err = new BolagsverketSubmissionError('BOLAGSVERKET_SUBMISSION_EXISTS', 'exists', {
      submission_id: 'sub-1',
    })
    expect(err.code).toBe('BOLAGSVERKET_SUBMISSION_EXISTS')
    expect(err.details).toEqual({ submission_id: 'sub-1' })
  })
})

describe('the revisor package: kompletteras and the separate revisionsberättelse (API 2.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(uploadDocument).mockResolvedValue({ id: 'doc-1' } as never)
  })

  const pateckning = {
    required: true,
    revisionsbolag: null,
    opinion: 'unmodified' as const,
    revisorer: [],
  }

  it('picks the handling type from the påteckning', () => {
    expect(arsredovisningHandlingTyp({})).toBe('arsredovisning_komplett')
    expect(arsredovisningHandlingTyp({ revisorspateckning: null })).toBe('arsredovisning_komplett')
    expect(arsredovisningHandlingTyp({ revisorspateckning: pateckning })).toBe('arsredovisning_kompletteras')
    expect(
      arsredovisningHandlingTyp({
        revisorspateckning: {
          ...pateckning,
          required: false,
          revisorer: [{ firstName: 'Rita', lastName: 'Revisor', titel: 'Godkänd revisor', huvudansvarig: null, signedDate: null }],
        },
      }),
    ).toBe('arsredovisning_kompletteras')
  })

  it('uploads an audited årsredovisning as kompletteras and tells the revisor', async () => {
    const { supabase, updates } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      {
        data: {
          id: 'version-1',
          status: 'signed',
          ixbrl_data: makeInput(),
          taxonomy_version: '2024-09-12',
          validation_summary: eligibleValidation,
        },
      },
      { data: [] }, // no active årsredovisning
      { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions: version-1 is the newest locked
      { data: { id: 'acc-1' } },
      {
        data: [
          { signer_name: 'Karl Karlsson', role: 'Styrelseledamot', signed_at: '2026-02-20T10:00:00Z', status: 'signed', signing_method: 'bankid', evidence_reference: 'receipt:signing/r/s' },
          { signer_name: 'Rita Revisor', role: 'Auktoriserad revisor', signed_at: '2026-02-21T10:00:00Z', status: 'signed', signing_method: 'paper_original', evidence_reference: 'archive:RB-1', pateckning_opinion: 'unmodified', pateckning_firm_name: null },
        ],
      },
      { data: null }, // no AGM recorded after the lock
      // Edited after the påteckning: the filing carries what the revisor's slot froze.
      { data: { auditor_report_required: true, auditor_firm_name: 'Annan byrå AB', auditor_opinion: 'modified' } },
      {}, // local validation run
      {}, // Arelle validation run
      { data: null }, // no exact request
      { data: { id: 'sub-1' } },
      {}, // kontrollerad
      {}, // archive link
      {}, // sending
      {}, // uploaded
      {}, // version filed
    ])
    const client = makeClientMock()
    const result = await submitArsredovisning(
      { supabase, client, appUrl: 'https://app.test', log: makeLog() },
      { ...submitParams, notifieringEpost: ['rita@revisor.se'] },
    )

    expect(result).toMatchObject({ outcome: 'uploaded', handlingTyp: 'arsredovisning_kompletteras' })
    const checked = vi.mocked(runPreflightChecks).mock.calls[0][0]
    expect(checked.underskrifter.signers.map((signer) => signer.lastName)).toEqual(['Karlsson'])
    expect(checked.revisorspateckning).toMatchObject({
      required: true,
      opinion: 'unmodified',
      revisionsbolag: null,
      revisorer: [{ firstName: 'Rita', lastName: 'Revisor', titel: 'Auktoriserad revisor', signedDate: '2026-02-21' }],
    })
    const kontrollera = (client as unknown as { kontrollera: ReturnType<typeof vi.fn> }).kontrollera
    expect(kontrollera.mock.calls[0][2]).toBe('arsredovisning_kompletteras')
    const lamnaIn = (client as unknown as { lamnaIn: ReturnType<typeof vi.fn> }).lamnaIn
    expect(lamnaIn.mock.calls[0][1]).toMatchObject({
      typ: 'arsredovisning_kompletteras',
      notifieringEpostadresser: ['rita@revisor.se'],
      epostadresser: ['anna@example.com'],
    })
    expect(updates.some((update) => update.table === 'annual_report_versions' && update.payload.status === 'filed')).toBe(true)
  })

  const RB_XHTML =
    '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Revisionsberättelse</title></head><body>' +
    '<div style="display:none"><ix:header><ix:references><link:schemaRef xlink:type="simple" ' +
    'xlink:href="http://xbrl.taxonomier.se/se/fr/ar/rar/2020-12-01/se-ar-rar-2020-12-01.xsd"/></ix:references></ix:header></div></body></html>'

  const rbParams = {
    companyId: 'company-1',
    userId: 'user-1',
    fiscalPeriodId: 'period-1',
    avsandarePnr: '198001019879',
    undertecknare: { pnr: '197501019876', fornamn: 'Rita', efternamn: 'Revisor', epost: 'rita@revisor.se' },
    xhtml: RB_XHTML,
    notifieringEpost: ['anna@example.com'],
  }

  it('recognises a revisionsberättelse in iXBRL and refuses anything else', () => {
    expect(inspectRevisionsberattelse(RB_XHTML)).toEqual({
      entryPoint: 'se-ar-rar-2020-12-01',
      taxonomyVersion: '2020-12-01',
    })
    const arsredovisning = RB_XHTML.replace(
      'se/fr/ar/rar/2020-12-01/se-ar-rar-2020-12-01.xsd',
      'se/fr/gaap/k2-all/ab/risbs/2024-09-12/se-k2-ab-risbs-2024-09-12.xsd',
    )
    expect(() => inspectRevisionsberattelse(arsredovisning)).toThrow(BolagsverketSubmissionError)
    expect(() => inspectRevisionsberattelse('not a document')).toThrow(
      expect.objectContaining({ code: 'BOLAGSVERKET_RB_INVALID_FILE' }),
    )
    expect(() => inspectRevisionsberattelse(RB_XHTML + ' '.repeat(5 * 1024 * 1024))).toThrow(
      expect.objectContaining({ code: 'BOLAGSVERKET_RB_INVALID_FILE' }),
    )
  })

  it('refuses a revisionsberättelse before the årsredovisning went up as kompletteras', async () => {
    const { supabase } = makeRecordingSupabase([{ data: { org_number: '5560001111' } }, { data: [] }])
    await expect(
      submitRevisionsberattelse({ supabase, client: makeClientMock(), appUrl: 'https://app.test', log: makeLog() }, rbParams),
    ).rejects.toMatchObject({ code: 'BOLAGSVERKET_RB_NO_ARSREDOVISNING' })
  })

  it('refuses a second revisionsberättelse while one is open with Bolagsverket', async () => {
    const { supabase } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      { data: [{ id: 'sub-ar', annual_report_version_id: 'version-1', status: 'inkommen' }] },
      { data: [{ id: 'sub-rb', status: 'uploaded' }] },
    ])
    await expect(
      submitRevisionsberattelse({ supabase, client: makeClientMock(), appUrl: 'https://app.test', log: makeLog() }, rbParams),
    ).rejects.toMatchObject({ code: 'BOLAGSVERKET_SUBMISSION_EXISTS' })
  })

  it('asks for the avtalstext before anything is sent', async () => {
    const { supabase } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      { data: [{ id: 'sub-ar', annual_report_version_id: 'version-1', status: 'uploaded' }] },
      { data: [] },
      {}, // Arelle validation run
      { data: null }, // not accepted yet
    ])
    const client = makeClientMock()
    const result = await submitRevisionsberattelse({ supabase, client, appUrl: 'https://app.test', log: makeLog() }, rbParams)
    expect(result).toMatchObject({ outcome: 'avtal_required', avtalstextAndrad: '2017-12-06' })
    expect((client as unknown as { kontrollera: ReturnType<typeof vi.fn> }).kontrollera).not.toHaveBeenCalled()
  })

  it("uploads the revisor's file as revisionsberattelse, signed by the revisor, archived first", async () => {
    const { supabase, updates, inserts } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      { data: [{ id: 'sub-ar', annual_report_version_id: 'version-1', status: 'inkommen', entry_point: 'k3-ab-risbs-2021-10-31' }] },
      { data: [] }, // no open revisionsberättelse
      {}, // Arelle validation run
      { data: { id: 'acc-1' } },
      { data: { period_end: '2025-12-31' } },
      { data: null }, // no exact request
      { data: { id: 'sub-rb' } },
      {}, // kontrollerad
      {}, // archive link
      {}, // sending
      {}, // uploaded
    ])
    const client = makeClientMock()
    const result = await submitRevisionsberattelse({ supabase, client, appUrl: 'https://app.test', log: makeLog() }, rbParams)

    expect(result).toMatchObject({ outcome: 'uploaded', submissionId: 'sub-rb', handlingTyp: 'revisionsberattelse' })
    const kontrollera = (client as unknown as { kontrollera: ReturnType<typeof vi.fn> }).kontrollera
    expect(kontrollera.mock.calls[0][2]).toBe('revisionsberattelse')
    expect(Buffer.from(kontrollera.mock.calls[0][1], 'base64').toString('utf8')).toBe(RB_XHTML)
    const lamnaIn = (client as unknown as { lamnaIn: ReturnType<typeof vi.fn> }).lamnaIn
    expect(lamnaIn.mock.calls[0][1]).toMatchObject({
      typ: 'revisionsberattelse',
      undertecknare: '197501019876',
      epostadresser: ['rita@revisor.se'],
      notifieringEpostadresser: ['anna@example.com'],
    })
    expect(vi.mocked(uploadDocument).mock.calls[0][3].name).toBe('revisionsberattelse-2025-12-31-inlamnad.xhtml')
    // The revisionsberättelse completes the årsredovisning: its version is
    // not touched. Arelle validated the revisor's exact bytes first, and the
    // run is kept with the årsredovisning's version under the file's hash.
    expect(updates.some((update) => update.table === 'annual_report_versions')).toBe(false)
    expect(validateIxbrlWithArelle).toHaveBeenCalledWith(RB_XHTML, { filename: 'revisionsberattelse.xhtml' })
    expect(inserts.find((insert) => insert.table === 'annual_report_validation_runs')?.payload).toMatchObject({
      version_id: 'version-1',
      validation_layer: 'arelle',
      status: 'passed',
      artifact_hash: createHash('sha256').update(RB_XHTML).digest('hex'),
    })
    // The notice gets the version the årsredovisning row names, never the
    // row's own entry point: a company member may write that row, so the
    // notice reads the version and takes its framework only once the server
    // locked it (first-filing-notice.ts).
    expect(noticeFirstProdFiling).toHaveBeenCalledWith(
      expect.objectContaining({
        submissionId: 'sub-rb',
        handlingTyp: 'revisionsberattelse',
        fiscalPeriodId: 'period-1',
        annualReportVersionId: 'version-1',
      }),
      expect.anything(),
    )
    expect(vi.mocked(noticeFirstProdFiling).mock.calls[0][0]).not.toHaveProperty('entryPoint')
  })

  it.each([
    ['failed', 'BOLAGSVERKET_RB_ARELLE_FAILED'],
    ['unavailable', 'BOLAGSVERKET_ARELLE_UNAVAILABLE'],
  ] as const)('stops a revisionsberättelse Arelle reports as %s before anything is sent', async (status, code) => {
    vi.mocked(validateIxbrlWithArelle).mockResolvedValueOnce({
      status,
      validator_version: 'test',
      issues: [{ code: 'xbrl.5.2.5.2', severity: 'error', message: 'Invalid fact' }],
    })
    const { supabase, inserts } = makeRecordingSupabase([
      { data: { org_number: '5560001111' } },
      { data: [{ id: 'sub-ar', annual_report_version_id: 'version-1', status: 'inkommen' }] },
      { data: [] },
      {}, // Arelle validation run
    ])
    const client = makeClientMock()
    await expect(
      submitRevisionsberattelse({ supabase, client, appUrl: 'https://app.test', log: makeLog() }, rbParams),
    ).rejects.toMatchObject({ code, details: { issues: [{ code: 'xbrl.5.2.5.2' }] } })
    expect(inserts.find((insert) => insert.table === 'annual_report_validation_runs')?.payload).toMatchObject({ status })
    const mock = client as unknown as Record<string, ReturnType<typeof vi.fn>>
    expect(mock.createInlamningToken).not.toHaveBeenCalled()
    expect(mock.kontrollera).not.toHaveBeenCalled()
    expect(mock.lamnaIn).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('moves both handlings of a case and notifies once for the årsredovisning', async () => {
    const emitted: string[] = []
    eventBus.on('arsredovisning.status_changed', (payload) => {
      emitted.push(`changed:${payload.submissionId}`)
    })
    eventBus.on('arsredovisning.registered', (payload) => {
      emitted.push(`registered:${payload.submissionId}`)
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'sub-ar', status: 'inkommen', fiscal_period_id: 'period-1', user_id: 'user-1', company_id: 'company-1', annual_report_version_id: 'version-1', handling_typ: 'arsredovisning_kompletteras' },
        { id: 'sub-rb', status: 'inkommen', fiscal_period_id: 'period-1', user_id: 'user-1', company_id: 'company-1', annual_report_version_id: 'version-1', handling_typ: 'revisionsberattelse' },
      ],
      error: null,
    })
    enqueue({ data: null, error: null }) // ÅR status
    enqueue({ data: null, error: null }) // version registered
    enqueue({ data: null, error: null }) // RB status

    await applyHandelse(
      supabase as never,
      message({
        data: {
          version: '2.0',
          handlingsinfo: [
            { handling: 'arsredovisning', idnummer: '49679' },
            { handling: 'revisionsberattelse', idnummer: '49680' },
          ],
          status: 'arsred_registrerad',
        },
      }),
      ['company-1'],
    )

    expect(emitted).toEqual(['changed:sub-ar', 'registered:sub-ar', 'changed:sub-rb'])
    expect(findCalls('arsredovisning_submissions', 'in')[0]).toEqual(['idnummer', ['49679', '49680']])
  })
})

/** The queue of a filing that reaches the upload (update → sending), as the tests above build it. */
function queueToUpload(): Array<{ data?: unknown; error?: unknown }> {
  return [
    { data: { org_number: '5560001111' } }, // getOrgnr
    {
      data: {
        id: 'version-1',
        status: 'signed',
        version_number: 1,
        ixbrl_data: makeInput(),
        taxonomy_version: '2024-09-12',
        validation_summary: eligibleValidation,
      },
    },
    { data: [] }, // no active submission
    { data: [{ id: 'version-1', version_number: 1, status: 'signed' }] }, // the year's versions
    { data: { id: 'acc-1' } }, // avtal acceptance exists
    { data: [{ signer_name: 'Anna Svensson', role: 'VD', signed_at: '2026-03-01T10:00:00Z', status: 'signed', signing_method: 'paper_original', evidence_reference: 'Arkiv A-1' }] },
    { data: null }, // no AGM recorded after the lock
    { data: null }, // no profile: no revisorspåteckning
    {}, // local validation run
    {}, // Arelle validation run
    { data: null }, // no exact request
    { data: { id: 'sub-1' } }, // insert submission row
    {}, // update → kontrollerad
    {}, // archive link update
    {}, // update → sending
  ]
}

describe("the upload's answer: refused, or unknown whether it arrived", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(uploadDocument).mockResolvedValue({ id: 'doc-1' } as never)
  })

  it('stores an HTTP 4xx answer (felkod 7003 Felaktig token) as error with the message, so a new attempt may follow', async () => {
    const refusal = new BolagsverketApiError('Felaktig token.', 400, '{"felkod":"7003"}')
    const { supabase, updates } = makeRecordingSupabase([...queueToUpload(), {} /* update → error */])
    const log = makeLog()

    await expect(
      submitArsredovisning(
        { supabase, client: makeClientMock({ lamnaIn: vi.fn(async () => { throw refusal }) }), appUrl: 'https://app.test', log },
        submitParams,
      ),
    ).rejects.toBe(refusal)

    const after = updates.slice(updates.findIndex((update) => update.payload.status === 'sending') + 1)
    expect(after).toEqual([
      { table: 'arsredovisning_submissions', payload: { status: 'error', error_message: 'Felaktig token.' } },
    ])
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/refused the upload/), expect.objectContaining({ upstreamStatus: 400 }))
    // Nothing reached Bolagsverket: no subscription, no first-filing notice.
    expect(createServiceClientNoCookies).not.toHaveBeenCalled()
    expect(noticeFirstProdFiling).not.toHaveBeenCalled()
  })

  it.each([
    ['a 400 with felkod 4001 (not a valid iXBRL file)', new BolagsverketApiError('Dokumentet är inte en giltig iXBRL-fil.', 400, '{"felkod":"4001"}')],
    ['a 404 with felkod 4005 (no such orgnr)', new BolagsverketApiError('Ingen träff på organisationsnumret hos Bolagsverket.', 404, '{"kod":4005}')],
    ['a 400 with felkod 9004 as a "NNNN=text" line', new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, '9004=Tekniskt felaktig request.')],
  ])('stores %s as error: Bolagsverket refused it before storing it', async (_case, refusal) => {
    const { supabase, updates } = makeRecordingSupabase([...queueToUpload(), {} /* update → error */])

    await expect(
      submitArsredovisning(
        { supabase, client: makeClientMock({ lamnaIn: vi.fn(async () => { throw refusal }) }), appUrl: 'https://app.test', log: makeLog() },
        submitParams,
      ),
    ).rejects.toBe(refusal)

    expect(updates.at(-1)).toEqual({
      table: 'arsredovisning_submissions',
      payload: { status: 'error', error_message: refusal.message },
    })
  })

  it.each([
    ['a 400 with felkod 7002 (the token could not be removed, possibly after storing)', new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, '{"felkod":"7002"}')],
    ['a 400 with felkod 9001 (no answer from an underlying system)', new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, '9001=Inget svar på grund av timeout från datakälla.')],
    ['a 400 without a felkod', new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, 'Bad Request')],
    ['a 408 from a gateway, even with a refusal felkod', new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 408).', 408, '{"felkod":"7003"}')],
    ['a 429', new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 429).', 429, '')],
    ['a 5xx', new BolagsverketApiError('Bolagsverkets tjänst är tillfälligt otillgänglig.', 503, '')],
    ['a timeout', new BolagsverketApiError('Kunde inte nå Bolagsverket (timeout).', 0, '')],
    ['an answer that cannot be read', new BolagsverketApiError('Oväntat svar från Bolagsverket (inte JSON).', 200, '<html>')],
    ["the firewall's page", new BolagsverketApiError('Bolagsverkets brandvägg svarade i stället för tjänsten.', 200, '<html><head><title>Request Rejected</title></head></html>')],
    ['a network failure', new Error('socket hang up')],
  ])('keeps %s as unknown: the document may have arrived', async (_case, failure) => {
    const { supabase, updates } = makeRecordingSupabase([...queueToUpload(), {} /* update → unknown */])

    const result = await submitArsredovisning(
      { supabase, client: makeClientMock({ lamnaIn: vi.fn(async () => { throw failure }) }), appUrl: 'https://app.test', log: makeLog() },
      submitParams,
    )

    expect(result.outcome).toBe('state_unknown')
    expect(updates.some((update) => update.payload.status === 'error')).toBe(false)
    expect(updates.at(-1)).toEqual({
      table: 'arsredovisning_submissions',
      payload: { status: 'unknown', error_message: failure.message },
    })
  })

  it('keeps a refused upload unknown when the database does not let sending become error yet', async () => {
    const refusal = new BolagsverketApiError('Felaktig token.', 400, '{"felkod":"7003"}')
    const { supabase, updates } = makeRecordingSupabase([
      ...queueToUpload(),
      { error: { message: 'Ogiltig statusövergång för årsredovisningsinlämning: sending till error' } },
      {}, // update → unknown
    ])
    const log = makeLog()

    const result = await submitArsredovisning(
      { supabase, client: makeClientMock({ lamnaIn: vi.fn(async () => { throw refusal }) }), appUrl: 'https://app.test', log },
      submitParams,
    )

    expect(result.outcome).toBe('state_unknown')
    expect(updates.at(-1)?.payload).toMatchObject({ status: 'unknown' })
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/could not record the refused upload/), expect.anything())
  })

  it('subscribes to händelser after an unknown upload, so the status refresh can follow it', async () => {
    const service = createQueuedMockSupabase()
    service.enqueue({ data: null }) // no subscription for this company
    service.enqueue({ data: null }) // no other company shares the orgnr
    service.enqueue({ data: null }) // insert
    vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(service.supabase as never)
    const createSubscription = vi.fn(async () => undefined)
    const { supabase } = makeRecordingSupabase([...queueToUpload(), {} /* update → unknown */])

    const result = await submitArsredovisning(
      {
        supabase,
        client: makeClientMock({
          createSubscription,
          lamnaIn: vi.fn(async () => { throw new BolagsverketApiError('timeout', 0, '') }),
        }),
        appUrl: 'https://app.test',
        log: makeLog(),
      },
      submitParams,
    )

    expect(result.outcome).toBe('state_unknown')
    expect(createSubscription).toHaveBeenCalledWith(
      'https://app.test/api/extensions/ext/bolagsverket/webhook',
      '5560001111',
      expect.any(String),
    )
  })
})

describe('a subscription Bolagsverket refuses after an upload', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(uploadDocument).mockResolvedValue({ id: 'doc-1' } as never)
  })

  it("logs Bolagsverket's status, felkod and answer, not only the fallback message, and keeps the upload", async () => {
    const service = createQueuedMockSupabase()
    service.enqueue({ data: null }) // no subscription for this company
    service.enqueue({ data: null }) // no other company shares the orgnr
    vi.mocked(createServiceClientNoCookies).mockReturnValueOnce(service.supabase as never)
    const refusal = new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, '{"felkod":"4006","text":"Felaktig url"}')
    const { supabase } = makeRecordingSupabase([...queueToUpload(), {} /* update → unknown */])
    const log = makeLog()

    await submitArsredovisning(
      {
        supabase,
        client: makeClientMock({
          createSubscription: vi.fn(async () => { throw refusal }),
          lamnaIn: vi.fn(async () => { throw new BolagsverketApiError('timeout', 0, '') }),
        }),
        appUrl: 'https://app.test',
        log,
      },
      submitParams,
    )

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/handelseprenumeration could not be created/),
      expect.objectContaining({ upstreamStatus: 400, felkod: '4006', upstreamBody: '{"felkod":"4006","text":"Felaktig url"}' }),
    )
  })
})

describe('checkArsredovisningFilable: only the newest locked version is filed', () => {
  function filable(versions: Array<{ id: string; version_number: number; status: string }>) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { org_number: '556000-1111' } })
    enqueue({
      data: { id: 'version-1', status: 'signed', version_number: 1, ixbrl_data: makeInput(), validation_summary: eligibleValidation },
    })
    enqueue({ data: [] }) // no active submission
    enqueue({ data: versions })
    return checkArsredovisningFilable(supabase as never, {
      companyId: 'company-1',
      fiscalPeriodId: 'period-1',
      annualReportVersionId: 'version-1',
    })
  }

  it('refuses a signed version a later lock replaced, naming the newest', async () => {
    await expect(
      filable([
        { id: 'version-1', version_number: 1, status: 'signed' },
        { id: 'version-2', version_number: 2, status: 'ready_for_signature' },
      ]),
    ).rejects.toMatchObject({
      name: 'BolagsverketSubmissionError',
      code: 'BOLAGSVERKET_VERSION_NOT_NEWEST',
      details: {
        annual_report_version_id: 'version-1',
        version_number: 1,
        newest_version_id: 'version-2',
        newest_version_number: 2,
        newest_status: 'ready_for_signature',
      },
    })
    // Older data may hold two signed versions: only the later one is filed.
    await expect(
      filable([
        { id: 'version-1', version_number: 1, status: 'signed' },
        { id: 'version-2', version_number: 2, status: 'signed' },
      ]),
    ).rejects.toMatchObject({ code: 'BOLAGSVERKET_VERSION_NOT_NEWEST' })
  })

  it('files the newest locked version: a later draft or an earlier superseded one does not count', async () => {
    await expect(
      filable([
        { id: 'version-0', version_number: 0, status: 'superseded' },
        { id: 'version-1', version_number: 1, status: 'signed' },
        { id: 'version-2', version_number: 2, status: 'draft' },
      ]),
    ).resolves.toMatchObject({ orgnr: '5560001111', versionRow: { id: 'version-1' } })
  })
})

describe('checkFilingPreflight: the checks before filing, at staging', () => {
  const params = { companyId: 'company-1', fiscalPeriodId: 'period-1' }
  const versionRow = { id: 'version-1', status: 'signed', version_number: 1, ixbrl_data: makeInput() } as never
  const signatures = [
    { signer_name: 'Anna Svensson', role: 'VD', signed_at: '2026-03-01T10:00:00Z', status: 'signed', signing_method: 'paper_original', evidence_reference: 'Arkiv A-1' },
  ]

  function withStamma(agm: Record<string, unknown> | null) {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: agm }) // the årsstämma recorded since the lock
    enqueue({ data: null }) // no profile: no revisorspåteckning
    return { supabase: supabase as never, findCall }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('checks the document as it would be sent, with the årsstämma recorded since the lock', async () => {
    const { supabase } = withStamma({ agm_date: '2026-04-02', agm_disposition_outcome: 'proposal_approved', agm_disposition_decision: null })
    await expect(checkFilingPreflight(supabase, params, versionRow, signatures)).resolves.toBeUndefined()
    const checked = vi.mocked(runPreflightChecks).mock.calls[0][0]
    expect(checked.faststallelseintyg.arsstammaDatum).toBe('2026-04-02')
    expect(checked.faststallelseintyg.resultatdispositionOutcome).toBe('proposal_approved')
  })

  it('refuses a stämma recorded wrong by its cause, with what failed', async () => {
    const issues = [{ code: '1178', severity: 'error', message: 'Datum för årsstämman får inte vara senare än dagens datum.' }]
    vi.mocked(runPreflightChecks).mockReturnValueOnce({ ok: false, issues, errors: issues, warnings: [] } as never)
    await expect(checkFilingPreflight(withStamma(null).supabase, params, versionRow, signatures)).rejects.toMatchObject({
      code: 'BOLAGSVERKET_AGM_NOT_RECORDED',
      details: { issues },
    })
  })

  it("refuses the document's own errors as the failed checks", async () => {
    const issues = [
      { code: '1178', severity: 'error', message: 'Datum för årsstämman får inte vara senare än dagens datum.' },
      { code: '3005', severity: 'error', message: 'Balansräkningen balanserar inte.' },
    ]
    vi.mocked(runPreflightChecks).mockReturnValueOnce({ ok: false, issues, errors: issues, warnings: [] } as never)
    await expect(checkFilingPreflight(withStamma(null).supabase, params, versionRow, signatures)).rejects.toMatchObject({
      code: 'BOLAGSVERKET_PREFLIGHT_FAILED',
    })
  })
})

describe('settleStaleSending: a sending whose request was cut off', () => {
  const now = new Date('2026-12-09T12:00:00.000Z')

  it('moves sending rows whose upload began more than 20 minutes ago to unknown, saying to check the status', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'sub-1' }] })
    const log = makeLog()

    expect(await settleStaleSending(supabase as never, 'company-1', log, now)).toBe(1)

    expect(STALE_SENDING_MS).toBe(20 * 60 * 1000)
    expect(findCall('arsredovisning_submissions', 'update')).toEqual([{ status: 'unknown', error_message: STALE_SENDING_MESSAGE }])
    expect(findCalls('arsredovisning_submissions', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['status', 'sending'],
    ])
    expect(findCall('arsredovisning_submissions', 'lt')).toEqual(['upload_started_at', '2026-12-09T11:40:00.000Z'])
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/moved to unknown/), expect.objectContaining({ submissionIds: ['sub-1'] }))
  })

  it('moves nothing and says nothing when no sending is stale (or the caller may not write)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const log = makeLog()
    expect(await settleStaleSending(supabase as never, 'company-1', log, now)).toBe(0)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('never fails the read it runs before', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'permission denied' } })
    const log = makeLog()
    expect(await settleStaleSending(supabase as never, 'company-1', log, now)).toBe(0)
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/could not move/), expect.objectContaining({ dbError: 'permission denied' }))
  })
})

describe("applyHandelse: an upload that ended unknown, matched by the document's kontrollsumma", () => {
  const unknownRow = {
    id: 'sub-u',
    status: 'unknown',
    fiscal_period_id: 'period-1',
    user_id: 'user-1',
    company_id: 'company-1',
    annual_report_version_id: 'version-1',
    handling_typ: 'arsredovisning_komplett',
    upload_started_at: '2026-06-01T07:00:00.000Z',
  }

  function received(
    status: HandelseMeddelande['data']['status'] = 'arsred_inkommen',
    kontrollsumma: { digest: string; algoritm: string; upplysning: string | null } | null = { digest: 'ksum', algoritm: 'SHA-256', upplysning: null },
  ): HandelseMeddelande {
    // tid 10:00 +02:00 is 08:00Z, after the upload began.
    return message({ data: { version: '2.0', handlingsinfo: [{ handling: 'arsredovisning', idnummer: '77001', kontrollsumma }], status } })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('takes the idnummer and status of the händelse, dates the upload when it began, and files the version', async () => {
    const changed: Array<{ previousStatus: string; status: string }> = []
    eventBus.on('arsredovisning.status_changed', (payload) => {
      changed.push({ previousStatus: payload.previousStatus, status: payload.status })
    })
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] }) // no row holds the idnummer
    enqueue({ data: [unknownRow] }) // the id-less unknown upload with that kontrollsumma
    enqueue({ data: { status: 'signed' } }) // its version, still the one this upload sent
    enqueue({}) // submission update
    enqueue({ data: [{ id: 'version-1' }] }) // version signed → filed

    await applyHandelse(supabase as never, received(), ['company-1'], makeLog(), ['prod'])

    const lookups = findCalls('arsredovisning_submissions', 'eq')
    expect(lookups).toEqual(expect.arrayContaining([['status', 'unknown'], ['kontrollsumma', 'ksum']]))
    expect(findCall('arsredovisning_submissions', 'is')).toEqual(['idnummer', null])
    expect(findCalls('arsredovisning_submissions', 'in')).toEqual(
      expect.arrayContaining([['environment', ['prod']], ['handling_typ', ['arsredovisning_komplett', 'arsredovisning_kompletteras']]]),
    )
    expect(findCall('arsredovisning_submissions', 'update')).toEqual([
      { status: 'inkommen', idnummer: '77001', uploaded_at: '2026-06-01T07:00:00.000Z' },
    ])
    expect(findCalls('arsredovisning_submissions', 'eq')).toContainEqual(['id', 'sub-u'])
    expect(findCall('annual_report_versions', 'update')).toEqual([{ status: 'filed' }])
    expect(findCalls('annual_report_versions', 'eq')).toEqual([
      ['id', 'version-1'],
      ['company_id', 'company-1'], // the version read
      ['id', 'version-1'],
      ['company_id', 'company-1'],
      ['status', 'signed'],
    ])
    expect(changed).toEqual([{ previousStatus: 'unknown', status: 'inkommen' }])
  })

  it('carries a reconciled upload through to registered: filed first, then registered', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [unknownRow] })
    enqueue({ data: { status: 'signed' } }) // its version
    enqueue({}) // submission update
    enqueue({ data: [{ id: 'version-1' }] }) // version signed → filed
    enqueue({ data: [{ id: 'version-1' }] }) // version filed → registered

    await applyHandelse(supabase as never, received('arsred_registrerad'), ['company-1'], makeLog(), ['prod'])

    expect(findCalls('annual_report_versions', 'update')).toEqual([[{ status: 'filed' }], [{ status: 'registered' }]])
    expect(findCalls('arsredovisning_submissions', 'update')[0][0]).toMatchObject({
      status: 'registrerad',
      idnummer: '77001',
      uploaded_at: '2026-06-01T07:00:00.000Z',
    })
  })

  it.each([
    ['two unknown uploads carry the kontrollsumma', [unknownRow, { ...unknownRow, id: 'sub-v' }]],
    [
      'two carry it, one begun after the händelse',
      [unknownRow, { ...unknownRow, id: 'sub-v', upload_started_at: '2026-06-01T09:00:00.000Z' }],
    ],
    ['the upload began after the händelse', [{ ...unknownRow, upload_started_at: '2026-06-01T09:00:00.000Z' }]],
    ['no unknown upload carries it', []],
  ])('matches nothing when %s', async (_case, candidates) => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: candidates })

    await applyHandelse(supabase as never, received(), ['company-1'], makeLog(), ['prod'])

    expect(findCall('arsredovisning_submissions', 'update')).toBeUndefined()
    expect(findCall('annual_report_versions', 'update')).toBeUndefined()
  })

  it.each([
    ['superseded by a later lock', { data: { status: 'superseded' } }],
    ['gone', { data: null }],
  ])('leaves an unknown upload unknown, and says so at error level, when its version is %s', async (_case, versionRead) => {
    // Taking it would make the row registrerad (no longer blocking) while its
    // version stays superseded: the newer version would be offered for filing
    // as a second årsredovisning for the year.
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [unknownRow] })
    enqueue(versionRead)
    const log = makeLog()

    await applyHandelse(supabase as never, received('arsred_registrerad'), ['company-1'], log, ['prod'])

    expect(findCall('arsredovisning_submissions', 'update')).toBeUndefined()
    expect(findCall('annual_report_versions', 'update')).toBeUndefined()
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/after its version was replaced/),
      expect.objectContaining({ submissionId: 'sub-u', versionId: 'version-1' }),
    )
  })

  it('takes an unknown upload whose version a message about the same document just filed', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [] })
    enqueue({ data: [unknownRow] })
    enqueue({ data: { status: 'filed' } }) // the other message got there first
    enqueue({}) // submission update
    enqueue({ data: [] }) // version signed → filed: moved nothing
    enqueue({ data: { status: 'filed' } }) // already there
    const log = makeLog()

    await applyHandelse(supabase as never, received(), ['company-1'], log, ['prod'])

    expect(findCall('arsredovisning_submissions', 'update')).toEqual([
      { status: 'inkommen', idnummer: '77001', uploaded_at: '2026-06-01T07:00:00.000Z' },
    ])
    expect(log.error).not.toHaveBeenCalled()
  })

  it('says at error level when a registered submission cannot move its version to registered', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ ...unknownRow, id: 'sub-1', status: 'inkommen', idnummer: '77001' }] })
    enqueue({}) // submission update
    enqueue({ data: [] }) // version filed → registered: moved nothing
    enqueue({ data: { status: 'superseded' } })
    const log = makeLog()

    await applyHandelse(supabase as never, received('arsred_registrerad'), ['company-1'], log, ['prod'])

    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/could not move its annual report version forward/),
      expect.objectContaining({ submissionId: 'sub-1', versionId: 'version-1', to: 'registered', versionStatus: 'superseded' }),
    )
  })

  it('does not say that a version was left behind when it could not be read where it is', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ ...unknownRow, id: 'sub-1', status: 'inkommen', idnummer: '77001' }] })
    enqueue({}) // submission update
    enqueue({ data: [] }) // version filed → registered: moved nothing
    enqueue(UNREAD)
    const log = makeLog()

    await applyHandelse(supabase as never, received('arsred_registrerad'), ['company-1'], log, ['prod'])

    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/could not be read/),
      expect.objectContaining({ submissionId: 'sub-1', versionId: 'version-1', to: 'registered', dbError: 'TypeError: fetch failed' }),
    )
  })

  it("never looks when Bolagsverket's checksum differs from the file's, or the message carries none", async () => {
    for (const kontrollsumma of [{ digest: 'ksum', algoritm: 'SHA-256', upplysning: 'Kontrollsumman i filen stämmer inte' }, null]) {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: [] })
      await applyHandelse(supabase as never, received('arsred_inkommen', kontrollsumma), ['company-1'], makeLog(), ['prod'])
      expect(findCalls('arsredovisning_submissions', 'is')).toEqual([])
      expect(findCalls('arsredovisning_submissions', 'update')).toEqual([])
    }
  })

  it('does not look past the row that already holds the idnummer', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ ...unknownRow, id: 'sub-1', status: 'uploaded', idnummer: '77001' }] })
    enqueue({}) // update

    await applyHandelse(supabase as never, received(), ['company-1'], makeLog(), ['prod'])

    expect(findCalls('arsredovisning_submissions', 'is')).toEqual([])
    expect(findCalls('arsredovisning_submissions', 'update')).toEqual([[{ status: 'inkommen' }]])
  })

  it('never ties a message that names no document to an unknown upload without an idnummer', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ ...unknownRow, idnummer: null }] }) // the latest open årsredovisning

    await applyHandelse(supabase as never, message({ data: { version: '2.0', status: 'arsred_inkommen' } }), ['company-1'])

    expect(findCall('arsredovisning_submissions', 'update')).toBeUndefined()
  })

  it('looks in the environment the webhook subscription belongs to', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ company_id: 'company-1', auth_secret: 's3cret', environment: 'prod' }] }) // subscriptions
    enqueue({ data: [] })
    enqueue({ data: [unknownRow] })
    enqueue({ data: { status: 'signed' } }) // its version
    enqueue({})
    enqueue({ data: [{ id: 'version-1' }] })

    const result = await handleWebhook(supabase as never, received(), 's3cret')

    expect(result.status).toBe(200)
    expect(findCalls('arsredovisning_submissions', 'in')).toContainEqual(['environment', ['prod']])
    expect(findCalls('arsredovisning_submissions', 'update')[0][0]).toMatchObject({ idnummer: '77001' })
  })
})
