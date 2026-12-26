/**
 * A purchase booked again from the same receipt, on real Postgres. The first
 * verifikat was booked by hand, with the receipt on it, and reversed when the
 * bank row came in; the receipt is then uploaded again (the archive keeps one
 * document per file) and the purchase is booked from the bank row, straight
 * from the inbox, or by an approved voucher proposal. The reversed verifikat
 * keeps the document (the immutability trigger), and the new one carries a
 * byte-identical copy (BFL 5 kap 6-7 §: a verifikation refers to its
 * underlag). A document on a verifikat that still stands is left alone.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts),
 * the session doors' cookie auth, and Storage: the copy's bytes are read from
 * a stand-in for the bucket and its row is inserted on the database, where
 * its triggers run.
 */
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST as bookRoute } from '@/app/api/transactions/[id]/book/route'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { matchInboxItemTransaction } from '@/lib/documents/inbox-match'
import { eventBus } from '@/lib/events/bus'
import { bookInboxItemDirectly } from '@/lib/operations/inbox-book-direct'
import type { OperationContext } from '@/lib/operations/types'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { insertCashAccount, insertTransaction, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))
const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))
/** The bucket's stand-in: the bytes of each stored object, by storage path. */
const bucket = vi.hoisted(() => new Map<string, Buffer>())

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})
vi.mock('@/lib/core/documents/storage-key', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/storage-key')>()),
  downloadDocumentObject: async (_client: unknown, storagePath: string) => {
    const bytes = bucket.get(storagePath)
    return bytes
      ? { blob: new Blob([new Uint8Array(bytes)]), error: null, errors: [], resolvedPath: storagePath }
      : { blob: null, error: { message: 'Object not found' }, errors: [{ message: 'Object not found' }], resolvedPath: null }
  },
}))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/documents/document-service')>()
  const { getPool: pool } = await import('./setup')
  return {
    ...actual,
    // The bytes go to the bucket's stand-in; the row is inserted for real.
    uploadDocument: async (
      _supabase: unknown,
      userId: string,
      companyId: string,
      file: { name: string; buffer: ArrayBuffer; type?: string },
      metadata: { journal_entry_id?: string; upload_source?: string; linkBasis?: { link_basis: string; link_evidence: unknown } } = {},
    ) => {
      const id = randomUUID()
      const storagePath = `${companyId}/${userId}/${id}-${file.name}`
      bucket.set(storagePath, Buffer.from(file.buffer))
      const { rows } = await pool().query(
        `INSERT INTO public.document_attachments
           (id, company_id, user_id, storage_path, file_name, file_size_bytes, sha256_hash, mime_type, upload_source,
            uploaded_by, journal_entry_id, link_basis, link_evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $3, $10, $11, $12) RETURNING *`,
        [
          id, companyId, userId, storagePath, file.name, file.buffer.byteLength,
          await actual.computeSHA256(file.buffer), file.type ?? null, metadata.upload_source ?? 'api',
          metadata.journal_entry_id ?? null,
          metadata.journal_entry_id ? (metadata.linkBasis?.link_basis ?? null) : null,
          metadata.journal_entry_id && metadata.linkBasis?.link_evidence != null ? JSON.stringify(metadata.linkBasis.link_evidence) : null,
        ],
      )
      return rows[0]
    },
  }
})

vi.mock('@/lib/auth/require-auth', async () => {
  const { createServiceClientNoCookies: client } = await import('@/lib/auth/api-keys')
  return { requireAuth: async () => ({ user: { id: session.userId }, supabase: client(), error: null }) }
})
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getActiveCompanyId: async () => session.companyId,
  requireCompanyId: async () => session.companyId,
}))
vi.mock('@/lib/auth/require-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-write')>()),
  requireWritePermission: async () => ({ ok: true }),
}))

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const RECEIPT = Buffer.from('%PDF-1.4 a parking receipt')
const SHA = createHash('sha256').update(RECEIPT).digest('hex')
const LINES = [
  { account_number: '5619', debit_amount: 80, credit_amount: 0 },
  { account_number: '2641', debit_amount: 20, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: 100 },
]

