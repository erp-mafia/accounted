/**
 * Integration tests for POST /api/v1/companies/:companyId/imports/bank.
 *
 * Regression cover for three ways this route diverged from the dashboard
 * import path (app/api/import/bank-file/execute/route.ts) it claims to be
 * equivalent to:
 *
 *  1. It built its ingest payload with a key `source`, but RawTransaction's
 *     provenance field is `import_source`. Rows landed with NULL provenance,
 *     which makes them user-deletable (isImportedTransaction) and disables
 *     every content-dedup mirror in ingestTransactions, so a later PSD2 sync
 *     re-inserts the whole batch as duplicate affärshändelser.
 *  2. The same call site passed `counterparty`, which RawTransaction does not
 *     have; it was silently dropped.
 *  3. Completion was written to `bank_file_imports.imported_at`, a column that
 *     does not exist on that table (it lives on sie_imports). PostgREST
 *     rejected the whole statement and the unchecked result hid it, so the row
 *     stayed `status: 'processing'` with zeroed counters forever.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'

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

const { ingestMock, startOperationMock, completeOperationMock, failOperationMock } = vi.hoisted(
  () => ({
    ingestMock: vi.fn(),
    startOperationMock: vi.fn(),
    completeOperationMock: vi.fn().mockResolvedValue(undefined),
    failOperationMock: vi.fn().mockResolvedValue(undefined),
  }),
)

vi.mock('@/lib/transactions/ingest', () => ({ ingestTransactions: ingestMock }))
vi.mock('@/lib/api/v1/operations', () => ({
  startOperation: startOperationMock,
  completeOperation: completeOperationMock,
  failOperation: failOperationMock,
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import type { RawTransaction } from '@/types'
import { CAMT053_PRETTY_WITH_REFS } from '@/tests/fixtures/camt053'
import { POST } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

/** SEB CSV: semicolon-delimited, comma decimals. Auto-detects as format `seb`. */
const SEB_CSV = [
  'Bokföringsdag;Valutadag;Verifikationsnummer;Text;Belopp;Saldo',
  '2024-01-15;2024-01-15;12345;SPOTIFY AB;-99,00;12345,67',
  '2024-01-14;2024-01-14;12346;HEMKÖP FRIDHEMSPLAN;-432,50;12444,67',
  '2024-01-13;2024-01-13;12347;LÖNEUTBETALNING;25000,00;12877,17',
].join('\n')

const WISE_STATEMENT_CSV = [
  '"TransferWise ID",Date,Amount,Currency,Description,"Payment Reference","Running Balance","Exchange From","Exchange To","Exchange Rate","Payer Name","Payee Name","Payee Account Number",Merchant,"Card Last Four Digits","Card Holder Full Name",Attachment,Note,"Total fees"',
  'TRANSFER-100,01/08/2026,1250.50,SEK,Received money from Example AB,INV-100,5000.50,,,,Example AB,,,,,,,,0',
].join('\n')

const WISE_TRANSACTION_HISTORY_WITH_UNSAFE_ROW = [
  'ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch,"Created by",Category,Note',
  'PLAN_ORDER-9,COMPLETED,NEUTRAL,"2026-08-01 10:00:00","2026-08-01 10:00:00",,,,,Wise,100,USD,Wise,900,SEK,9,,,,General,',
  'TRANSFER-2,COMPLETED,IN,"2026-08-02 10:00:00","2026-08-02 10:00:00",,,,,Example AB,100,SEK,Accounted AB,100,SEK,1,,,,General,',
].join('\n')

type MockResult = { data?: unknown; error?: unknown }
type RecordedCall = { table: string; method: string; args: unknown[] }

/**
 * Per-table Supabase double that also records every chained call, so a test
 * can assert on the exact payload handed to `.update()` / `.upsert()`. A key
 * `<table>.update` answers that table's updates alone.
 */
function makeSupabase(byTable: Record<string, MockResult>) {
  const calls: RecordedCall[] = []
  const buildChain = (table: string, updating = false): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve(byTable[updating ? `${table}.update` : table] ?? byTable[table] ?? { data: null, error: null })
        }
        return (...args: unknown[]) => {
          calls.push({ table, method: String(prop), args })
          return buildChain(table, updating || prop === 'update')
        }
      },
    }
    return new Proxy({}, handler)
  }
  return { from: vi.fn((table: string) => buildChain(table)), calls }
}

