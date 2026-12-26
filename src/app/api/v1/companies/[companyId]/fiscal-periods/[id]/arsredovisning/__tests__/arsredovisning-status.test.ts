/**
 * GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/status
 * (operation arsredovisning.status, lib/operations/arsredovisning-status.ts):
 * the auth and validation of the v1 door, the period check, and the status
 * assembled from what is stored (lib/bokslut/arsredovisning/status-service.ts).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({ buildCanonicalAnnualReport: vi.fn() }))
vi.mock('@/lib/signing/requests', async () => {
  const actual = await vi.importActual<typeof import('@/lib/signing/requests')>('@/lib/signing/requests')
  return { ...actual, signingAvailability: vi.fn() }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import { signingAvailability } from '@/lib/signing/requests'
import { GET } from '../status/route'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const VERSION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SIGNATURE_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const SIGNATURE_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
const REQUEST_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const PERIOD = {
  data: { period_start: '2026-01-01', period_end: '2026-12-31', is_closed: true, closing_entry_id: 'ce-1' },
  error: null,
}
const URL_BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/fiscal-periods/${PERIOD_ID}/arsredovisning/status`
const periodParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: PERIOD_ID }) }

const MODEL = {
  entity_type: 'aktiebolag',
  report: { accounting_framework: 'k2' },
  profile: { signer_roster_confirmed_at: '2027-03-01T08:00:00Z' },
  eligibility: { digital_filing_eligible: true },
  validation: { stage: 'draft', ok: true, error_count: 0, warning_count: 0, issues: [] },
}

function slot(id: string, name: string, status: 'pending' | 'signed', signing_method: string | null, role = 'Styrelseledamot') {
  return {
    id,
    user_id: 'user-1',
    company_id: COMPANY_ID,
    fiscal_period_id: PERIOD_ID,
    role,
    signer_name: name,
    status,
    signed_at: status === 'signed' ? '2027-03-03T10:12:00Z' : null,
    created_at: '2027-03-01T08:00:00Z',
    updated_at: '2027-03-01T08:00:00Z',
    annual_report_version_id: VERSION_ID,
    signing_method,
    evidence_reference: null,
    evidence_recorded_at: null,
  }
}

const VERSION = {
  id: VERSION_ID,
  version_number: 2,
  status: 'ready_for_signature',
  framework: 'k2',
  content_hash: 'a'.repeat(64),
  taxonomy_version: '2024-09-12',
  entry_point: null,
  finalized_at: '2027-03-02T09:00:00Z',
  created_at: '2027-03-02T09:00:00Z',
  validation_summary: { digital_filing_eligible: true },
}

/** A BankID signing request on the version, as signing_requests stores it. */
function signingRequest(status: 'open' | 'completed' | 'declined' | 'cancelled', expires_at: string) {
  return {
    id: REQUEST_ID,
    company_id: COMPANY_ID,
    created_by: 'user-1',
    created_via: 'app',
    document_id: 'doc-1',
    document_sha256: 'b'.repeat(64),
    title: 'Årsredovisning',
    message: null,
    annual_report_version_id: VERSION_ID,
    status,
    expires_at,
    completed_at: status === 'completed' ? '2027-03-04T10:00:00Z' : null,
    declined_at: status === 'declined' ? '2027-03-04T10:00:00Z' : null,
    cancelled_at: null,
    signed_document_id: null,
    evidence_document_id: null,
    created_at: '2027-03-02T09:05:00Z',
  }
}

function submissionRow(id: string, handling_typ: string, status: string, created_at: string) {
  return {
    id,
    annual_report_version_id: handling_typ === 'revisionsberattelse' ? null : VERSION_ID,
    status,
    environment: 'prod',
    handling_typ,
    uploaded_at: created_at,
    registered_at: status === 'registrerad' ? created_at : null,
    error_message: null,
    bolagsverket_url: null,
    created_at,
  }
}

const AGM_RECORDED = {
  data: { agm_date: '2027-05-20', agm_disposition_outcome: 'proposal_approved', agm_disposition_decision: null },
  error: null,
}

