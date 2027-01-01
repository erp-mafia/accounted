import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createTableMockSupabase } from '@/tests/helpers'
import type { BolagsverketFilingServices } from '../bolagsverket-filing-types'

const registryGet = vi.fn()
vi.mock('@/lib/extensions/registry', () => ({ extensionRegistry: { get: (id: string) => registryGet(id) } }))

const bankIdLoginPnr = vi.fn()
const rememberedPnr = vi.fn()
vi.mock('@/lib/auth/bankid-signer', () => ({
  signerPersonalNumberFromBankIdLogin: (userId: string) => bankIdLoginPnr(userId),
  // A number a bank accepted at a payment signing: typed, never proven. The
  // filing must not reach it, directly or through the on-file fallback.
  rememberedSignerPersonalNumber: (userId: string) => rememberedPnr(userId),
  signerPersonalNumberOnFile: async (userId: string) => (await bankIdLoginPnr(userId)) ?? (await rememberedPnr(userId)),
}))

const service = { current: createTableMockSupabase() }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: () => service.current.supabase,
}))

const listVersions = vi.fn()
vi.mock('../version-service', () => ({ listAnnualReportVersions: (...args: unknown[]) => listVersions(...args) }))

import { fileArsredovisningWithBolagsverket } from '../bolagsverket-filing'
import type { OperationContext } from '@/lib/operations/types'

const PERIOD = '7c2b0d6e-1111-4c1a-9f00-000000000001'
const VERSION = '4e7d0d6e-2222-4c1a-9f00-000000000002'
const SLOT = '5b1c0d6e-3333-4c1a-9f00-000000000003'
const SIGNER = '6c2d0d6e-4444-4c1a-9f00-000000000004'
const SLOT_VD = '5b1c0d6e-5555-4c1a-9f00-000000000005'
const SIGNER_VD = '6c2d0d6e-6666-4c1a-9f00-000000000006'
const PNR = '199001012385'
const OTHER_PNR = '198406012388'
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

const preview = vi.fn<BolagsverketFilingServices['previewArsredovisningFiling']>()
const file = vi.fn<BolagsverketFilingServices['fileArsredovisning']>()

const input = { fiscal_period_id: PERIOD, annual_report_version_id: VERSION }

function context(overrides: Partial<OperationContext> = {}) {
  const mock = createTableMockSupabase({
    arsredovisning_signature_requests: {
      data: [
        { id: SLOT, role: 'Styrelseledamot', signer_name: 'Anna  Andersson', status: 'signed', signing_method: 'bankid' },
        { id: 'auditor', role: 'Revisor', signer_name: 'Rut Revisor', status: 'signed', signing_method: 'paper_original' },
      ],
      error: null,
    },
    arsredovisning_submissions: { data: { environment: 'prod' }, error: null },
  })
  const ctx = {
    supabase: mock.supabase,
    companyId: 'company-1',
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...overrides,
  } as unknown as OperationContext
  return { ctx, mock }
}

function signedWithBankId(hash: string | null = sha256(PNR)) {
  service.current = createTableMockSupabase({
    signing_request_signers: { data: [{ id: SIGNER, email: 'anna@example.se', signed_at: '2027-03-03T10:12:00Z' }], error: null },
    signing_signer_private: { data: hash ? [{ signer_id: SIGNER, bankid_personnummer_hash: hash }] : [], error: null },
  })
}

/** Anna holds two slots, each signed with BankID: as styrelseledamot and as VD. */
function twoSlots(vdHash: string) {
  const slots = createTableMockSupabase({
    arsredovisning_signature_requests: {
      data: [
        { id: SLOT, role: 'Styrelseledamot', signer_name: 'Anna Andersson', status: 'signed', signing_method: 'bankid' },
        { id: SLOT_VD, role: 'VD', signer_name: 'Anna Andersson', status: 'signed', signing_method: 'bankid' },
      ],
      error: null,
    },
    arsredovisning_submissions: { data: { environment: 'prod' }, error: null },
  })
  service.current = createTableMockSupabase({
    signing_request_signers: {
      data: [
        { id: SIGNER_VD, email: 'anna@example.se', signed_at: '2027-03-03T10:14:00Z' },
        { id: SIGNER, email: 'anna@example.se', signed_at: '2027-03-03T10:12:00Z' },
      ],
      error: null,
    },
    signing_signer_private: {
      data: [
        { signer_id: SIGNER, bankid_personnummer_hash: sha256(PNR) },
        { signer_id: SIGNER_VD, bankid_personnummer_hash: vdHash },
      ],
      error: null,
    },
  })
  return slots
}