let supabase: ReturnType<typeof makeSupabase>

function makeRequest(options?: {
  body?: FormData | string
  auth?: boolean
  search?: string
  fileContent?: string
  filename?: string
}): Request {
  const fd = new FormData()
  fd.append(
    'file',
    new File(
      [options?.fileContent ?? SEB_CSV],
      options?.filename ?? 'kontoutdrag.csv',
      { type: 'text/csv' },
    ),
  )
  const init: RequestInit = {
    method: 'POST',
    body: options?.body ?? fd,
    headers: options?.auth === false ? {} : { Authorization: 'Bearer test-fixture-not-a-real-key' },
  }
  return new Request(
    `https://x.test/api/v1/companies/${COMPANY_ID}/imports/bank${options?.search ?? ''}`,
    init,
  )
}

function callRoute(options?: Parameters<typeof makeRequest>[0]) {
  return POST(makeRequest(options), { params: Promise.resolve({ companyId: COMPANY_ID }) })
}

/** The RawTransaction[] the route handed to ingestTransactions. */
function ingestedRows(): RawTransaction[] {
  return ingestMock.mock.calls[0][3] as RawTransaction[]
}

/** Payload of the last `.update()` issued against `bank_file_imports`. */
function bankImportUpdatePayload(): Record<string, unknown> | undefined {
  const updates = supabase.calls.filter(
    (c) => c.table === 'bank_file_imports' && c.method === 'update',
  )
  return updates.at(-1)?.args[0] as Record<string, unknown> | undefined
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    scopes: ['transactions:write'],
    mode: 'live',
  })
  startOperationMock.mockResolvedValue({ id: 'op-1' })
  completeOperationMock.mockResolvedValue(undefined)
  failOperationMock.mockResolvedValue(undefined)
  ingestMock.mockResolvedValue({
    imported: 3,
    duplicates: 1,
    reconciled: 0,
    auto_categorized: 0,
    auto_matched_invoices: 2,
    errors: 0,
    transaction_ids: ['t1', 't2', 't3'],
  })
  supabase = makeSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    bank_file_imports: { data: { id: 'import-1' }, error: null },
  })
  mockServiceClient.mockReturnValue(supabase)
})

