/**
 * The stop at the signed documents included once (lib/usage/gate.ts), over a
 * real PostgREST: a request out for signature holds a place beside the
 * completed ones, while one past its expiry (still open in the table), a
 * declined or a cancelled one, and an annual report's hold none. The filters
 * on status, expires_at and annual_report_version_id are PostgREST's grammar
 * against the real table, which no mock vouches for.
 */
import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { currentUsagePeriod } from '@/lib/payments/usage'
import { countCompanyUsage, countCompanyWaitingUsage } from '@/lib/usage/counters'
import { usageGateRefusal } from '@/lib/usage/gate'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const env = { USAGE_BILLING_KINDS: 'signing' }
const sha = (seed: string) => createHash('sha256').update(seed).digest('hex')

type Seeded = Awaited<ReturnType<typeof seedCompany>>

/** A company with its own active subscription: above what is included it is told where to open more. */
async function subscribedCompany(): Promise<Seeded> {
  const owner = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_subscriptions (company_id, stripe_customer_id, stripe_subscription_id, status)
     VALUES ($1, $2, $3, 'active')`,
    [owner.companyId, `cus_${randomUUID()}`, `sub_${randomUUID()}`],
  )
  return owner
}

async function annualReportVersion(owner: Seeded): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.annual_report_versions
       (company_id, fiscal_period_id, user_id, version_number, schema_version, framework, report_data, content_hash)
     VALUES ($1, $2, $3, 1, '1', 'k2', '{}', $4) RETURNING id`,
    [owner.companyId, owner.fiscalPeriodId, owner.userId, sha(`report-${randomUUID()}`)],
  )
  return rows[0]!.id
}

/**
 * out: open, sent today for 14 days. expired: open, sent 20 days ago for 14
 * days and never closed (expiry is read, not written). The rest are closed today.
 */
type RequestState = 'out' | 'expired' | 'completed' | 'declined' | 'cancelled'

async function signingRequest(owner: Seeded, state: RequestState, annualReportVersionId: string | null = null): Promise<void> {
  const documentId = randomUUID()
  const hash = sha(`pdf-${documentId}`)
  await getPool().query(
    `INSERT INTO public.document_attachments (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $3, 'avtal.pdf', 'application/pdf', 2048, $4, $5, 'file_upload')`,
    [documentId, owner.userId, owner.companyId, `documents/${owner.companyId}/${documentId}.pdf`, hash],
  )
  const status = state === 'out' || state === 'expired' ? 'open' : state
  await getPool().query(
    `INSERT INTO public.signing_requests
       (company_id, created_by, created_via, document_id, document_sha256, title, annual_report_version_id,
        status, created_at, expires_at, completed_at, declined_at, cancelled_at)
     VALUES ($1, $2, 'app', $3, $4, 'Avtal', $5, $6::text,
             now() - make_interval(days => $7::int), now() - make_interval(days => $7::int) + interval '14 days',
             CASE WHEN $6::text = 'completed' THEN now() END,
             CASE WHEN $6::text = 'declined' THEN now() END,
             CASE WHEN $6::text = 'cancelled' THEN now() END)`,
    [owner.companyId, owner.userId, documentId, hash, annualReportVersionId, status, state === 'expired' ? 20 : 0],
  )
}

describe('the signed documents included once, over a real PostgREST', () => {
  it('stops the fourth request while three are out for signature and none is signed', async () => {
    const owner = await subscribedCompany()
    for (let i = 0; i < 3; i++) await signingRequest(owner, 'out')

    expect(await countCompanyWaitingUsage(supabase, owner.companyId, 'signing')).toBe(3)
    expect(await usageGateRefusal(supabase, owner.companyId, 'signing', { env })).toMatchObject({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'signing', used: 0, waiting: 3, included: 3, requested: 1, unit_price_ore: 1000 },
    })
  })

  it('holds no place for a request past its expiry, declined or cancelled, nor for an annual report', async () => {
    const owner = await subscribedCompany()
    await signingRequest(owner, 'out')
    await signingRequest(owner, 'out')
    await signingRequest(owner, 'expired')
    await signingRequest(owner, 'declined')
    await signingRequest(owner, 'cancelled')
    await signingRequest(owner, 'out', await annualReportVersion(owner))

    expect(await countCompanyWaitingUsage(supabase, owner.companyId, 'signing')).toBe(2)
    expect(await usageGateRefusal(supabase, owner.companyId, 'signing', { env })).toBeNull()
  })

  it('counts signed and waiting together, while the statement counts only the signed', async () => {
    const owner = await subscribedCompany()
    await signingRequest(owner, 'completed')
    await signingRequest(owner, 'out')
    await signingRequest(owner, 'out')

    expect(await usageGateRefusal(supabase, owner.companyId, 'signing', { env })).toMatchObject({
      code: 'USAGE_LIMIT_REACHED',
      details: { used: 1, waiting: 2, included: 3 },
    })
    expect(await countCompanyUsage(supabase, owner.companyId, 'signing', currentUsagePeriod())).toBe(1)
  })
})