const uploaded = {
  ok: true as const,
  data: { outcome: 'uploaded' as const, submissionId: 'sub-1', handlingTyp: 'arsredovisning_komplett', sha256: 'abc', url: 'https://bv', utfall: [] },
}

const approval = (acknowledgedWarnings: string[] = []) => ({ pendingOperationId: 'op-1', acknowledgedWarnings })

beforeEach(() => {
  vi.clearAllMocks()
  registryGet.mockResolvedValue({ services: { previewArsredovisningFiling: preview, fileArsredovisning: file } })
  preview.mockResolvedValue({ ok: true, data: { environment: 'prod' } })
  listVersions.mockResolvedValue([
    {
      id: VERSION,
      version_number: 2,
      status: 'signed',
      certificate_signer: { first_name: 'Anna', last_name: 'Andersson', role: 'Styrelseledamot' },
    },
  ])
  bankIdLoginPnr.mockResolvedValue(PNR)
  rememberedPnr.mockResolvedValue(null)
  signedWithBankId()
})

describe('fileArsredovisningWithBolagsverket: staging', () => {
  it('answers EXTENSION_DISABLED when the bolagsverket extension is not loaded, reading nothing', async () => {
    registryGet.mockResolvedValue(undefined)
    const { ctx, mock } = context()
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'EXTENSION_DISABLED' })
    expect(mock.calls).toEqual([])
  })

  it('previews the filing: the environment, the signer of the fastställelseintyg and where Bolagsverket mails them', async () => {
    const { ctx } = context()
    const outcome = await fileArsredovisningWithBolagsverket(ctx, { ...input, receipt_emails: ['kvitto@example.se'] }, { dryRun: true })
    expect(outcome).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        fiscal_period_id: PERIOD,
        annual_report_version_id: VERSION,
        version_number: 2,
        environment: 'prod',
        certificate_signer: { name: 'Anna Andersson', role: 'Styrelseledamot' },
        signer_email: 'anna@example.se',
        receipt_emails: ['kvitto@example.se'],
        approver: 'Anna Andersson godkänner själv, inloggad i Accounted.',
      },
    })
    // The staging never resolves a personnummer and never files.
    expect(bankIdLoginPnr).not.toHaveBeenCalled()
    expect(file).not.toHaveBeenCalled()
  })

  it('finds the BankID signature of a slot named in the company register order', async () => {
    const { supabase } = createTableMockSupabase({
      arsredovisning_signature_requests: {
        data: [{ id: SLOT, role: 'Styrelseledamot', signer_name: 'Andersson, Anna', status: 'signed', signing_method: 'bankid' }],
        error: null,
      },
      arsredovisning_submissions: { data: { environment: 'prod' }, error: null },
    })
    const { ctx } = context({ supabase: supabase as never })
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, preview: { certificate_signer: { name: 'Anna Andersson' } } })
  })

  it('passes the filing\'s own refusal through, with any personnummer in Bolagsverket\'s text masked', async () => {
    preview.mockResolvedValue({
      ok: false,
      code: 'BOLAGSVERKET_API_ERROR',
      http_status: 502,
      error: 'Bolagsverkets tjänst svarade med ett fel.',
      details: { upstream_message: `Ingen behörighet för ${PNR}` },
    })
    const { ctx } = context()
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'BOLAGSVERKET_API_ERROR' })
    expect(JSON.stringify(outcome)).not.toContain(PNR)
  })

  it("refuses at staging what the filing's checks refuse, a stämma recorded wrong included, without filing", async () => {
    preview.mockResolvedValue({
      ok: false,
      code: 'BOLAGSVERKET_AGM_NOT_RECORDED',
      http_status: 409,
      error: 'Årsstämman är inte rätt registrerad.',
      details: { issues: [{ code: '1183', severity: 'error', message: 'Datum för årsstämman är tidigare än styrelsens underskrift.' }] },
    })
    const { ctx } = context()
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'BOLAGSVERKET_AGM_NOT_RECORDED', details: { issues: [{ code: '1183' }] } })
    expect(file).not.toHaveBeenCalled()
  })

  it('refuses a version whose certificate signer did not sign it with BankID in Accounted, pointing at the page', async () => {
    const { ctx } = context()
    const paper = createTableMockSupabase({
      arsredovisning_signature_requests: {
        data: [{ id: SLOT, role: 'Styrelseledamot', signer_name: 'Anna Andersson', status: 'signed', signing_method: 'paper_original' }],
        error: null,
      },
    })
    const outcome = await fileArsredovisningWithBolagsverket({ ...ctx, supabase: paper.supabase } as unknown as OperationContext, input, {
      dryRun: true,
    })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'ARSREDOVISNING_FILING_SIGNER_UNVERIFIED',
      details: { certificate_signer: 'Anna Andersson' },
    })
    expect(String((outcome as { details?: { app_url?: string } }).details?.app_url)).toContain(`period=${PERIOD}`)
  })

  it('refuses staging for another Bolagsverket environment than the installation files to', async () => {
    const { ctx } = context()
    const outcome = await fileArsredovisningWithBolagsverket(ctx, { ...input, environment: 'accept' }, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'ARSREDOVISNING_FILING_ENVIRONMENT_CHANGED',
      details: { staged_for: 'accept', files_to: 'prod' },
    })
  })

  it('refuses a version that names nobody to sign the fastställelseintyg', async () => {
    listVersions.mockResolvedValue([{ id: VERSION, version_number: 2, status: 'signed', certificate_signer: null }])
    const { ctx } = context()
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'ARSREDOVISNING_FILING_NO_CERTIFICATE_SIGNER' })
  })
})

