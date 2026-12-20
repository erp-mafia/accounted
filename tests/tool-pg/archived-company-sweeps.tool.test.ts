/**
 * The scheduled jobs that start something new for a company, run over a real
 * PostgREST and Postgres with one live and one archived (deleted) company in
 * the same state: every job does its work for the live one and does not touch
 * the archived one. The filter is an inner join written as a select string
 * (lib/company/live-company.ts), which only PostgREST can judge.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * What the jobs handed to the step that does the work, every request they
 * sent, and the steps they run for every company, archived or not.
 */
const seen = vi.hoisted(() => ({ work: [] as string[], requests: [] as string[], everyCompany: [] as string[] }))

vi.mock('@/lib/supabase/service-client', async () => {
  const { createToolPgClient } = await import('./client')
  const recording = () => createToolPgClient({ beforeRequest: async (_method, url) => void seen.requests.push(url) })
  return { createServiceRoleClient: recording }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const { createServiceRoleClient } = await import('@/lib/supabase/service-client')
  return { ...(await importOriginal<typeof import('@/lib/supabase/server')>()), createServiceClient: () => createServiceRoleClient('', '') }
})
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createServiceRoleClient } = await import('@/lib/supabase/service-client')
  return { ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()), createServiceClientNoCookies: () => createServiceRoleClient('', '') }
})
vi.mock('@/lib/auth/cron', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/cron')>()),
  verifyCronSecret: () => null,
}))
vi.mock('@/lib/extensions/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/extensions/registry')>()),
  extensionRegistry: { get: () => ({ id: 'enable-banking' }), getAll: () => [], getByCapability: () => [] },
}))

// The steps that send, book, fetch or ask the model: recorded, not run.
vi.mock('@/lib/invoices/recurring-schedule-run', () => ({
  runRecurringSchedule: async (...args: unknown[]) => {
    seen.work.push(JSON.stringify(args.filter((arg) => arg && typeof arg === 'object' && 'next_run_date' in arg)))
    throw new Error('recorded')
  },
}))
vi.mock('@/lib/bookkeeping/accruals/service', () => ({
  cancelAbandonedAccrualDrafts: async () => {
    seen.everyCompany.push('abandoned drafts')
    return { cancelled: 0, failed: 0, locked: 0 }
  },
  postDueInstallments: async (_supabase: unknown, companyId: string) => {
    seen.work.push(companyId)
    return { posted: 0, failed: 0, skipped: 0, errors: [] }
  },
}))
vi.mock('@/lib/pos-sales/connect-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pos-sales/connect-client')>()),
  isPosConnectConfigured: () => true,
}))
vi.mock('@/lib/pos-sales/sync', () => ({
  syncPosConnection: async (_supabase: unknown, id: string) => {
    seen.work.push(id)
    return { status: 'ok', fetched: [] }
  },
}))
vi.mock('@/lib/spend/connect-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/spend/connect-client')>()),
  isSpendConnectConfigured: () => true,
}))
vi.mock('@/lib/spend/service', () => ({
  retryOwedSpendRevocations: async () => {
    seen.everyCompany.push('owed revocations')
    return { revoked: 0, failed: 0 }
  },
}))
vi.mock('@/lib/spend/sync', () => ({
  syncSpendConnection: async (_supabase: unknown, id: string) => {
    seen.work.push(id)
    return { status: 'ok', received: 0, rejected: 0 }
  },
}))
vi.mock('@/lib/documents/classify/classify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/classify/classify')>()),
  classifyUnclassifiedDocuments: async (_supabase: unknown, companyId: string) => {
    seen.work.push(companyId)
    return { processed: 0, classified: 0, held: 0, skipped: 0, errors: 0, deferred: 0 }
  },
}))
vi.mock('@/extensions/general/enable-banking/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/enable-banking/lib/api-client')>()),
  probeSessionHealth: async (sessionId: string) => {
    seen.work.push(sessionId)
    return 'unknown'
  },
}))
// The retry gets past "no AI here" to its work list; without the ai capability no document is read.
vi.mock('@/lib/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai')>()),
  getAiStatus: () => ({ configured: true }),
}))

