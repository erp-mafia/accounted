import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const sendEmail = vi.fn()
const isConfigured = vi.fn(() => true)
vi.mock('@/lib/email/service', () => ({
  getEmailService: vi.fn(async () => ({ sendEmail, isConfigured })),
}))
vi.mock('@/lib/env/public-flags', () => ({
  isSelfHosted: vi.fn(() => false),
}))
vi.mock('@/lib/branding/service', () => ({
  getBranding: vi.fn(() => ({ appName: 'Accounted' })),
}))
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => {
    throw new Error('the notice must use the client it was given')
  }),
}))

import { isSelfHosted } from '@/lib/env/public-flags'
import {
  FIRST_FILING_MAIL_WAIT_MS,
  firstFilingNotice,
  noticeFirstProdFiling,
  type FirstFilingUpload,
} from '../lib/first-filing-notice'
import { K2_AB_RISBS_2024_09_12, K3_AB_RISBS_2021_10_31 } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'

interface Answers {
  claim?: { error: { code?: string; message: string } | null }
  company?: { data?: unknown; error?: unknown }
  /** The annual_report_versions row the upload names. */
  version?: { data?: unknown; error?: unknown }
}

/**
 * A service client: the claim insert, the version read and the company read
 * answer as given, every call and filter recorded.
 */
function makeClient(answers: Answers = {}) {
  const inserts: Array<{ table: string; row: unknown }> = []
  const reads: string[] = []
  const filters: Array<{ table: string; column: string; value: unknown }> = []
  const client = {
    from(table: string) {
      return {
        insert: async (row: unknown) => {
          inserts.push({ table, row })
          return answers.claim ?? { error: null }
        },
        select() {
          reads.push(table)
          const answer = table === 'annual_report_versions' ? answers.version : answers.company
          const chain = {
            eq: (column: string, value: unknown) => {
              filters.push({ table, column, value })
              return chain
            },
            maybeSingle: async () => ({ data: null, error: null, ...answer }),
          }
          return chain
        },
      }
    },
  }
  return { client: client as never, inserts, reads, filters }
}

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

const upload: FirstFilingUpload = {
  environment: 'prod',
  submissionId: 'sub-1',
  companyId: 'company-1',
  handlingTyp: 'arsredovisning_komplett',
  idnummer: 'BV-123',
  fiscalPeriodId: 'period-1',
  annualReportVersionId: 'version-1',
}

const company = { data: { name: 'Exempel AB', org_number: '5566778899' } }

/** A version the server locked (finalized_at is set by the lock alone). */
const locked = (entryPoint: string) => ({
  data: { entry_point: entryPoint, finalized_at: '2026-03-02T09:00:00Z' },
})
const lockedK2 = locked(K2_AB_RISBS_2024_09_12.id)
const lockedK3 = locked(K3_AB_RISBS_2021_10_31.id)

describe('firstFilingNotice', () => {
  it('keeps the notice K2 always had, and gives K3 its own, read from the entry point', () => {
    expect(firstFilingNotice(K2_AB_RISBS_2024_09_12.id)).toBe('first_prod_filing')
    expect(firstFilingNotice(K3_AB_RISBS_2021_10_31.id)).toBe('first_prod_filing_k3')
  })

  it('falls back to K2\'s notice for an entry point it does not know, or none', () => {
    expect(firstFilingNotice(null)).toBe('first_prod_filing')
    expect(firstFilingNotice('')).toBe('first_prod_filing')
    expect(firstFilingNotice('se-ar-rar-2020-12-01')).toBe('first_prod_filing')
  })
})

