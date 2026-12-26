/**
 * gnubok_categorize_transaction with document_id on real Postgres: the agent's
 * tool stages one proposal, and the approval a person gives in Rutin pins the
 * document on the bank row and books it, so the verifikat's underlag is that
 * document (BFL 5 kap 6-7 §§). The account the agent chose (account_override)
 * is the one booked. A row booked between staging and approval gets no
 * pin. A document that is another verifikat's underlag is refused at
 * staging, before anything waits for approval. With copy: true each row is
 * booked on its own copy of one document, in whichever order they are approved.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts),
 * and the storage a copy's bytes are read from and written to: the copy's row
 * is inserted here, its links and triggers are real.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { eventBus } from '@/lib/events/bus'
import { matchInboxItemTransaction } from '@/lib/documents/inbox-match'
import { createLogger } from '@/lib/logger'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { attachDocumentToTransaction } from '@/lib/transactions/document-attach'
import type { PendingOperation } from '@/types'
import { insertCashAccount, insertPostedBankJournalEntry, insertPostedJournalEntry, insertTransaction, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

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

vi.mock('@/lib/documents/link-document', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/link-document')>()),
  // The id is the one uploadDocument derives, so asked again it answers with the same row.
  archiveDocumentCopy: async (_supabase: unknown, companyId: string, _userId: string, documentId: string, scope: string) => {
    const { deterministicDocumentId } = await import('@/lib/core/documents/document-service')
    const { rows: [source] } = await getPool().query<{ sha: string }>(
      `SELECT sha256_hash AS sha FROM public.document_attachments WHERE id = $1`,
      [documentId],
    )
    if (!source) return null
    const copyId = await deterministicDocumentId(companyId, `document-copy:${documentId}:${scope}`, source.sha)
    await getPool().query(
      `INSERT INTO public.document_attachments (id, user_id, company_id, storage_path, file_name, sha256_hash)
       SELECT $2::uuid, user_id, company_id, 'test/' || $2 || '.pdf', file_name, sha256_hash
         FROM public.document_attachments WHERE id = $1
       ON CONFLICT (id) DO NOTHING`,
      [documentId, copyId],
    )
    const { rows } = await getPool().query(
      `SELECT id::text, journal_entry_id::text FROM public.document_attachments WHERE id = $1`,
      [copyId],
    )
    return rows[0] ?? null
  },
}))

const DATE = '2026-03-10'

interface Seed {
  userId: string
  companyId: string
  fiscalPeriodId: string
  tx: string
  doc: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function seed(): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, company_name, org_number)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, 'Konsultbolaget AB', '556677-8899')`,
    [userId, companyId],
  )
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, cls, atype, nbal, true
     FROM (VALUES
       ('1930', 'Bankkonto',            1, 'asset',     'debit'),
       ('2641', 'Ingående moms',        2, 'asset',     'debit'),
       ('5420', 'Programvaror',         5, 'expense',   'debit'),
       ('6540', 'IT-tjänster',          6, 'expense',   'debit')
     ) AS t(n, name, cls, atype, nbal)
     ON CONFLICT DO NOTHING`,
    [userId, companyId],
  )
  const cash = await insertCashAccount({ companyId, ledgerAccount: '1930', currency: 'SEK', isPrimary: true })
  const tx = await insertTransaction({ companyId, userId, amount: -125, date: DATE, description: 'CLOUDHOST', cashAccountId: cash })
  const doc = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, user_id, company_id, storage_path, file_name, sha256_hash)
     VALUES ($1, $2, $3, $4, 'cloudhost-mars.pdf', $5)`,
    [doc, userId, companyId, `test/${doc}.pdf`, doc.replace(/-/g, '').padEnd(64, '0')],
  )
  return { userId, companyId, fiscalPeriodId, tx, doc, supabase: createServiceClientNoCookies() }
}

const categorize = tools.find((candidate) => candidate.name === 'gnubok_categorize_transaction')!

/** Staged by the agent's tool, as an agent stages it. */
async function stage(s: Seed, args: Record<string, unknown>) {
  return (await categorize.execute(
    { transaction_id: s.tx, category: 'expense_software', __keyScopes: [], ...args } as never,
    s.companyId,
    s.userId,
    s.supabase as never,
    { type: 'api_key' } as never,
  )) as { operation_id?: string }
}