import { GET as recurringInvoices } from '@/app/api/invoices/recurring/cron/route'
import { GET as accruals } from '@/app/api/bookkeeping/accruals/post-due/cron/route'
import { GET as posSales } from '@/app/api/pos-sales/cron/route'
import { GET as spend } from '@/app/api/spend/cron/route'
import { GET as classify } from '@/app/api/documents/classify/cron/route'
import { GET as bankSessionProbe } from '@/app/api/extensions/enable-banking/health-probe/cron/route'
import { retryProviderUnavailableReadings } from '@/extensions/general/invoice-inbox/lib/provider-retry'
import { runLadderCron } from '@/lib/collections/autopilot'
import { liveCompanyIds } from '@/lib/company/live-company'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { findReceivingConnection, listPendingSenderConnections, listReceivingConnections } from '@/lib/digital-mailboxes/connections'
import { requeueStaleVerdicts } from '@/lib/documents/classify/stale'
import { runAttestFollowUps, runAttestRequestRound } from '@/lib/supplier-invoices/attest-mail-run'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { backfillMissingTaxDeadlines } from '@/lib/tax/deadline-generator'

interface Seeded {
  userId: string
  companyId: string
  /** Every row the test gave the company: a job that works on the company names one of them. */
  ids: string[]
}

let live: Seeded
let archived: Seeded

const sql = (text: string, values: unknown[]) => getPool().query(text, values)
const request = () => new Request('http://localhost/cron')
const service = () => createServiceRoleClient('', '')

/** The same row for both companies, the archived one first: oldest, so first in every ordered batch. */
async function forBoth(seed: (company: Seeded) => Promise<string | void>): Promise<void> {
  for (const company of [archived, live]) {
    const id = await seed(company)
    if (id) company.ids.push(id)
  }
}

function touched(company: Seeded): boolean {
  return [...seen.work, ...seen.requests].some((entry) => [company.companyId, ...company.ids].some((id) => entry.includes(id)))
}

async function seedSupplierInvoice(company: Seeded): Promise<string> {
  const supplierId = randomUUID()
  await sql(`INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Leverantören AB')`, [supplierId, company.userId, company.companyId])
  const id = randomUUID()
  await sql(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, subtotal, vat_amount, total)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-01-15', '2026-02-14', 12000, 3000, 15000)`,
    [id, company.userId, company.companyId, supplierId, `F-${id.slice(0, 8)}`],
  )
  return id
}