describe('noticeFirstProdFiling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isConfigured.mockReturnValue(true)
    sendEmail.mockResolvedValue({ success: true })
    vi.mocked(isSelfHosted).mockReturnValue(false)
    vi.stubEnv('OPS_ALERT_RECIPIENTS', 'team@example.test')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('claims the notice and tells the team about the first production upload', async () => {
    const { client, inserts } = makeClient({ company, version: lockedK2 })

    const result = await noticeFirstProdFiling(upload, makeLog(), client)

    expect(result).toBe('sent')
    expect(inserts).toEqual([
      { table: 'bolagsverket_team_notices', row: { notice: 'first_prod_filing', submission_id: 'sub-1' } },
    ])
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const mail = sendEmail.mock.calls[0][0]
    expect(mail.to).toEqual(['team@example.test'])
    expect(mail.subject).toBe('[accounted] Första skarpa inlämningen till Bolagsverket')
    expect(mail.text).toContain('Bolag: Exempel AB (556677-8899)')
    expect(mail.text).toContain('Handling: arsredovisning_komplett')
    expect(mail.text).toContain('Idnummer hos Bolagsverket: BV-123')
  })

  it('claims the K3 notice for the first upload of a locked K3 version and says so in the mail', async () => {
    const { client, inserts, filters } = makeClient({ company, version: lockedK3 })

    const result = await noticeFirstProdFiling(upload, makeLog(), client)

    expect(result).toBe('sent')
    expect(inserts).toEqual([
      { table: 'bolagsverket_team_notices', row: { notice: 'first_prod_filing_k3', submission_id: 'sub-1' } },
    ])
    // Read across companies by the service client: the company and the year are matched.
    expect(filters.filter((filter) => filter.table === 'annual_report_versions')).toEqual([
      { table: 'annual_report_versions', column: 'id', value: 'version-1' },
      { table: 'annual_report_versions', column: 'company_id', value: 'company-1' },
      { table: 'annual_report_versions', column: 'fiscal_period_id', value: 'period-1' },
    ])
    const mail = sendEmail.mock.calls[0][0]
    expect(mail.subject).toBe('[accounted] Första skarpa K3-inlämningen till Bolagsverket')
    expect(mail.text).toContain('Den första skarpa inlämningen av en K3-årsredovisning till Bolagsverket har gått iväg.')
    expect(mail.text).toContain('Idnummer hos Bolagsverket: BV-123')
  })

  it('sends nothing for a K3 upload once the K3 notice is claimed', async () => {
    const { client, inserts } = makeClient({
      claim: { error: { code: '23505', message: 'duplicate key value violates unique constraint' } },
      company,
      version: lockedK3,
    })

    const result = await noticeFirstProdFiling(upload, makeLog(), client)

    expect(result).toBe('not_first')
    expect(inserts).toEqual([
      { table: 'bolagsverket_team_notices', row: { notice: 'first_prod_filing_k3', submission_id: 'sub-1' } },
    ])
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('sends nothing when the notice was already claimed, and reads no company', async () => {
    const { client, reads } = makeClient({
      claim: { error: { code: '23505', message: 'duplicate key value violates unique constraint' } },
      company,
      version: lockedK2,
    })

    const result = await noticeFirstProdFiling(upload, makeLog(), client)

    expect(result).toBe('not_first')
    expect(reads).toEqual(['annual_report_versions'])
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // A company member may write a submission row naming any version of their
  // year, and may insert a draft version, but only the server lock sets
  // finalized_at: an unlocked K3 version picks K2's notice, as before.
  it.each([
    ['a K3 draft nobody locked', { version: { data: { entry_point: K3_AB_RISBS_2021_10_31.id, finalized_at: null } } }, upload],
    ['a version not found for the company and year', { version: { data: null } }, upload],
    ['no version named', {}, { ...upload, annualReportVersionId: null }],
  ] as const)('claims K2\'s notice for %s', async (_case, answers, named) => {
    const { client, inserts, reads } = makeClient({ company, ...answers })

    expect(await noticeFirstProdFiling(named, makeLog(), client)).toBe('sent')
    expect(inserts).toEqual([
      { table: 'bolagsverket_team_notices', row: { notice: 'first_prod_filing', submission_id: 'sub-1' } },
    ])
    expect(reads).toEqual(named.annualReportVersionId ? ['annual_report_versions', 'companies'] : ['companies'])
    expect(sendEmail.mock.calls[0][0].subject).toBe('[accounted] Första skarpa inlämningen till Bolagsverket')
  })

  it('claims nothing and sends nothing when the version cannot be read, and logs the submission', async () => {
    const log = makeLog()
    const { client, inserts } = makeClient({ company, version: { data: null, error: { message: 'statement timeout' } } })

    expect(await noticeFirstProdFiling(upload, log, client)).toBe('failed')
    expect(inserts).toEqual([])
    expect(sendEmail).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('could not claim or send'),
      expect.objectContaining({ alert: true, submissionId: 'sub-1', error: 'statement timeout' }),
    )
  })

  it('sends without a claim while the claim table is not there yet', async () => {
    for (const code of ['42P01', 'PGRST205']) {
      const log = makeLog()
      const { client } = makeClient({ claim: { error: { code, message: 'missing table' } }, company })

      expect(await noticeFirstProdFiling(upload, log, client)).toBe('sent')
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('claim table missing'), expect.anything())
    }
    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  it('claims nothing and sends nothing for a test or accept upload', async () => {
    for (const environment of ['test', 'accept'] as const) {
      const { client, inserts } = makeClient({ company })

      expect(await noticeFirstProdFiling({ ...upload, environment }, makeLog(), client)).toBe('not_prod')
      expect(inserts).toEqual([])
    }
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('claims nothing and sends nothing on a self-hosted installation', async () => {
    vi.mocked(isSelfHosted).mockReturnValue(true)
    const { client, inserts } = makeClient({ company })

    expect(await noticeFirstProdFiling(upload, makeLog(), client)).toBe('self_hosted')
    expect(inserts).toEqual([])
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('leaves the claim for a later upload when nobody could be told', async () => {
    vi.stubEnv('OPS_ALERT_RECIPIENTS', '')
    vi.stubEnv('PEPPOL_ALERT_RECIPIENTS', '')
    vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', '')
    const noRecipients = makeClient({ company })
    const log = makeLog()
    expect(await noticeFirstProdFiling(upload, log, noRecipients.client)).toBe('no_recipients')
    expect(log.warn).toHaveBeenCalled()
    expect(noRecipients.inserts).toEqual([])

    vi.stubEnv('OPS_ALERT_RECIPIENTS', 'team@example.test')
    isConfigured.mockReturnValue(false)
    const noService = makeClient({ company })
    expect(await noticeFirstProdFiling(upload, makeLog(), noService.client)).toBe('no_email_service')
    expect(noService.inserts).toEqual([])
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('never throws: a failed claim is logged and nothing is sent', async () => {
    const log = makeLog()
    const { client } = makeClient({ claim: { error: { code: '08006', message: 'connection reset' } } })

    expect(await noticeFirstProdFiling(upload, log, client)).toBe('failed')
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('could not claim or send'),
      expect.objectContaining({ submissionId: 'sub-1', error: 'connection reset' }),
    )
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('never throws: a refused or failing mail is logged', async () => {
    sendEmail.mockResolvedValueOnce({ success: false, error: 'rate limited' })
    const refused = makeLog()
    expect(await noticeFirstProdFiling(upload, refused, makeClient({ company }).client)).toBe('failed')
    expect(refused.error).toHaveBeenCalledWith(
      expect.stringContaining('could not be sent'),
      expect.objectContaining({ reason: 'rate limited' }),
    )

    sendEmail.mockRejectedValueOnce(new Error('network down'))
    const thrown = makeLog()
    expect(await noticeFirstProdFiling(upload, thrown, makeClient({ company }).client)).toBe('failed')
    expect(thrown.error).toHaveBeenCalledWith(
      expect.stringContaining('could not claim or send'),
      expect.objectContaining({ error: 'network down' }),
    )
    // Failed within the wait: logged once, by the catch at the end.
    expect(thrown.error).toHaveBeenCalledTimes(1)
  })

  it('waits for a hanging mail at most FIRST_FILING_MAIL_WAIT_MS, then answers and logs an alert', async () => {
    vi.useFakeTimers()
    try {
      let failLate: (err: Error) => void = () => undefined
      sendEmail.mockReturnValueOnce(new Promise((_resolve, reject) => { failLate = reject }))
      const log = makeLog()

      const pending = noticeFirstProdFiling(upload, log, makeClient({ company }).client)
      await vi.advanceTimersByTimeAsync(FIRST_FILING_MAIL_WAIT_MS - 1)
      expect(log.error).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expect(await pending).toBe('failed')
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('did not answer in time'),
        expect.objectContaining({ alert: true, submissionId: 'sub-1', waitedMs: FIRST_FILING_MAIL_WAIT_MS }),
      )

      // The send fails after the filing was answered: it still leaves a line.
      failLate(new Error('provider gave up'))
      await vi.advanceTimersByTimeAsync(0)
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('failed after the wait'),
        expect.objectContaining({ alert: true, submissionId: 'sub-1', error: 'provider gave up' }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('logs a mail the provider answers as failed after the wait, and not one it answers as sent', async () => {
    vi.useFakeTimers()
    try {
      for (const [late, logged] of [
        [{ success: false, error: 'provider said no' }, true],
        [{ success: true }, false],
      ] as const) {
        let answerLate: (answer: { success: boolean; error?: string }) => void = () => undefined
        sendEmail.mockReturnValueOnce(new Promise((resolve) => { answerLate = resolve }))
        const log = makeLog()

        const pending = noticeFirstProdFiling(upload, log, makeClient({ company }).client)
        await vi.advanceTimersByTimeAsync(FIRST_FILING_MAIL_WAIT_MS)
        expect(await pending).toBe('failed')

        answerLate(late)
        await vi.advanceTimersByTimeAsync(0)
        const lateLines = log.error.mock.calls.filter(([message]) => String(message).includes('failed after the wait'))
        expect(lateLines).toEqual(
          logged ? [[expect.any(String), expect.objectContaining({ submissionId: 'sub-1', error: 'provider said no' })]] : [],
        )
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('logs a failed company lookup and still tells the team, with the company id', async () => {
    const log = makeLog()
    const { client } = makeClient({ company: { data: null, error: { message: 'statement timeout' } } })

    expect(await noticeFirstProdFiling(upload, log, client)).toBe('sent')
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('company lookup failed'),
      expect.objectContaining({ error: 'statement timeout' }),
    )
    expect(sendEmail.mock.calls[0][0].text).toContain('Bolag: company-1\n')
  })

  it('escapes the company name in the HTML part', async () => {
    const { client } = makeClient({ company: { data: { name: '<b>Bygg & Co</b> AB', org_number: '5566778899' } } })

    await noticeFirstProdFiling(upload, makeLog(), client)

    expect(sendEmail.mock.calls[0][0].html).toContain('&lt;b&gt;Bygg &amp; Co&lt;/b&gt; AB')
    expect(sendEmail.mock.calls[0][0].html).not.toContain('<b>Bygg')
  })
})