/** The approval a person gives with the row's Godkänn. */
async function approve(s: Seed, operationId: string) {
  const { rows } = await getPool().query(`SELECT * FROM public.pending_operations WHERE id = $1`, [operationId])
  return runWithActor({ type: 'user' }, () =>
    commitPendingOperation(s.supabase, s.userId, s.companyId, rows[0] as PendingOperation, {
      commitMethod: 'user_accept',
      actor: { type: 'user' },
    }),
  )
}

beforeEach(() => {
  eventBus.clear()
})

describe('gnubok_categorize_transaction with document_id', () => {
  it('attaches the underlag and books the row in one approval', async () => {
    const s = await seed()
    const staged = await stage(s, { document_id: s.doc, account_override: '6540', vat_treatment: 'standard_25' })
    if (!staged.operation_id) throw new Error(`nothing staged: ${JSON.stringify(staged).slice(0, 800)}`)

    // Staging writes nothing to the row or the document.
    const before = await getPool().query(`SELECT document_id, journal_entry_id FROM public.transactions WHERE id = $1`, [s.tx])
    expect(before.rows[0]).toEqual({ document_id: null, journal_entry_id: null })

    const result = await approve(s, staged.operation_id)
    expect(result.status).toBe('committed')

    const { rows: [row] } = await getPool().query<{ document_id: string; journal_entry_id: string }>(
      `SELECT document_id::text, journal_entry_id::text FROM public.transactions WHERE id = $1`,
      [s.tx],
    )
    expect(row!.document_id).toBe(s.doc)
    expect(row!.journal_entry_id).toBeTruthy()
    const { rows: [document] } = await getPool().query<{ journal_entry_id: string }>(
      `SELECT journal_entry_id::text FROM public.document_attachments WHERE id = $1`,
      [s.doc],
    )
    expect(document!.journal_entry_id).toBe(row!.journal_entry_id)
    const { rows: lines } = await getPool().query<{ account_number: string; debit_amount: string; credit_amount: string }>(
      `SELECT l.account_number, l.debit_amount::text, l.credit_amount::text
         FROM public.journal_entry_lines l JOIN public.journal_entries je ON je.id = l.journal_entry_id
        WHERE je.id = $1 AND je.status = 'posted' ORDER BY l.account_number`,
      [row!.journal_entry_id],
    )
    expect(lines.map((l) => [l.account_number, Number(l.debit_amount), Number(l.credit_amount)])).toEqual([
      ['1930', 0, 125],
      ['2641', 25, 0],
      ['6540', 100, 0],
    ])
  })

  it('pins nothing when the row was booked between staging and approval', async () => {
    const s = await seed()
    const staged = await stage(s, { document_id: s.doc, account_override: '6540', vat_treatment: 'standard_25' })
    if (!staged.operation_id) throw new Error(`nothing staged: ${JSON.stringify(staged).slice(0, 800)}`)
    // Booked in the app meanwhile, on its own verifikat.
    const elsewhere = await insertPostedBankJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate: DATE,
      transactionId: s.tx,
      lines: [
        { accountNumber: '5420', debitAmount: 125, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 125 },
      ],
    })
    await getPool().query(`UPDATE public.transactions SET journal_entry_id = $2, is_business = true WHERE id = $1`, [s.tx, elsewhere])

    const result = await approve(s, staged.operation_id)

    expect(result.status).not.toBe('committed')
    const { rows: [row] } = await getPool().query(`SELECT document_id, journal_entry_id::text FROM public.transactions WHERE id = $1`, [s.tx])
    expect(row).toEqual({ document_id: null, journal_entry_id: elsewhere })
    const { rows: [document] } = await getPool().query(`SELECT journal_entry_id FROM public.document_attachments WHERE id = $1`, [s.doc])
    expect(document).toEqual({ journal_entry_id: null })
  })

  it('books two charges of one invoice, each on its own copy, in either order', async () => {
    const s = await seed()
    const { rows: [{ cash }] } = await getPool().query(`SELECT cash_account_id::text AS cash FROM public.transactions WHERE id = $1`, [s.tx])
    const second = await insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -125, date: DATE, description: 'CLOUDHOST DEL 2', cashAccountId: cash })
    // Two real charges of the same amount on the same day: the user has confirmed them.
    const args = { document_id: s.doc, copy: true, allow_duplicate: true, account_override: '6540', vat_treatment: 'standard_25' }
    const first = await stage(s, args)
    const other = await stage(s, { ...args, transaction_id: second })
    if (!first.operation_id || !other.operation_id) throw new Error(`nothing staged: ${JSON.stringify([first, other]).slice(0, 800)}`)

    // The one staged last is approved first.
    expect((await approve(s, other.operation_id)).status).toBe('committed')
    expect((await approve(s, first.operation_id)).status).toBe('committed')

    const { rows } = await getPool().query<{ id: string; document_id: string; row_entry: string; document_entry: string; sha: string }>(
      `SELECT t.id::text, t.document_id::text, t.journal_entry_id::text AS row_entry,
              d.journal_entry_id::text AS document_entry, d.sha256_hash AS sha
         FROM public.transactions t JOIN public.document_attachments d ON d.id = t.document_id
        WHERE t.company_id = $1`,
      [s.companyId],
    )
    expect(rows).toHaveLength(2)
    // Each verifikat has an underlag of its own, with the same bytes.
    for (const row of rows) expect(row.document_entry).toBe(row.row_entry)
    expect(new Set(rows.map((row) => row.row_entry)).size).toBe(2)
    expect(new Set(rows.map((row) => row.sha)).size).toBe(1)
    expect(rows.find((row) => row.id === second)!.document_id).toBe(s.doc)
    expect(rows.find((row) => row.id === s.tx)!.document_id).not.toBe(s.doc)
  })

  describe('two approvals at the same moment', () => {
    /** Two unbooked rows, one proposal each on the same document. */
    async function twoProposals(copy: boolean) {
      const s = await seed()
      const { rows: [{ cash }] } = await getPool().query(`SELECT cash_account_id::text AS cash FROM public.transactions WHERE id = $1`, [s.tx])
      const second = await insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -125, date: DATE, description: 'CLOUDHOST DEL 2', cashAccountId: cash })
      const args = { document_id: s.doc, ...(copy ? { copy: true } : {}), allow_duplicate: true, account_override: '6540', vat_treatment: 'standard_25' }
      const first = await stage(s, args)
      const other = await stage(s, { ...args, transaction_id: second })
      if (!first.operation_id || !other.operation_id) throw new Error(`nothing staged: ${JSON.stringify([first, other]).slice(0, 800)}`)
      return { s, second, operations: [first.operation_id, other.operation_id] as const }
    }

    /** Each row: its pin, and the documents on the verifikat that books it. */
    async function rowsOf(s: Seed) {
      const { rows } = await getPool().query<{ id: string; pinned: string | null; entry: string | null; on_it: string[] }>(
        `SELECT t.id::text, t.document_id::text AS pinned, t.journal_entry_id::text AS entry,
                ARRAY(SELECT d.id::text FROM public.document_attachments d WHERE d.journal_entry_id = t.journal_entry_id) AS on_it
           FROM public.transactions t WHERE t.company_id = $1`,
        [s.companyId],
      )
      return rows
    }

    it.each([1, 2, 3])('with copy: both rows are booked, each on underlag of its own (round %i)', async () => {
      const { s, operations } = await twoProposals(true)

      const results = await Promise.all(operations.map((id) => approve(s, id)))

      expect(results.map((result) => result.status)).toEqual(['committed', 'committed'])
      const rows = await rowsOf(s)
      expect(new Set(rows.map((row) => row.pinned)).size).toBe(2)
      for (const row of rows) expect(row.on_it).toEqual([row.pinned])
    })

    it.each([1, 2, 3])('without copy: no verifikat is left without its underlag (round %i)', async () => {
      const { s, operations } = await twoProposals(false)

      const results = await Promise.all(operations.map((id) => approve(s, id)))

      // One of the two is booked on the document. The other is refused, as it
      // is when they are approved one after the other.
      expect(results.filter((result) => result.status === 'committed'), JSON.stringify(results)).toHaveLength(1)
      const booked = (await rowsOf(s)).filter((row) => row.entry)
      expect(booked).toHaveLength(1)
      expect(booked[0]!.on_it).toEqual([s.doc])
      expect((await rowsOf(s)).filter((row) => row.pinned === s.doc)).toHaveLength(1)
    })
  })

  it('leaves the document to the other row when its inbox item was matched to both in turn', async () => {
    const s = await seed()
    const { rows: [{ cash }] } = await getPool().query(`SELECT cash_account_id::text AS cash FROM public.transactions WHERE id = $1`, [s.tx])
    const second = await insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -125, date: DATE, description: 'CLOUDHOST DEL 2', cashAccountId: cash })
    const { rows: [item] } = await getPool().query<{ id: string }>(
      `INSERT INTO public.invoice_inbox_items (company_id, user_id, source, status, document_id)
       VALUES ($1, $2, 'upload', 'received', $3) RETURNING id::text`,
      [s.companyId, s.userId, s.doc],
    )
    // Both rows then pin the document, and the item is matched to the second.
    const ctx = { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log: createLogger('pg-real') } as never
    expect((await matchInboxItemTransaction(ctx, item!.id, s.tx)).ok).toBe(true)
    expect((await matchInboxItemTransaction(ctx, item!.id, second)).ok).toBe(true)
    const args = { document_id: s.doc, copy: true, allow_duplicate: true, account_override: '6540', vat_treatment: 'standard_25' }
    const first = await stage(s, args)
    const other = await stage(s, { ...args, transaction_id: second })
    if (!first.operation_id || !other.operation_id) throw new Error(`nothing staged: ${JSON.stringify([first, other]).slice(0, 800)}`)

    expect((await approve(s, other.operation_id)).status).toBe('committed')
    expect((await approve(s, first.operation_id)).status).toBe('committed')

    // One underlag on each verifikat, and the document itself on the first row's.
    const { rows } = await getPool().query<{ id: string; pinned: string; on_it: string[] }>(
      `SELECT t.id::text, t.document_id::text AS pinned,
              ARRAY(SELECT d.id::text FROM public.document_attachments d WHERE d.journal_entry_id = t.journal_entry_id) AS on_it
         FROM public.transactions t WHERE t.company_id = $1 AND t.journal_entry_id IS NOT NULL`,
      [s.companyId],
    )
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row.on_it).toEqual([row.pinned])
    expect(rows.find((row) => row.id === s.tx)!.pinned).toBe(s.doc)
  })

  it('books a row on the copy an earlier approval pinned before its booking failed', async () => {
    const s = await seed()
    const { rows: [{ cash }] } = await getPool().query(`SELECT cash_account_id::text AS cash FROM public.transactions WHERE id = $1`, [s.tx])
    const second = await insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -125, date: DATE, description: 'CLOUDHOST DEL 2', cashAccountId: cash })
    const args = { document_id: s.doc, copy: true, allow_duplicate: true, account_override: '6540', vat_treatment: 'standard_25' }
    const first = await stage(s, args)
    const other = await stage(s, { ...args, transaction_id: second })
    if (!first.operation_id || !other.operation_id) throw new Error(`nothing staged: ${JSON.stringify([first, other]).slice(0, 800)}`)
    expect((await approve(s, other.operation_id)).status).toBe('committed')

    // What a booking that fails after the pin leaves: the copy on the unbooked row, the proposal still waiting.
    const ctx = { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log: createLogger('pg-real') }
    const pinned = await attachDocumentToTransaction(ctx as never, s.tx, s.doc, { copy: true })
    if (!pinned.ok || pinned.dryRun) throw new Error(`not pinned: ${JSON.stringify(pinned)}`)
    const copy = pinned.data.document_id
    expect(copy).not.toBe(s.doc)

    expect((await approve(s, first.operation_id)).status).toBe('committed')

    const { rows: [row] } = await getPool().query(
      `SELECT t.document_id::text, d.journal_entry_id = t.journal_entry_id AS underlag_of_its_own
         FROM public.transactions t JOIN public.document_attachments d ON d.id = t.document_id
        WHERE t.id = $1`,
      [s.tx],
    )
    expect(row).toEqual({ document_id: copy, underlag_of_its_own: true })
    // The retry made no second copy.
    const { rows: [count] } = await getPool().query(`SELECT count(*)::int AS n FROM public.document_attachments WHERE company_id = $1`, [s.companyId])
    expect(count).toEqual({ n: 2 })
  })

  it('never takes a row\'s copy back from the unbooked row it was moved to', async () => {
    const s = await seed()
    const { rows: [{ cash }] } = await getPool().query(`SELECT cash_account_id::text AS cash FROM public.transactions WHERE id = $1`, [s.tx])
    const row = (description: string) => insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -125, date: DATE, description, cashAccountId: cash })
    const holder = await row('CLOUDHOST DEL 2')
    const movedTo = await row('CLOUDHOST DEL 3')
    const ctx = { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log: createLogger('pg-real') } as never
    const args = { document_id: s.doc, copy: true, allow_duplicate: true, account_override: '6540', vat_treatment: 'standard_25' }
    // Staged while the copy does not exist yet; the copy is then made here and moved by hand.
    expect((await attachDocumentToTransaction(ctx, holder, s.doc)).ok).toBe(true)
    const staged = await stage(s, args)
    if (!staged.operation_id) throw new Error(`nothing staged: ${JSON.stringify(staged).slice(0, 800)}`)
    const pinned = await attachDocumentToTransaction(ctx, s.tx, s.doc, { copy: true })
    if (!pinned.ok || pinned.dryRun) throw new Error(`not pinned: ${JSON.stringify(pinned)}`)
    expect((await attachDocumentToTransaction(ctx, movedTo, pinned.data.document_id)).ok).toBe(true)

    // Neither the waiting proposal nor a new one empties the other row.
    expect((await approve(s, staged.operation_id)).status).not.toBe('committed')
    await expect(stage(s, args)).rejects.toThrow(/was moved to another unbooked transaction/)
    const { rows } = await getPool().query(
      `SELECT id::text, document_id::text, journal_entry_id FROM public.transactions WHERE id = ANY($1::uuid[])`,
      [[s.tx, movedTo]],
    )
    expect(rows).toHaveLength(2)
    expect(rows).toContainEqual({ id: s.tx, document_id: null, journal_entry_id: null })
    expect(rows).toContainEqual({ id: movedTo, document_id: pinned.data.document_id, journal_entry_id: null })
  })

  it('refuses at staging a document that is already another verifikat\'s underlag', async () => {
    const s = await seed()
    const other = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      // Another purchase: not the row's amount or day, so no duplicate guard.
      entryDate: '2026-02-03',
      lines: [
        { accountNumber: '6540', debitAmount: 480, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 480 },
      ],
    })
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $1 WHERE id = $2`, [other, s.doc])

    await expect(stage(s, { document_id: s.doc, account_override: '6540', vat_treatment: 'standard_25' })).rejects.toMatchObject({
      code: 'DOC_ATTACH_OTHER_VERIFIKAT',
    })
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.pending_operations WHERE company_id = $1`, [s.companyId])
    expect(rows[0]).toEqual({ n: 0 })
  })
})