function use(byTable: Record<string, { data?: unknown; error?: unknown }>) {
  const mock = createTableMockSupabase({ company_members: OWNER, ...byTable })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

const get = (url = URL_BASE, params = periodParams) =>
  GET(new Request(url, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } }), params)

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['reports:read'],
    mode: 'live',
  })
  vi.mocked(buildCanonicalAnnualReport).mockResolvedValue(MODEL as never)
  vi.mocked(signingAvailability).mockResolvedValue({ offered: true, available: true, arsredovisning: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET .../arsredovisning/status', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    use({})
    expect((await get()).status).toBe(401)
  })

  it('403 without reports:read', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['bookkeeping:write'], mode: 'live' })
    use({})
    expect((await get()).status).toBe(403)
  })

  it('400 for a malformed period id', async () => {
    use({})
    const res = await get(URL_BASE, { params: Promise.resolve({ companyId: COMPANY_ID, id: 'nope' }) })
    expect(res.status).toBe(400)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('404 PERIOD_NOT_FOUND for a period outside the company, before building the report', async () => {
    use({ fiscal_periods: { data: null, error: null } })
    const res = await get()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PERIOD_NOT_FOUND')
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('answers the steps, the signers and the next step: the board signs through the open BankID request', async () => {
    const client = use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [VERSION], error: null },
      arsredovisning_signature_requests: {
        data: [slot(SIGNATURE_A, 'Anna Andersson', 'signed', 'bankid'), slot(SIGNATURE_B, 'Bo Berg', 'pending', null)],
        error: null,
      },
      arsredovisning_narratives: { data: null, error: null },
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [signingRequest('open', '2099-01-01T00:00:00Z')], error: null },
      signing_request_signers: { data: [], error: null },
    })
    const res = await get()
    expect(res.status).toBe(200)
    const { data } = await res.json()

    expect(data.steps.map((step: { key: string; state: string }) => [step.key, step.state])).toEqual([
      ['bokslut', 'done'],
      ['scope', 'done'],
      ['content', 'done'],
      ['board', 'done'],
      ['lock', 'done'],
      ['signatures', 'current'],
      ['agm', 'upcoming'],
      ['filing', 'upcoming'],
    ])
    expect(data.next).toMatchObject({ step: 'signatures', action: 'register_signatures', by: 'person', tool: 'gnubok_get_signing_request' })
    expect(data.next.instruction).toContain('1 of 2 signed')
    expect(data.version).toEqual({
      annual_report_version_id: VERSION_ID,
      version_number: 2,
      status: 'ready_for_signature',
      finalized_at: '2027-03-02T09:00:00Z',
      certificate_signer: null,
    })
    expect(data.signers.map((s: { signer_name: string; status: string }) => [s.signer_name, s.status])).toEqual([
      ['Anna Andersson', 'signed'],
      ['Bo Berg', 'pending'],
    ])
    // Names and roles only: no user ids leave the door.
    expect(data.signers[0].user_id).toBeUndefined()
    expect(data.signing_request).toEqual({ signing_request_id: REQUEST_ID, status: 'open', expires_at: '2099-01-01T00:00:00Z' })
    expect(data.agm).toEqual({ date: null, disposition_outcome: null, disposition_decision: null, recorded: false, due_by: '2027-06-30' })
    // Connected filing is behind its release gate (NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED), off here.
    expect(data.filing).toEqual({
      due_by: '2027-07-31',
      digital_filing_eligible: true,
      connected_filing: { enabled: false, reason: expect.any(String) },
      submission: null,
      revisionsberattelse: null,
    })
    expect(data.registered).toBe(false)
    expect(data.app_url).toContain(`/bookkeeping/year-end/arsredovisning?period=${PERIOD_ID}`)

    // Read-only, and every read is scoped to the company.
    expect(client.calls.some((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toBe(false)
    for (const table of ['fiscal_periods', 'arsredovisning_submissions', 'signing_requests']) {
      expect(client.calls.some((c) => c.table === table && c.method === 'eq' && c.args[0] === 'company_id' && c.args[1] === COMPANY_ID)).toBe(true)
    }
  })

  it('links the page absolutely where the install knows its origin, else by its path, never localhost', async () => {
    const atTheSignatures = {
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [VERSION], error: null },
      arsredovisning_signature_requests: { data: [slot(SIGNATURE_A, 'Anna Andersson', 'pending', null)], error: null },
      arsredovisning_narratives: { data: null, error: null },
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [signingRequest('open', '2099-01-01T00:00:00Z')], error: null },
      signing_request_signers: { data: [], error: null },
    }
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    use(atTheSignatures)
    expect((await (await get()).json()).data.app_url).toBe(`/bookkeeping/year-end/arsredovisning?period=${PERIOD_ID}`)

    vi.stubEnv('NEXT_PUBLIC_APP_URL', '   ')
    use(atTheSignatures)
    expect((await (await get()).json()).data.app_url).toBe(`/bookkeeping/year-end/arsredovisning?period=${PERIOD_ID}`)

    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.se')
    use(atTheSignatures)
    expect((await (await get()).json()).data.app_url).toBe(`https://app.example.se/bookkeeping/year-end/arsredovisning?period=${PERIOD_ID}`)
  })

  it('follows the submission after the upload: the fastställelseintyg is signed at Bolagsverket by a person', async () => {
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [{ ...VERSION, status: 'filed' }], error: null },
      arsredovisning_signature_requests: {
        data: [slot(SIGNATURE_A, 'Anna Andersson', 'signed', 'bankid'), slot(SIGNATURE_B, 'Bo Berg', 'signed', 'bankid')],
        error: null,
      },
      arsredovisning_narratives: {
        data: { agm_date: '2027-05-20', agm_disposition_outcome: 'proposal_approved', agm_disposition_decision: null },
        error: null,
      },
      arsredovisning_submissions: {
        data: [
          {
            id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
            annual_report_version_id: VERSION_ID,
            status: 'uploaded',
            environment: 'prod',
            handling_typ: 'arsredovisning_komplett',
            uploaded_at: '2027-05-21T09:00:00Z',
            registered_at: null,
            error_message: null,
            bolagsverket_url: null,
            created_at: '2027-05-21T08:59:00Z',
          },
        ],
        error: null,
      },
      signing_requests: { data: [signingRequest('completed', '2027-03-16T09:00:00Z')], error: null },
      signing_request_signers: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(data.steps.every((step: { state: string }) => step.state === 'done')).toBe(true)
    expect(data.agm).toMatchObject({ date: '2027-05-20', disposition_outcome: 'proposal_approved', recorded: true })
    expect(data.next).toMatchObject({ step: 'registration', action: 'sign_certificate', by: 'person', tool: null })
    expect(data.filing.submission).toMatchObject({ status: 'uploaded', environment: 'prod' })
    expect(data.registered).toBe(false)
  })

  it('reads an open request past its expiry as expired, and stages a new one', async () => {
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [VERSION], error: null },
      arsredovisning_signature_requests: {
        data: [slot(SIGNATURE_A, 'Anna Andersson', 'pending', null), slot(SIGNATURE_B, 'Bo Berg', 'pending', null)],
        error: null,
      },
      arsredovisning_narratives: { data: null, error: null },
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [signingRequest('open', '2020-01-01T00:00:00Z')], error: null },
      signing_request_signers: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(data.signing_request).toEqual({ signing_request_id: REQUEST_ID, status: 'expired', expires_at: '2020-01-01T00:00:00Z' })
    expect(data.next).toMatchObject({ step: 'signatures', by: 'agent', tool: 'gnubok_request_arsredovisning_signatures' })
  })

  it('hands the signing to a person when BankID signing is not open to the company, as the page does', async () => {
    vi.mocked(signingAvailability).mockResolvedValue({ offered: true, available: false, arsredovisning: false })
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [VERSION], error: null },
      arsredovisning_signature_requests: {
        data: [slot(SIGNATURE_A, 'Anna Andersson', 'pending', null), slot(SIGNATURE_B, 'Bo Berg', 'pending', null)],
        error: null,
      },
      arsredovisning_narratives: { data: null, error: null },
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(signingAvailability).toHaveBeenCalledWith(expect.anything(), COMPANY_ID)
    expect(data.next).toMatchObject({ step: 'signatures', action: 'register_signatures', by: 'person', tool: null })
    expect(data.next.instruction).toContain('not open to this company')
  })

  it("turns to the revisor's påteckning once the board has signed", async () => {
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
      ...MODEL,
      profile: { ...MODEL.profile, auditor_opinion: 'unmodified' },
    } as never)
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [VERSION], error: null },
      arsredovisning_signature_requests: {
        data: [
          slot(SIGNATURE_A, 'Anna Andersson', 'signed', 'bankid'),
          slot(SIGNATURE_B, 'Bo Berg', 'signed', 'bankid'),
          slot('cccccccc-cccc-4ccc-8ccc-ccccccccccc3', 'Cecilia Carlsson', 'pending', null, 'Auktoriserad revisor'),
        ],
        error: null,
      },
      arsredovisning_narratives: { data: null, error: null },
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [signingRequest('completed', '2027-03-16T09:00:00Z')], error: null },
      signing_request_signers: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(data.next).toMatchObject({ step: 'signatures', action: 'record_pateckning', by: 'person', tool: null })
    expect(data.signers.map((s: { role: string }) => s.role)).toContain('Auktoriserad revisor')
  })

  it('stages the filing for the certificate signer to approve once Accounted files and the board signed with BankID', async () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: {
        data: [
          {
            ...VERSION,
            status: 'signed',
            ixbrl_data: { faststallelseintyg: { signerFirstName: 'Anna', signerLastName: 'Andersson', signerRole: 'Styrelseledamot' } },
          },
        ],
        error: null,
      },
      arsredovisning_signature_requests: {
        data: [slot(SIGNATURE_A, 'Anna Andersson', 'signed', 'bankid'), slot(SIGNATURE_B, 'Bo Berg', 'signed', 'bankid')],
        error: null,
      },
      arsredovisning_narratives: AGM_RECORDED,
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [signingRequest('completed', '2027-03-16T09:00:00Z')], error: null },
      signing_request_signers: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(data.filing.connected_filing).toEqual({ enabled: true, reason: null })
    expect(data.version.certificate_signer).toEqual({ first_name: 'Anna', last_name: 'Andersson', role: 'Styrelseledamot' })
    expect(data.next).toMatchObject({ step: 'filing', action: 'file', by: 'agent', tool: 'gnubok_file_arsredovisning' })
  })

  it.each([
    ['the locked version may be filed, whatever the books say since', true, false],
    ['the locked version may not, though the report as it stands now may', false, true],
    ['no version is locked, and the report as it stands now may', null, true],
    ['no version is locked, and the report as it stands now may not', null, false],
  ])('answers the verdict the version is filed on: %s', async (_what, locked, now) => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ...MODEL, eligibility: { digital_filing_eligible: now } } as never)
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: locked === null ? [] : [{ ...VERSION, status: 'signed', validation_summary: { digital_filing_eligible: locked } }], error: null },
      arsredovisning_signature_requests: { data: [slot(SIGNATURE_A, 'Anna Andersson', 'signed', 'bankid')], error: null },
      arsredovisning_narratives: AGM_RECORDED,
      arsredovisning_submissions: { data: [], error: null },
      signing_requests: { data: [], error: null },
      signing_request_signers: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(data.filing).toMatchObject({ digital_filing_eligible: locked ?? now, connected_filing: { enabled: locked ?? now } })
  })

  it('tells the årsredovisning from the revisionsberättelse filed after it', async () => {
    const filedVersion = { ...VERSION, status: 'filed' }
    const slots = [slot(SIGNATURE_A, 'Anna Andersson', 'signed', 'bankid'), slot(SIGNATURE_B, 'Bo Berg', 'signed', 'bankid')]
    const arsredovisning = submissionRow('f0000000-0000-4000-8000-000000000001', 'arsredovisning_kompletteras', 'inkommen', '2027-05-21T09:00:00Z')
    const tables = (revisionsberattelse: ReturnType<typeof submissionRow>) => ({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [filedVersion], error: null },
      arsredovisning_signature_requests: { data: slots, error: null },
      arsredovisning_narratives: AGM_RECORDED,
      // Newest first, as the read orders them: the revisionsberättelse came after.
      arsredovisning_submissions: { data: [revisionsberattelse, arsredovisning], error: null },
      signing_requests: { data: [], error: null },
    })

    // A registered revisionsberättelse does not register the årsredovisning.
    use(tables(submissionRow('f0000000-0000-4000-8000-000000000002', 'revisionsberattelse', 'registrerad', '2027-06-01T09:00:00Z')))
    let data = (await (await get()).json()).data
    expect(data.registered).toBe(false)
    expect(data.filing.submission).toMatchObject({ handling_typ: 'arsredovisning_kompletteras', status: 'inkommen' })
    expect(data.filing.revisionsberattelse).toMatchObject({ handling_typ: 'revisionsberattelse', status: 'registrerad' })
    expect(data.next).toMatchObject({ action: 'await_registration', by: 'bolagsverket' })

    // One uploaded waits for the revisor's signature at Bolagsverket.
    use(tables(submissionRow('f0000000-0000-4000-8000-000000000003', 'revisionsberattelse', 'uploaded', '2027-06-01T09:00:00Z')))
    data = (await (await get()).json()).data
    expect(data.next).toMatchObject({ step: 'registration', action: 'sign_revisionsberattelse', by: 'person' })
  })

  it('lists the errors that block a step with their remediation', async () => {
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
      ...MODEL,
      validation: {
        ...MODEL.validation,
        ok: false,
        issues: [
          {
            code: 'AR-COMPANY-REGISTERED-OFFICE',
            severity: 'error',
            section: 'company',
            message: 'Företagets registrerade säte saknas.',
            remediation: 'Ange säte under Inställningar.',
          },
          { code: 'AR-SOME-WARNING', severity: 'warning', section: 'notes', message: 'Bara en varning.' },
        ],
      },
    } as never)
    use({
      fiscal_periods: PERIOD,
      annual_report_versions: { data: [], error: null },
      arsredovisning_signature_requests: { data: [], error: null },
      arsredovisning_submissions: { data: [], error: null },
    })
    const { data } = await (await get()).json()
    expect(data.blockers).toEqual([
      {
        code: 'AR-COMPANY-REGISTERED-OFFICE',
        step: 'scope',
        message: 'Företagets registrerade säte saknas.',
        remediation: 'Ange säte under Inställningar.',
      },
    ])
    expect(data.next).toMatchObject({ step: 'scope', action: 'fix_company', tool: 'gnubok_update_company_settings' })
    expect(data.version).toBeNull()
    expect(data.signing_request).toBeNull()
  })
})