describe('fileArsredovisningWithBolagsverket: the approval', () => {
  it('keeps the proposal pending when the approver has no BankID login in Accounted', async () => {
    bankIdLoginPnr.mockResolvedValue(null)
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'ARSREDOVISNING_FILING_PERSONNUMMER_MISSING', returnToPending: true })
    expect(file).not.toHaveBeenCalled()
  })

  it('never files with a personnummer a bank accepted at a payment signing: only the BankID login proves who approves', async () => {
    // A member without a BankID login once typed the signer's number at a
    // bank payment: Accounted remembers it for payments, and it proves nothing.
    bankIdLoginPnr.mockResolvedValue(null)
    rememberedPnr.mockResolvedValue(PNR)
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'ARSREDOVISNING_FILING_PERSONNUMMER_MISSING', returnToPending: true })
    expect(file).not.toHaveBeenCalled()
  })

  it('keeps it pending for the certificate signer when someone else approves', async () => {
    bankIdLoginPnr.mockResolvedValue(OTHER_PNR)
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'ARSREDOVISNING_FILING_NOT_CERTIFICATE_SIGNER',
      returnToPending: true,
      details: { certificate_signer: 'Anna Andersson' },
    })
    expect(file).not.toHaveBeenCalled()
  })

  it('refuses, and ends the proposal, when the installation now files to another environment than the one staged', async () => {
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket(ctx, { ...input, environment: 'accept' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'ARSREDOVISNING_FILING_ENVIRONMENT_CHANGED' })
    expect(outcome).not.toHaveProperty('returnToPending')
    expect(bankIdLoginPnr).not.toHaveBeenCalled()
    expect(file).not.toHaveBeenCalled()
  })

  it('files for a person who holds two slots, styrelseledamot and VD, reading the slot in the role the version names', async () => {
    file.mockResolvedValue(uploaded)
    const slots = twoSlots(sha256(PNR))
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket({ ...ctx, supabase: slots.supabase } as unknown as OperationContext, input, {
      dryRun: false,
    })
    expect(outcome).toMatchObject({ ok: true, data: { certificate_signer: { name: 'Anna Andersson', role: 'Styrelseledamot' } } })
    expect(file.mock.calls[0][3]).toMatchObject({ undertecknare: { pnr: PNR, roll: 'Styrelseledamot' } })
    expect(service.current.findCall('signing_request_signers', 'in')).toEqual(['annual_report_signature_id', [SLOT]])

    listVersions.mockResolvedValue([
      { id: VERSION, version_number: 2, status: 'signed', certificate_signer: { first_name: 'Anna', last_name: 'Andersson', role: 'VD' } },
    ])
    const asVd = twoSlots(sha256(PNR))
    file.mockClear()
    await fileArsredovisningWithBolagsverket({ ...ctx, supabase: asVd.supabase } as unknown as OperationContext, input, { dryRun: false })
    expect(file.mock.calls[0][3]).toMatchObject({ undertecknare: { pnr: PNR, roll: 'Verkställande direktör' } })
    expect(service.current.findCall('signing_request_signers', 'in')).toEqual(['annual_report_signature_id', [SLOT_VD]])
  })

  it('refuses when the BankID signatures behind the name are not one person\'s', async () => {
    // Two people of one name, both signed for the role the version names.
    const slots = createTableMockSupabase({
      arsredovisning_signature_requests: {
        data: [
          { id: SLOT, role: 'Styrelseledamot', signer_name: 'Anna Andersson', status: 'signed', signing_method: 'bankid' },
          { id: SLOT_VD, role: 'Styrelseordförande', signer_name: 'Anna Andersson', status: 'signed', signing_method: 'bankid' },
        ],
        error: null,
      },
    })
    twoSlots(sha256(OTHER_PNR))
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket({ ...ctx, supabase: slots.supabase } as unknown as OperationContext, input, {
      dryRun: false,
    })
    expect(outcome).toMatchObject({ ok: false, code: 'ARSREDOVISNING_FILING_SIGNER_UNVERIFIED' })
    expect(file).not.toHaveBeenCalled()
  })

  it('files as the approver, the styrelseledamot or VD the version names, with the personnummer that signed it', async () => {
    file.mockResolvedValue({
      ok: true,
      data: { outcome: 'uploaded', submissionId: 'sub-1', handlingTyp: 'arsredovisning_komplett', sha256: 'abc', url: 'https://bv', utfall: [] },
    })
    const { ctx } = context(approval())
    const outcome = await fileArsredovisningWithBolagsverket(ctx, { ...input, auditor_emails: ['revisor@example.se'] }, { dryRun: false })
    expect(file).toHaveBeenCalledWith(ctx.supabase, 'user-1', 'company-1', {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
      avsandare_pnr: PNR,
      undertecknare: { pnr: PNR, fornamn: 'Anna', efternamn: 'Andersson', roll: 'Styrelseledamot', epost: 'anna@example.se' },
      notifiering_epost: ['revisor@example.se'],
    })
    expect(outcome).toMatchObject({
      ok: true,
      created: true,
      data: {
        submission_id: 'sub-1',
        status: 'uploaded',
        environment: 'prod',
        version_number: 2,
        certificate_signer: { name: 'Anna Andersson', role: 'Styrelseledamot' },
        signer_email: 'anna@example.se',
      },
    })
    expect((outcome as { data: { next: string } }).data.next).toContain('signs the fastställelseintyg there with BankID')
    // The personnummer goes to the extension and nowhere else.
    expect(JSON.stringify(outcome)).not.toContain(PNR)
  })

  it('asks the approver to accept Bolagsverket\'s terms, and passes the version they accepted', async () => {
    file.mockResolvedValueOnce({ ok: true, data: { outcome: 'avtal_required', avtalstext: 'Villkoren …', avtalstextAndrad: '2026-05-01T00:00:00' } })
    const { ctx } = context(approval())
    const first = await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })
    expect(first).toMatchObject({
      ok: false,
      code: 'BOLAGSVERKET_AVTAL_REQUIRED',
      returnToPending: true,
      details: { avtalstext: 'Villkoren …', avtalstext_andrad: '2026-05-01T00:00:00' },
    })

    file.mockResolvedValueOnce({ ok: true, data: { outcome: 'state_unknown', submissionId: 'sub-2', url: null, message: 'timeout' } })
    const { ctx: again } = context(approval(['BOLAGSVERKET_AVTAL_ACCEPTED:2026-05-01T00:00:00']))
    const second = await fileArsredovisningWithBolagsverket(again, input, { dryRun: false })
    expect(file).toHaveBeenLastCalledWith(
      expect.anything(),
      'user-1',
      'company-1',
      expect.objectContaining({ accepted_avtalstext_andrad: '2026-05-01T00:00:00' }),
    )
    expect(second).toMatchObject({ ok: true, data: { status: 'unknown' } })
    expect((second as { data: { next: string } }).data.next).toContain('Never file again')
  })

  it('a door other than the approval cannot answer for the approver', async () => {
    file.mockResolvedValue({ ok: true, data: { outcome: 'avtal_required', avtalstext: 'Villkoren', avtalstextAndrad: 'v1' } })
    const { ctx } = context({ acknowledgedWarnings: ['BOLAGSVERKET_AVTAL_ACCEPTED:v1'] })
    await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })
    expect(file.mock.calls[0][3]).not.toHaveProperty('accepted_avtalstext_andrad')
  })

  it('stops at warnings of Bolagsverket\'s kontroll until the approver files past them; errors close the proposal', async () => {
    const warn = { kod: 'W1', text: 'Kontrollera noten', typ: 'warn', tekniskinformation: null }
    file.mockResolvedValueOnce({ ok: true, data: { outcome: 'kontrollera_stopped', submissionId: 'sub-1', utfall: [warn] } })
    const { ctx } = context(approval())
    expect(await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })).toMatchObject({
      ok: false,
      code: 'BOLAGSVERKET_KONTROLLERA_WARNINGS',
      returnToPending: true,
      details: { submission_id: 'sub-1', utfall: [{ kod: 'W1', text: 'Kontrollera noten', typ: 'warn' }] },
    })

    file.mockResolvedValueOnce({
      ok: true,
      data: { outcome: 'uploaded', submissionId: 'sub-1', handlingTyp: 'arsredovisning_komplett', sha256: 'abc', url: 'u', utfall: [warn] },
    })
    const { ctx: past } = context(approval(['BOLAGSVERKET_KONTROLLERA_WARNINGS']))
    await fileArsredovisningWithBolagsverket(past, input, { dryRun: false })
    expect(file).toHaveBeenLastCalledWith(expect.anything(), 'user-1', 'company-1', expect.objectContaining({ ignore_warnings: true }))

    file.mockResolvedValueOnce({
      ok: true,
      data: { outcome: 'kontrollera_stopped', submissionId: 'sub-1', utfall: [{ kod: 'E1', text: 'Fel', typ: 'error' }] },
    })
    const stopped = await fileArsredovisningWithBolagsverket(past, input, { dryRun: false })
    expect(stopped).toMatchObject({ ok: false, code: 'BOLAGSVERKET_KONTROLLERA_STOPPED' })
    expect(stopped).not.toHaveProperty('returnToPending')
  })

  it('words a failed check before filing by its cause: the årsstämma as recorded, or the document', async () => {
    const agmInFuture = { code: '1178', severity: 'error', message: 'Datum för årsstämman får inte vara senare än dagens datum.' }
    file.mockResolvedValueOnce({ ok: true, data: { outcome: 'preflight_failed', issues: [agmInFuture] } })
    const { ctx } = context(approval())
    expect(await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })).toMatchObject({
      ok: false,
      code: 'BOLAGSVERKET_AGM_NOT_RECORDED',
      details: { issues: [agmInFuture] },
    })

    const noBusiness = { code: '1051', severity: 'error', message: 'Förvaltningsberättelsen saknas.' }
    file.mockResolvedValueOnce({ ok: true, data: { outcome: 'preflight_failed', issues: [agmInFuture, noBusiness] } })
    expect(await fileArsredovisningWithBolagsverket(ctx, input, { dryRun: false })).toMatchObject({
      ok: false,
      code: 'BOLAGSVERKET_PREFLIGHT_FAILED',
    })
  })
})
