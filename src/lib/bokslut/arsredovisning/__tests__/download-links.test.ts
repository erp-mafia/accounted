/**
 * The årsredovisning's files as links (download-links.ts): rendered files
 * by their session route, stored copies with a one-hour signed link whose
 * token rides in a header. Never bytes; a token in a URL only on a self-host
 * without NEXT_PUBLIC_APP_URL, as every MCP file link there.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { getArsredovisningFileLinks } from '../download-links'

const APP = 'https://app.accounted.se'
const SUPABASE = 'https://proj.supabase.co'
const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const V1 = '11111111-1111-4111-8111-111111111111'
const V2 = '22222222-2222-4222-8222-222222222222'
const V3 = '33333333-3333-4333-8333-333333333333'
const SIGNED_DOC = '44444444-4444-4444-8444-444444444444'
const FILED_DOC = '55555555-5555-4555-8555-555555555555'
const UNSENT_DOC = '66666666-6666-4666-8666-666666666666'
const TOKEN = 'eyJ.signed.token'

const VERSIONS = [
  { id: V3, version_number: 3, status: 'draft', entry_point: 'k2-ab-risbs' },
  { id: V2, version_number: 2, status: 'filed', entry_point: 'k2-ab-risbs' },
  { id: V1, version_number: 1, status: 'superseded', entry_point: 'k2-ab-risbs' },
]

type Row = Record<string, unknown>

/** The rows a query's eq, in and not-is-null filters keep, as Postgres would answer them. */
function where(rows: Row[]): TableMockResolver {
  return (calls) => ({
    data: rows.filter((row) =>
      calls.every(({ method, args: [column, a, b] }) => {
        const value = row[column as string]
        if (method === 'eq') return value === a
        if (method === 'in') return (a as unknown[]).includes(value)
        if (method === 'not' && a === 'is' && b === null) return value !== null && value !== undefined
        return true
      }),
    ),
    error: null,
  })
}

/** Version 2 as Bolagsverket received it: archived, uploaded, given an idnummer. */
const FILED: Row = {
  company_id: COMPANY,
  fiscal_period_id: PERIOD,
  annual_report_version_id: V2,
  handling_typ: 'arsredovisning_komplett',
  environment: 'prod',
  archive_status: 'stored',
  uploaded_at: '2027-03-05T10:00:00Z',
  idnummer: 'BV-0001',
  dokument_id: FILED_DOC,
}

const DOCUMENTS: Row[] = [
  { company_id: COMPANY, id: SIGNED_DOC, storage_path: `documents/${COMPANY}/signing/signed.pdf`, file_name: 'arsredovisning-2026-12-31-signerad.pdf', mime_type: 'application/pdf' },
  { company_id: COMPANY, id: FILED_DOC, storage_path: `documents/${COMPANY}/bolagsverket/filed.xhtml`, file_name: 'arsredovisning-2026-12-31-inlamnad.xhtml', mime_type: 'application/xhtml+xml' },
  { company_id: COMPANY, id: UNSENT_DOC, storage_path: `documents/${COMPANY}/bolagsverket/unsent.xhtml`, file_name: 'arsredovisning-2026-12-31-ej-bekraftad.xhtml', mime_type: 'application/xhtml+xml' },
]