interface Seed {
  userId: string
  companyId: string
  fiscalPeriodId: string
  cash: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function seed(): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, company_name, org_number)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, 'Konsultbolaget AB', '556677-8899')`,
    [userId, companyId],
  )
  const cash = await insertCashAccount({ companyId, ledgerAccount: '1930', currency: 'SEK', isPrimary: true })
  for (const [number, name, cls, type, normal] of [
    ['1930', 'Bank', 1, 'asset', 'debit'],
    ['2641', 'Ingående moms', 2, 'asset', 'debit'],
    ['5619', 'Övriga personbilskostnader', 5, 'expense', 'debit'],
  ] as const) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [userId, companyId, number, name, cls, type, normal],
    )
  }
  session.userId = userId
  session.companyId = companyId
  return { userId, companyId, fiscalPeriodId, cash, supabase: createServiceClientNoCookies() }
}

const opContext = (s: Seed) => ({ supabase: s.supabase, companyId: s.companyId, userId: s.userId, log }) as OperationContext

/** The receipt on a verifikat booked by hand, reversed or not, and the inbox item its second upload filed. */
async function receiptBookedByHand(s: Seed, reversed: boolean) {
  const first = await runWithActor({ type: 'user' }, () =>
    createJournalEntry(s.supabase, s.companyId, s.userId, {
      fiscal_period_id: s.fiscalPeriodId,
      entry_date: '2026-06-01',
      description: 'Parkering',
      source_type: 'manual',
      lines: LINES,
    }),
  )
  const documentId = randomUUID()
  const storagePath = `${s.companyId}/${documentId}.pdf`
  bucket.set(storagePath, RECEIPT)
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type, journal_entry_id)
     VALUES ($1, $2, $3, $4, 'parkering.pdf', $5, 'application/pdf', $6)`,
    [documentId, s.companyId, s.userId, storagePath, SHA, first.id],
  )
  if (reversed) await runWithActor({ type: 'user' }, () => reverseEntry(s.supabase, s.companyId, s.userId, first.id))
  const item = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source, extracted_data)
     VALUES ($1, $2, $3, $4, 'received', 'upload', $5)`,
    [item, s.companyId, s.userId, documentId, JSON.stringify({ documentKind: 'receipt', totals: { total: 100 }, invoice: { currency: 'SEK' } })],
  )
  return { documentId, firstEntry: first.id, item }
}

/**
 * Matched to its bank row in the Inkorg and booked from the row, as a person
 * does it. `standing` is the verifikat the duplicate guard asks about, which
 * the person says is another purchase.
 */
async function bookedFromTheRow(s: Seed, item: string, standing?: string): Promise<string> {
  const tx = await insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -100, date: '2026-06-02', cashAccountId: s.cash })
  const matched = await matchInboxItemTransaction(opContext(s), item, tx)
  expect(matched.ok, JSON.stringify(matched)).toBe(true)
  const response = await runWithActor({ type: 'user' }, () =>
    bookRoute(
      new Request(`http://localhost/api/transactions/${tx}/book`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fiscal_period_id: s.fiscalPeriodId, entry_date: '2026-06-02', description: 'Parkering', lines: LINES,
          ...(standing ? { force: true, expected_duplicate_journal_entry_id: standing } : {}),
        }),
      }),
      { params: Promise.resolve({ id: tx }) },
    ),
  )
  expect(response.status, await response.clone().text()).toBe(200)
  const { rows } = await getPool().query<{ journal_entry_id: string }>(`SELECT journal_entry_id::text FROM public.transactions WHERE id = $1`, [tx])
  return rows[0]!.journal_entry_id
}

async function documentsOn(entryId: string) {
  const { rows } = await getPool().query<{ id: string; sha256_hash: string }>(
    `SELECT id::text, sha256_hash FROM public.document_attachments WHERE journal_entry_id = $1`,
    [entryId],
  )
  return rows
}

async function stampOf(item: string): Promise<string | null> {
  const { rows } = await getPool().query<{ created_journal_entry_id: string | null }>(
    `SELECT created_journal_entry_id::text FROM public.invoice_inbox_items WHERE id = $1`,
    [item],
  )
  return rows[0]!.created_journal_entry_id
}

async function expectBookedOnACopy(booked: string, receipt: { documentId: string; firstEntry: string; item: string }) {
  expect(await documentsOn(receipt.firstEntry), 'the reversed verifikat keeps the document').toMatchObject([{ id: receipt.documentId }])
  const onBooked = await documentsOn(booked)
  expect(onBooked, 'the new verifikat has its underlag').toMatchObject([{ sha256_hash: SHA }])
  expect(onBooked[0]!.id).not.toBe(receipt.documentId)
  expect(await stampOf(receipt.item)).toBe(booked)
}

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
})

afterEach(() => {
  vi.unstubAllEnvs()
  eventBus.clear()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

describe('a purchase booked again after a storno carries its receipt', () => {
  it('booked from its bank row', { timeout: 60_000 }, async () => {
    const s = await seed()
    const receipt = await receiptBookedByHand(s, true)

    await expectBookedOnACopy(await bookedFromTheRow(s, receipt.item), receipt)
  })

  it('booked straight from the inbox', { timeout: 60_000 }, async () => {
    const s = await seed()
    const receipt = await receiptBookedByHand(s, true)

    const outcome = await runWithActor({ type: 'user' }, () =>
      bookInboxItemDirectly(opContext(s), receipt.item, {
        fiscal_period_id: s.fiscalPeriodId, entry_date: '2026-06-02', description: 'Parkering', lines: LINES,
      } as never),
    )

    expect(outcome.ok, outcome.ok ? '' : await outcome.response.clone().text()).toBe(true)
    await expectBookedOnACopy(outcome.ok ? outcome.journalEntry.id : '', receipt)
  })

  it('booked by an approved voucher proposal', { timeout: 60_000 }, async () => {
    const s = await seed()
    const receipt = await receiptBookedByHand(s, true)
    const { rows } = await getPool().query(
      `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params)
       VALUES ($1, $2, 'create_voucher', 'Parkering', $3) RETURNING *`,
      [s.userId, s.companyId, JSON.stringify({
        entry_date: '2026-06-02', description: 'Parkering', lines: LINES, fiscal_period_id: s.fiscalPeriodId,
        inbox_item_id: receipt.item, document_id: receipt.documentId,
      })],
    )

    const result = await runWithActor({ type: 'user' }, () =>
      commitPendingOperation(s.supabase, s.userId, s.companyId, rows[0] as PendingOperation, { commitMethod: 'user_accept', actor: { type: 'user' } }),
    )

    expect(result.status, JSON.stringify(result)).toBe('committed')
    await expectBookedOnACopy((result as { data?: { journal_entry_id?: string } }).data!.journal_entry_id!, receipt)
  })

  it('leaves a document on a verifikat that still stands to a person: no copy, no stamp', { timeout: 60_000 }, async () => {
    const s = await seed()
    const receipt = await receiptBookedByHand(s, false)

    const booked = await bookedFromTheRow(s, receipt.item, receipt.firstEntry)

    expect(await documentsOn(receipt.firstEntry)).toMatchObject([{ id: receipt.documentId }])
    expect(await documentsOn(booked)).toEqual([])
    expect(await stampOf(receipt.item)).toBeNull()
  })
})