async function seedDocument(company: Seeded, columns: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID()
  const row: Record<string, unknown> = {
    id,
    user_id: company.userId,
    company_id: company.companyId,
    storage_path: `test/${id}.pdf`,
    file_name: 'underlag.pdf',
    mime_type: 'application/pdf',
    sha256_hash: id.replace(/-/g, '').repeat(2),
    ...columns,
  }
  const names = Object.keys(row)
  await sql(`INSERT INTO public.document_attachments (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))
  return id
}

beforeEach(async () => {
  // The cron wrapper refuses to run without them; the client above ignores them.
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-fixture-not-a-real-key')
  seen.everyCompany.length = 0
  archived = { ...(await seedCompany()), ids: [] }
  live = { ...(await seedCompany()), ids: [] }
})

afterEach(() => vi.unstubAllEnvs())

/** Archive the one company, run the job, and see which of the two it worked on. */
async function run(job: () => Promise<unknown>): Promise<void> {
  await sql('UPDATE public.companies SET archived_at = now() WHERE id = $1', [archived.companyId])
  seen.work.length = 0
  seen.requests.length = 0
  await job()
  expect(touched(live)).toBe(true)
  expect(touched(archived)).toBe(false)
}

describe('a scheduled job starts nothing new for an archived company', () => {
  it('recurring invoices', async () => {
    await forBoth(async ({ companyId, userId }) => {
      const customerId = randomUUID()
      await sql(`INSERT INTO public.customers (id, company_id, user_id, name) VALUES ($1, $2, $3, 'Kunden AB')`, [customerId, companyId, userId])
      const { rows } = await sql(
        `INSERT INTO public.recurring_invoice_schedules (company_id, user_id, customer_id, name, day_of_month, next_run_date, send_hour)
         VALUES ($1, $2, $3, 'Månadsavgift', 1, $4, 0) RETURNING id`,
        [companyId, userId, customerId, todayIsoStockholm()],
      )
      return rows[0].id
    })
    await run(() => recurringInvoices(request()))
  })

  it('accrual postings', async () => {
    await forBoth(async (company) => {
      const scheduleId = randomUUID()
      await sql(
        `INSERT INTO public.accrual_schedules
           (id, user_id, company_id, direction, supplier_invoice_id, balance_account, target_account, total_amount, period_start, period_end, months)
         VALUES ($1, $2, $3, 'expense', $4, '1730', '6310', 12000, '2026-01-01', '2026-12-31', 12)`,
        [scheduleId, company.userId, company.companyId, await seedSupplierInvoice(company)],
      )
      await sql(
        `INSERT INTO public.accrual_schedule_installments (user_id, company_id, schedule_id, period_month, amount, status)
         VALUES ($1, $2, $3, '2026-03-01', 1000, 'pending')`,
        [company.userId, company.companyId, scheduleId],
      )
    })
    await run(() => accruals(request()))
    expect(seen.everyCompany).toEqual(['abandoned drafts'])
  })

  it('till sales', async () => {
    await forBoth(async ({ companyId }) => {
      const { rows } = await sql(
        `INSERT INTO public.pos_connections (company_id, provider, provider_name, venue_ref, venue_name, connection_handle, sync_from, next_run_at)
         VALUES ($1, 'heynow', 'Heynow', $2, 'Restaurangen', $3, '2026-01-01', '2026-01-02') RETURNING id`,
        [companyId, randomUUID(), `pos_${randomUUID()}${randomUUID()}`.replace(/-/g, '')],
      )
      return rows[0].id
    })
    await run(() => posSales(request()))
  })

  it('card expenses', async () => {
    await forBoth(async ({ companyId }) => {
      const { rows } = await sql(
        `INSERT INTO public.spend_connections (company_id, provider, provider_name, mode, connection_handle, status, next_run_at)
         VALUES ($1, 'pleo', 'Pleo', 'oauth', $2, 'active', '2026-01-02') RETURNING id`,
        [companyId, `spend_${randomUUID()}${randomUUID()}`.replace(/-/g, '')],
      )
      return rows[0].id
    })
    await run(() => spend(request()))
    expect(seen.everyCompany).toEqual(['owed revocations'])
  })

  it('bank session probe', async () => {
    await forBoth(async ({ companyId, userId }) => {
      const sessionId = randomUUID()
      await sql(
        `INSERT INTO public.bank_connections (user_id, company_id, provider, bank_name, status, session_id)
         VALUES ($1, $2, 'seb-se', 'Banken', 'active', $3)`,
        [userId, companyId, sessionId],
      )
      return sessionId
    })
    await run(() => bankSessionProbe(request()))
  })

  it('document types, and verdicts an older rule made', async () => {
    await forBoth((company) => seedDocument(company, { pages_read_at: new Date().toISOString(), page_count: 1 }))
    await run(() => classify(request()))

    await forBoth(async (company) => {
      const id = await seedDocument(company, { pages_read_at: new Date().toISOString(), page_count: 1 })
      await sql(
        `INSERT INTO public.document_classifications (company_id, document_id, doc_type, confidence, relevance, decided_by, rules_version, created_at)
         VALUES ($1, $2, 'customer_invoice', 0.9, 'relevant', 'model', 'older', '2026-01-01')`,
        [company.companyId, id],
      )
      return id
    })
    await run(() => requeueStaleVerdicts(service(), 25))
  })

  it('the daily collection batch', async () => {
    await forBoth(async ({ companyId, userId }) => {
      await sql(
        `INSERT INTO public.collection_connections
           (company_id, user_id, route, provider_ref, display_name, state, catalogue_terms_version, consented_by, consented_at, activated_at, ladder_mode, ladder_enabled_by, ladder_enabled_at)
         VALUES ($1, $2, 'connect', 'acme-inkasso', 'Acme Inkasso', 'active', 'v1', $2, now(), now(), 'staged', $2, now())`,
        [companyId, userId],
      )
    })
    await run(() =>
      runLadderCron({
        db: service(),
        env: { enabled: true, ladderEnabled: true, pilot: '*', deliveryEnabled: false, fakeAdapterRequested: false },
        loadFacts: async (_db, companyId) => {
          seen.work.push(companyId)
          throw new Error('recorded')
        },
      }),
    )
  })

  it('attest mails: the request round, an unsent mail and the follow-ups', async () => {
    await forBoth(async (company) => {
      const asked = await seedSupplierInvoice(company)
      await sql(`INSERT INTO public.supplier_invoice_attest_mail_state (supplier_invoice_id, company_id, queued_at) VALUES ($1, $2, '2026-01-16')`, [asked, company.companyId])
      return asked
    })
    await run(() => runAttestRequestRound(service()))

    await sql('DELETE FROM public.supplier_invoice_attest_mail_state WHERE company_id = ANY($1::uuid[])', [[live.companyId, archived.companyId]])
    await forBoth(async (company) => {
      await sql(
        `INSERT INTO public.supplier_invoice_attest_batches (company_id, attester_user_id, kind, invoice_ids, token_hash)
         VALUES ($1, $2, 'request', $3::uuid[], $4)`,
        [company.companyId, company.userId, [await seedSupplierInvoice(company)], randomUUID().replace(/-/g, '').repeat(2)],
      )
    })
    await run(() => runAttestRequestRound(service()))

    await forBoth(async (company) => {
      await sql(
        `INSERT INTO public.supplier_invoice_attest_mail_state (supplier_invoice_id, company_id, queued_at, asked_at) VALUES ($1, $2, '2026-01-16', '2026-01-16')`,
        [await seedSupplierInvoice(company), company.companyId],
      )
    })
    await run(() => runAttestFollowUps(service()))
  })

  it('a second reading of a document the AI provider could not take', async () => {
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString()
    await forBoth(async (company) => {
      const id = await seedDocument(company, { extraction_model: 'failed:provider_unavailable', extracted_at: anHourAgo })
      await sql(`INSERT INTO public.invoice_inbox_items (user_id, company_id, status, source, document_id) VALUES ($1, $2, 'received', 'upload', $3)`, [
        company.userId,
        company.companyId,
        id,
      ])
      return id
    })
    await run(() => retryProviderUnavailableReadings(service()))
  })

  it('tax deadlines', async () => {
    await forBoth(async ({ companyId, userId }) => {
      await sql(
        `INSERT INTO public.company_settings (user_id, company_id, entity_type) VALUES ($1, $2, 'aktiebolag')
         ON CONFLICT (company_id) DO UPDATE SET entity_type = EXCLUDED.entity_type`,
        [userId, companyId],
      )
    })
    await run(() => backfillMissingTaxDeadlines(service()))
  })

  it('digital mailboxes: the sweep, a webhook for the account and a waiting sender request', async () => {
    const accounts = new Map<string, string>()
    await forBoth(async ({ companyId }) => {
      const account = `ck-${randomUUID()}`
      accounts.set(companyId, account)
      await sql(
        `INSERT INTO public.digital_mailbox_connections (company_id, provider, receive_state, account_ref, provider_meta)
         VALUES ($1, 'kivra', 'active', $2, '{"sender_request": {"ref": "r", "status": "pending"}}')`,
        [companyId, account],
      )
    })
    const record = (rows: Array<{ company_id: string } | null>) => seen.work.push(...rows.map((row) => row?.company_id ?? ''))
    await run(async () => record(await listReceivingConnections(service())))
    await run(async () => record(await listPendingSenderConnections(service())))
    for (const company of [live, archived]) {
      const found = await findReceivingConnection(service(), 'kivra', { accountRef: accounts.get(company.companyId) })
      expect(found?.company_id ?? null).toBe(company === live ? company.companyId : null)
    }
  })

  it('a rollout list that names both', async () => {
    await sql('UPDATE public.companies SET archived_at = now() WHERE id = $1', [archived.companyId])
    expect(await liveCompanyIds(service(), [archived.companyId, live.companyId, 'not-a-company', live.companyId])).toEqual(new Set([live.companyId]))
  })

  it('and goes on for a company taken back from the archive', async () => {
    await sql('UPDATE public.companies SET archived_at = now() WHERE id = $1', [archived.companyId])
    await sql('UPDATE public.companies SET archived_at = NULL WHERE id = $1', [archived.companyId])
    expect(await liveCompanyIds(service(), [archived.companyId])).toEqual(new Set([archived.companyId]))
  })
})