describe('POST /api/v1/companies/:companyId/imports/bank', () => {
  it('returns 401 without a bearer token', async () => {
    const res = await callRoute({ auth: false })

    expect(res.status).toBe(401)
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('returns 400 when the multipart body carries no `file` field', async () => {
    const res = await callRoute({ body: new FormData() })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('returns 400 for an unknown `format` override', async () => {
    const res = await callRoute({ search: '?format=nordbanken' })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('accepts a forced Wise balance statement and preserves its scoped provenance', async () => {
    const res = await callRoute({
      search: '?format=wise_statement',
      fileContent: WISE_STATEMENT_CSV,
      filename: 'statement_123_SEK_2026.csv',
    })

    expect(res.status).toBe(202)
    expect(ingestedRows()).toHaveLength(1)
    expect(ingestedRows()[0]).toMatchObject({
      import_source: 'csv_wise_statement',
      external_id: 'wise_TRANSFER-100',
      amount: 1250.5,
      currency: 'SEK',
    })
  })

  it('rejects a Wise file when any movement cannot be imported safely', async () => {
    const res = await callRoute({
      search: '?format=wise',
      fileContent: WISE_TRANSACTION_HISTORY_WITH_UNSAFE_ROW,
      filename: 'transaction-history.csv',
    })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.issues).toContainEqual(
      expect.objectContaining({ severity: 'error', message: expect.stringMatching(/NEUTRAL/) }),
    )
    expect(body.error.details.issues.length).toBeLessThanOrEqual(20)
    expect(body.error.details.issue_count).toBe(1)
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the key user is not a member of the company in the URL', async () => {
    supabase = makeSupabase({ company_members: { data: null, error: null } })
    mockServiceClient.mockReturnValue(supabase)

    const res = await callRoute()

    expect(res.status).toBe(404)
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('ingests the parsed file and returns 202 with an operation id', async () => {
    const res = await callRoute()

    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.data.operation_id).toBe('op-1')
    expect(body.data.type).toBe('import.bank')

    expect(ingestMock).toHaveBeenCalledTimes(1)
    expect(ingestedRows()).toHaveLength(3)
    expect(completeOperationMock).toHaveBeenCalledTimes(1)
    expect(failOperationMock).not.toHaveBeenCalled()
  })

  it('stamps every ingested row with the dashboard-equivalent import_source', async () => {
    await callRoute()

    const rows = ingestedRows()
    expect(rows).not.toHaveLength(0)
    for (const row of rows) {
      // `csv_<format>` for CSV formats, exactly what
      // app/api/import/bank-file/execute/route.ts writes. A NULL/absent value
      // here is the provenance bug: it makes the row user-deletable and
      // disables ingestTransactions' cross-channel dedup mirrors.
      expect(row.import_source).toBe('csv_seb')
    }
  })

  it('passes the bank_file_imports batch id to ingest so undo can scope its delete', async () => {
    supabase = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      bank_file_imports: { data: { id: 'import-1' }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)

    await callRoute()

    expect(ingestMock).toHaveBeenCalledTimes(1)
    expect(ingestMock.mock.calls[0][4]).toEqual({ bankFileImportId: 'import-1' })
  })

  it('fails the operation when the import cannot be recorded: no batch lands outside undo', async () => {
    supabase = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      bank_file_imports: { data: null, error: { message: 'connection reset' } },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await callRoute()

    expect((await res.json()).error.code).toBe('BANK_IMPORT_FAILED')
    expect(ingestMock).not.toHaveBeenCalled()
    expect(failOperationMock).toHaveBeenCalledTimes(1)
  })

  it('stamps ids and provenance with the fallback format when an explicit override parses nothing', async () => {
    // Swedbank file forced as `seb`: the parser falls back to the detected
    // format, and external ids / import_source must follow the format the
    // result carries so they equal what the auto-detect path would produce.
    const swedbankCsv = [
      'Kontouppgifter',
      'Clearingnummer,Kontonummer,Datum,Text,Belopp,Saldo',
      '8123,12345678,2024-01-15,SPOTIFY AB,-99.00,12345.67',
    ].join('\n')

    const res = await callRoute({ fileContent: swedbankCsv, search: '?format=seb' })
    expect(res.status).toBe(202)

    const rows = ingestedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0].import_source).toBe('csv_swedbank')
    expect(rows[0].external_id).toMatch(/^swedbank_/)
  })

  it('never sends keys RawTransaction does not have (`source`, `counterparty`)', async () => {
    await callRoute()

    for (const row of ingestedRows()) {
      expect(row).not.toHaveProperty('source')
      expect(row).not.toHaveProperty('counterparty')
    }
  })

  it('carries what a camt file says beyond the booking date, the counterparty as merchant_name', async () => {
    const res = await callRoute({ fileContent: CAMT053_PRETTY_WITH_REFS, filename: 'statement.xml' })
    expect(res.status).toBe(202)

    const [incoming, outgoing] = ingestedRows()
    expect(incoming).toMatchObject({
      external_id: 'camt053_2025-03-10_ACSR-1_NTRY-1',
      import_source: 'camt053',
      reference: '1001000000017',
      merchant_name: 'Kund AB',
      value_date: '2025-03-11',
      end_to_end_id: 'E2E-INCOMING-1',
      provider_transaction_id: 'ACSR-1',
      counterparty_iban: 'SE4550000000058398257466',
      bank_transaction_code: 'PMNT-RCDT-DMCT',
    })
    expect(outgoing).toMatchObject({ merchant_name: 'Leverantör AB', end_to_end_id: null })
  })

  it('carries external_id, date, amount, currency and description through', async () => {
    await callRoute()

    const rows = ingestedRows()
    const spotify = rows.find((r) => r.description === 'SPOTIFY AB')
    expect(spotify).toBeDefined()
    expect(spotify!.date).toBe('2024-01-15')
    expect(spotify!.amount).toBe(-99)
    expect(spotify!.currency).toBe('SEK')
    expect(spotify!.external_id).toMatch(/^seb_/)
    // external_id must be unique per row or Layer-1 dedup collapses the batch.
    expect(new Set(rows.map((r) => r.external_id)).size).toBe(rows.length)
  })

  it('marks the bank_file_imports row completed using real columns only', async () => {
    await callRoute()

    const payload = bankImportUpdatePayload()
    expect(payload).toBeDefined()
    expect(payload).toEqual({
      status: 'completed',
      imported_count: 3,
      duplicate_count: 1,
      matched_count: 2,
      error_message: null,
    })
    // `imported_at` exists on sie_imports, NOT on bank_file_imports. Writing it
    // made PostgREST reject the statement, leaving status 'processing' forever.
    expect(payload).not.toHaveProperty('imported_at')
    // The parsed row count set by the upsert must survive; the imported count
    // belongs in imported_count.
    expect(payload).not.toHaveProperty('transaction_count')
  })

  it('still returns 202 when the completion status write fails', async () => {
    supabase = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      bank_file_imports: { data: { id: 'import-1' }, error: null },
      'bank_file_imports.update': { data: null, error: { message: 'permission denied' } },
    })
    mockServiceClient.mockReturnValue(supabase)

    const res = await callRoute()

    // The transactions are already ingested: a bookkeeping-status write must
    // not fail the request, but it is logged rather than swallowed.
    expect(res.status).toBe(202)
    expect(completeOperationMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the file as it came and records the import as a bank_file arrival', async () => {
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const storageFrom = vi.fn().mockReturnValue({ upload, download: vi.fn() })
    supabase = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      bank_file_imports: { data: { id: 'import-1' }, error: null },
    })
    mockServiceClient.mockReturnValue({ ...supabase, storage: { from: storageFrom } })

    const res = await callRoute()
    expect(res.status).toBe(202)

    expect(storageFrom).toHaveBeenCalledWith('documents')
    const [path, bytes, options] = upload.mock.calls[0] as [string, Uint8Array, Record<string, unknown>]
    expect(path).toMatch(new RegExp(`^documents/${COMPANY_ID}/arrivals/bank_file/[0-9a-f]{64}/kontoutdrag\\.csv$`))
    expect(new TextDecoder().decode(bytes)).toBe(SEB_CSV)
    expect(options).toEqual({ contentType: 'text/csv', upsert: false })

    const arrival = supabase.calls.find((c) => c.table === 'arrivals' && c.method === 'upsert')?.args[0] as Record<string, unknown>
    expect(arrival).toMatchObject({
      company_id: COMPANY_ID,
      source: 'bank_file',
      source_ref: 'import-1',
      fetched_by: { type: 'api_key', user_id: 'user-1', api_key_id: 'ak_1' },
      original_path: path,
      original_size: new TextEncoder().encode(SEB_CSV).byteLength,
      original_mime: 'text/csv',
    })
    expect(arrival.source_meta).toMatchObject({ via: 'partner_api', bank_file_import_id: 'import-1', format: 'seb', imported_count: 3 })
  })

  it('records no arrival when every row failed', async () => {
    ingestMock.mockResolvedValue({
      imported: 0, duplicates: 0, reconciled: 0, auto_categorized: 0, auto_matched_invoices: 0, errors: 3, transaction_ids: [],
    })
    const res = await callRoute()
    expect(res.status).toBe(202)
    expect(supabase.from).not.toHaveBeenCalledWith('arrivals')
  })

  it('fails the operation and returns an error envelope when ingest throws', async () => {
    ingestMock.mockRejectedValue(new Error('ingest exploded'))

    const res = await callRoute()

    expect(res.status).toBeGreaterThanOrEqual(400)
    const body = await res.json()
    expect(body.error.code).toBe('BANK_IMPORT_FAILED')
    expect(failOperationMock).toHaveBeenCalledTimes(1)
    expect(completeOperationMock).not.toHaveBeenCalled()
  })
})

// crm#1236: Länsförsäkringar's kontoutdrag is an .xls file per month, and a
// file whose columns nothing recognizes is answered with the columns it has.
describe('POST /api/v1/companies/:companyId/imports/bank (Excel files and unrecognized columns)', () => {
  function excelSerial(iso: string): number {
    const [y, m, d] = iso.split('-').map(Number)
    return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000
  }

  function monthStatementXls(): ArrayBuffer {
    const sheet: XLSX.WorkSheet = {
      A1: { t: 's', v: 'Kontoutdrag oktober 2025' },
      A3: { t: 's', v: 'Bokföringsdag' },
      B3: { t: 's', v: 'Transaktionsdag' },
      C3: { t: 's', v: 'Transaktionstyp' },
      D3: { t: 's', v: 'Meddelande' },
      E3: { t: 's', v: 'Belopp' },
      A4: { t: 'n', v: excelSerial('2025-10-03'), z: 'yyyy-mm-dd' },
      B4: { t: 'n', v: excelSerial('2025-10-01'), z: 'yyyy-mm-dd' },
      C4: { t: 's', v: 'Kortköp' },
      D4: { t: 's', v: 'ICA NÄRA TESTBY' },
      E4: { t: 'n', v: -1234.5 },
      '!ref': 'A1:E4',
    }
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, sheet, 'Kontoutdrag')
    return XLSX.write(workbook, { bookType: 'biff8', type: 'array' }) as ArrayBuffer
  }

  function callWithBytes(bytes: ArrayBuffer | string, filename: string, search = '') {
    const fd = new FormData()
    fd.append('file', new File([bytes], filename))
    return POST(
      new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/imports/bank${search}`, {
        method: 'POST',
        body: fd,
        headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
      }),
      { params: Promise.resolve({ companyId: COMPANY_ID }) },
    )
  }

  it('imports a Länsförsäkringar .xls kontoutdrag on its booking date', async () => {
    const res = await callWithBytes(monthStatementXls(), 'Kontoutdrag 2025-10.xls')

    expect(res.status).toBe(202)
    expect(ingestedRows()).toHaveLength(1)
    expect(ingestedRows()[0]).toMatchObject({
      import_source: 'csv_lansforsakringar',
      date: '2025-10-03',
      description: 'ICA NÄRA TESTBY',
      amount: -1234.5,
    })
  })

  it('names the columns it found when no bank format matches', async () => {
    const res = await callWithBytes('Kontoutdrag oktober 2025\nDag;Vad;Summa kronor\n3 okt;ICA;-500\n', 'okand.csv')

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('BANK_FILE_FORMAT_UNKNOWN')
    expect(body.error.details.found_columns).toEqual(['Dag', 'Vad', 'Summa kronor'])
    expect(body.error.message).toContain('Kolumner i filen: Dag, Vad, Summa kronor.')
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('answers BANK_FILE_COLUMNS_UNRECOGNIZED with found and expected columns for a forced format', async () => {
    const res = await callWithBytes('Dag;Vad;Summa kronor\n3 okt;ICA;-500\n', 'okand.csv', '?format=lansforsakringar')

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('BANK_FILE_COLUMNS_UNRECOGNIZED')
    expect(body.error.details).toMatchObject({
      format: 'lansforsakringar',
      found_columns: ['Dag', 'Vad', 'Summa kronor'],
      expected_columns: { date: expect.arrayContaining(['Bokföringsdag']), amount: ['Belopp', 'Insättning + Uttag'] },
    })
    expect(body.error.message).toContain('Filen behöver en datumkolumn')
    expect(body.error.message_en).toContain('Columns found: Dag, Vad, Summa kronor.')
    expect(ingestMock).not.toHaveBeenCalled()
  })

  it('returns 400 for a file that is Excel by its bytes but cannot be read, saying what to do as the app does', async () => {
    const broken = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, 2, 3, 4]).buffer
    const res = await callWithBytes(broken, 'trasig.xls')

    expect(res.status).toBe(400)
    const body = await res.json()
    // The published code stays; the sentences and the next step are the app's.
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details).toMatchObject({ field: 'file' })
    expect(body.error.message).toContain('Excelfilen kunde inte läsas')
    expect(body.error.message_en).toContain('The Excel file could not be read')
    expect(body.error.recovery_hint).toContain('CSV')
    expect(ingestMock).not.toHaveBeenCalled()
  })
})

// A PayPal download is the PayPal balance, never the company's bank account:
// each currency it holds needs its account named, never a default. Synthetic rows.
describe('POST /api/v1/companies/:companyId/imports/bank (a PayPal download)', () => {
  const HEADER = 'Date,Time,TimeZone,Name,Type,Status,Currency,Gross,Fee,Net,Transaction ID,Balance,Balance Impact'
  const usdRow = (date: string, id: string) =>
    `${date},10:00:00,PDT,Testkund Inc,Express Checkout Payment,Completed,USD,100.00,-3.50,96.50,${id},96.50,Credit`
  const sekRow = '10/16/2026,10:00:00,PDT,,General Currency Conversion,Completed,SEK,-500.00,0.00,-500.00,TESTV1000000000S,0.00,Debit'

  const callPayPal = (rows: string[], search = '') =>
    callRoute({ fileContent: [HEADER, ...rows].join('\n'), filename: 'Download.CSV', search })

  beforeEach(() => {
    supabase = makeSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      bank_file_imports: { data: { id: 'import-1' }, error: null },
      chart_of_accounts: { data: { account_number: '1933' }, error: null },
      cash_accounts: { data: { id: 'ca-1933', currency: 'USD', enabled: true, bank_connection_id: null, invoice_payee: false }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)
  })

  it('returns 400 naming every currency without an account, and imports nothing', async () => {
    const res = await callPayPal([usdRow('10/15/2026', 'TESTV1000000000U'), sekRow])

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details).toMatchObject({ field: 'currency_accounts', missing_currencies: ['SEK', 'USD'] })
    expect(startOperationMock).not.toHaveBeenCalled()
    expect(ingestMock).not.toHaveBeenCalled()

    const partly = await callPayPal([usdRow('10/15/2026', 'TESTV1000000000U'), sekRow], '?currency_accounts=USD:1933')
    expect((await partly.json()).error.details.missing_currencies).toEqual(['SEK'])
  })

  it('returns 400 for currency_accounts that are not CODE:ledger pairs', async () => {
    for (const search of ['?currency_accounts=usd:1933', '?currency_accounts=USD:2440', '?currency_accounts=USD']) {
      const res = await callPayPal([usdRow('10/15/2026', 'TESTV1000000000U')], search)
      expect(res.status).toBe(400)
      expect((await res.json()).error.details.field).toBe('currency_accounts')
    }
    expect(ingestMock).not.toHaveBeenCalled()
  })

  // currency_accounts names each ledger "in that currency": SEK:1933 on the
  // USD account is that only for the USD rows.
  it('refuses one ledger named for two currencies, and imports nothing', async () => {
    const res = await callPayPal(
      [usdRow('10/15/2026', 'TESTV1000000000U'), usdRow('10/17/2026', 'TESTV1000000000V'), sekRow],
      '?currency_accounts=USD:1933,SEK:1933',
    )

    const landed = ingestMock.mock.calls.flatMap((call) => (call[3] as RawTransaction[]).map((row) => row.currency))
    expect(landed).not.toContain('SEK')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('BANK_FILE_SETTLEMENT_ACCOUNT_UNAVAILABLE')
    expect(startOperationMock).not.toHaveBeenCalled()
  })

  it('imports each currency onto the account named for it', async () => {
    const res = await callPayPal([usdRow('10/15/2026', 'TESTV1000000000U')], '?currency_accounts=USD:1933')

    expect(res.status).toBe(202)
    expect(ingestMock.mock.calls[0][4]).toMatchObject({ settlementAccount: '1933' })
    expect(ingestedRows()).toEqual([expect.objectContaining({ currency: 'USD', amount: 96.5, external_id: 'paypal_TESTV1000000000U:USD' })])
    expect(completeOperationMock.mock.calls[0][1].result.warnings).toEqual([])
  })

  it('returns the warning of dates that read both ways with the result', async () => {
    const res = await callPayPal([usdRow('03/04/2026', 'TESTV1000000000U')], '?currency_accounts=USD:1933')

    expect(res.status).toBe(202)
    expect(completeOperationMock.mock.calls[0][1].result.warnings).toEqual([
      expect.stringContaining('månad/dag'),
    ])
  })
})