function setup(overrides: Record<string, unknown> = {}) {
  const mock = createTableMockSupabase({
    fiscal_periods: { data: { period_start: '2026-01-01', period_end: '2026-12-31' } },
    annual_report_versions: { data: VERSIONS },
    signing_requests: { data: [{ annual_report_version_id: V2, signed_document_id: SIGNED_DOC }] },
    arsredovisning_submissions: where([FILED]),
    document_attachments: where(DOCUMENTS),
    company_settings: { data: { entity_type: 'aktiebolag' } },
    ...overrides,
  })
  const createSignedUrl = vi.fn(async (path: string) => ({
    data: { signedUrl: `${SUPABASE}/storage/v1/object/sign/documents/${path}?token=${TOKEN}` },
    error: null,
  }))
  const storageFrom = vi.fn(() => ({ createSignedUrl }))
  Object.assign(mock.supabase, { storage: { from: storageFrom } })
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
  const ctx = { supabase: mock.supabase as never, companyId: COMPANY, log: log as never }
  return { ...mock, ctx, createSignedUrl, storageFrom, log }
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', APP)
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('getArsredovisningFileLinks', () => {
  it('answers PERIOD_NOT_FOUND for a period outside the company, before reading anything else', async () => {
    const { ctx, tables } = setup({ fiscal_periods: { data: null } })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome).toEqual({ ok: false, code: 'PERIOD_NOT_FOUND' })
    expect(tables()).toEqual(['fiscal_periods'])
  })

  it('lists the draft, each version locked for signing or later, the signed and filed copies and the SRU files, as links', async () => {
    const { ctx, findCalls, createSignedUrl, storageFrom } = setup()

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    const { files } = outcome.data
    expect(files.map((file) => [file.kind, file.version_number])).toEqual([
      ['pdf_draft', null],
      ['pdf_version', 2],
      ['ixbrl_version', 2],
      ['signed_pdf', 2],
      ['filed_ixbrl', 2],
      ['ink2_sru', null],
    ])
    const route = `${APP}/api/bookkeeping/fiscal-periods/${PERIOD}/arsredovisning`
    expect(files.map((file) => file.app_url)).toEqual([
      `${route}/pdf`,
      `${route}/pdf?version=${V2}`,
      `${route}/ixbrl?version=${V2}&download=1`,
      `${APP}/api/documents/${SIGNED_DOC}/inline?original=1`,
      `${APP}/api/documents/${FILED_DOC}/inline?original=1`,
      `${APP}/api/reports/ink2?period_id=${PERIOD}&format=sru`,
    ])

    // Rendered files: the link alone. Stored copies: a one-hour signed link
    // on the app origin, its token in the headers and never in a URL.
    for (const file of files.filter((entry) => entry.document_id === null)) {
      expect(file).toMatchObject({ download_url: null, download_headers: {}, expires_at: null, file_name: null })
    }
    const signed = files.find((file) => file.kind === 'signed_pdf')!
    expect(signed).toMatchObject({
      document_id: SIGNED_DOC,
      file_name: 'arsredovisning-2026-12-31-signerad.pdf',
      content_type: 'application/pdf',
      annual_report_version_id: V2,
      download_headers: { Authorization: `Bearer ${TOKEN}` },
    })
    expect(signed.download_url).toBe(`${APP}/api/storage/sign/documents/documents/${COMPANY}/signing/signed.pdf`)
    const expiresIn = Date.parse(signed.expires_at!) - Date.now()
    expect(expiresIn).toBeGreaterThan(3500 * 1000)
    expect(expiresIn).toBeLessThanOrEqual(3600 * 1000)
    expect(createSignedUrl).toHaveBeenCalledWith(`documents/${COMPANY}/signing/signed.pdf`, 3600)
    expect(storageFrom).toHaveBeenCalledWith('documents')
    expect(files.find((file) => file.kind === 'filed_ixbrl')!.label).toBe(
      'Årsredovisning as uploaded to Bolagsverket on 2027-03-05: the exact file',
    )
    expect(outcome.data.download_note).toMatch(/^Give the user app_url/)
    expect(outcome.data.period).toEqual({ start: '2026-01-01', end: '2026-12-31' })

    for (const file of files) expect(file.app_url).not.toMatch(/token|eyJ/)
    const answer = JSON.stringify(outcome.data)
    expect(answer).not.toContain('token=')
    expect(answer).not.toContain('localhost')

    // Every read is the company's own.
    for (const table of ['fiscal_periods', 'annual_report_versions', 'signing_requests', 'arsredovisning_submissions', 'document_attachments', 'company_settings']) {
      expect(findCalls(table, 'eq'), table).toContainEqual(['company_id', COMPANY])
    }
    // Only a sealed request has a signed copy; only a filing Bolagsverket
    // received (archived, uploaded, given an idnummer) is listed.
    expect(findCalls('signing_requests', 'not')).toEqual([['signed_document_id', 'is', null]])
    expect(findCalls('signing_requests', 'in')).toEqual([['annual_report_version_id', [V2]]])
    expect(findCalls('arsredovisning_submissions', 'eq')).toContainEqual(['archive_status', 'stored'])
    expect(findCalls('arsredovisning_submissions', 'not')).toEqual([
      ['dokument_id', 'is', null],
      ['uploaded_at', 'is', null],
      ['idnummer', 'is', null],
    ])
    expect(findCalls('document_attachments', 'in')).toEqual([['id', [SIGNED_DOC, FILED_DOC]]])
  })

  // The file is archived before the upload (submission-service.ts), so an
  // attempt whose upload failed or was never confirmed keeps a stored copy
  // Bolagsverket may not have. "As uploaded" holds only for a received file:
  // the rule a version's filed status is held to (migration 20260721160000).
  it('lists a filing only once Bolagsverket received it', async () => {
    const { ctx, findCalls } = setup({
      arsredovisning_submissions: where([
        FILED,
        { ...FILED, uploaded_at: null, idnummer: null, dokument_id: UNSENT_DOC },
        { ...FILED, archive_status: 'failed', uploaded_at: null, idnummer: null, dokument_id: null },
      ]),
    })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.files.filter((file) => file.kind === 'filed_ixbrl').map((file) => file.document_id)).toEqual([FILED_DOC])
    expect(findCalls('document_attachments', 'in')).toEqual([['id', [SIGNED_DOC, FILED_DOC]]])
  })

  it('names the version of a filing that a later version superseded', async () => {
    const { ctx } = setup({ arsredovisning_submissions: where([{ ...FILED, annual_report_version_id: V1 }]) })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.files.find((file) => file.kind === 'filed_ixbrl')).toMatchObject({
      document_id: FILED_DOC,
      annual_report_version_id: V1,
      version_number: 1,
    })
    // The superseded version's own files only when asked for by id.
    expect(outcome.data.files.filter((file) => file.kind === 'pdf_version').map((file) => file.version_number)).toEqual([2])
  })

  it('answers one version asked for by id, whatever its status, without the draft or the SRU files', async () => {
    const { ctx, findCalls, tables } = setup({ signing_requests: { data: [] } })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD, V3)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.files.map((file) => [file.kind, file.annual_report_version_id])).toEqual([
      ['pdf_version', V3],
      ['ixbrl_version', V3],
    ])
    expect(outcome.data.files[0].label).toBe('Årsredovisning version 3 (saved draft), PDF')
    expect(outcome.data.download_note).toBeNull()
    // The filing of version 2 is not version 3's; the legal form is not read.
    expect(tables()).not.toContain('company_settings')
    expect(findCalls('signing_requests', 'in')).toEqual([['annual_report_version_id', [V3]]])
  })

  it('answers NOT_FOUND for a version that is not the period\'s', async () => {
    const { ctx } = setup()
    const other = '99999999-9999-4999-8999-999999999999'

    expect(await getArsredovisningFileLinks(ctx, PERIOD, other)).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      details: { annual_report_version_id: other },
    })
  })

  // A bostadsrättsförening prepares an årsredovisning but files no INK2.
  it('lists no iXBRL for a version without one and no SRU files for a form that does not file INK2', async () => {
    const { ctx } = setup({
      annual_report_versions: { data: [{ id: V2, version_number: 2, status: 'ready_for_signature', entry_point: null }] },
      signing_requests: { data: [] },
      arsredovisning_submissions: { data: [] },
      company_settings: { data: { entity_type: 'bostadsrattsforening' } },
    })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.files.map((file) => file.kind)).toEqual(['pdf_draft', 'pdf_version'])
    expect(outcome.data.files[1].label).toBe('Årsredovisning version 2 (locked for signing), PDF')
  })

  // The legal form's profile says which forms prepare an årsredovisning
  // (lib/company/forms): no draft is offered to one that prepares none.
  it.each(['enskild_firma', 'ideell_forening'])('lists no årsredovisning file for a form that prepares none (%s)', async (entityType) => {
    const { ctx } = setup({
      annual_report_versions: { data: [] },
      signing_requests: { data: [] },
      arsredovisning_submissions: { data: [] },
      company_settings: { data: { entity_type: entityType } },
    })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.files).toEqual([])
  })

  it('keeps a stored copy whose link cannot be signed, with its app_url alone', async () => {
    const { ctx, createSignedUrl, log } = setup()
    createSignedUrl.mockResolvedValue({ data: null, error: { message: 'Object not found' } } as never)

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    const signed = outcome.data.files.find((file) => file.kind === 'signed_pdf')!
    expect(signed).toMatchObject({
      app_url: `${APP}/api/documents/${SIGNED_DOC}/inline?original=1`,
      download_url: null,
      download_headers: {},
      expires_at: null,
    })
    expect(outcome.data.download_note).toBeNull()
    expect(log.warn).toHaveBeenCalled()
  })

  // 23:30 UTC on 4 March is 00:30 in Stockholm on 5 March: the label names
  // the Swedish calendar day.
  it('labels a filing in a Bolagsverket test environment as such, on its Swedish day', async () => {
    const { ctx } = setup({
      arsredovisning_submissions: where([
        { ...FILED, handling_typ: 'arsredovisning_kompletteras', environment: 'test', uploaded_at: '2027-03-04T23:30:00Z' },
      ]),
    })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.files.find((file) => file.kind === 'filed_ixbrl')!.label).toBe(
      "Årsredovisning (revisionsberättelse to follow) as uploaded to Bolagsverket's test environment on 2027-03-05: the exact file",
    )
  })

  // A self-host that never set NEXT_PUBLIC_APP_URL: localhost would be a dead
  // link for a remote user, so the path is answered (lib/api/app-link.ts).
  // With no origin to proxy through, a stored copy's download_url is
  // Storage's own signed URL with its token in it, as every MCP file link
  // answers there (file-links.ts); app_url never carries a token.
  it('answers the path alone, and Storage\'s own signed link, where the deployment does not know its origin', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    const { ctx } = setup()

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    const { files } = outcome.data
    expect(files[0].app_url).toBe(`/api/bookkeeping/fiscal-periods/${PERIOD}/arsredovisning/pdf`)
    expect(JSON.stringify(files.map((file) => file.app_url))).not.toContain('localhost')
    for (const file of files) expect(file.app_url).not.toMatch(/token|eyJ/)
    expect(files.find((file) => file.kind === 'signed_pdf')).toMatchObject({
      app_url: `/api/documents/${SIGNED_DOC}/inline?original=1`,
      download_url: `${SUPABASE}/storage/v1/object/sign/documents/documents/${COMPANY}/signing/signed.pdf?token=${TOKEN}`,
      download_headers: {},
    })
    // The note speaks of headers, so it is left out where no link has any.
    expect(outcome.data.download_note).toBeNull()
  })

  it('answers UNKNOWN_ERROR when a read fails', async () => {
    const { ctx } = setup({ annual_report_versions: { data: null, error: { message: 'boom' } } })

    const outcome = await getArsredovisningFileLinks(ctx, PERIOD)

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })

  // A link to a route that was moved or removed would open on a 404.
  it('names session routes that exist', () => {
    const root = join(process.cwd(), 'src', 'app', 'api')
    for (const file of [
      'bookkeeping/fiscal-periods/[id]/arsredovisning/pdf/route.ts',
      'bookkeeping/fiscal-periods/[id]/arsredovisning/ixbrl/route.ts',
      'documents/[id]/inline/route.ts',
      'reports/ink2/route.ts',
    ]) {
      expect(existsSync(join(root, file)), file).toBe(true)
    }
  })
})
