import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getPool } from './setup'

/**
 * decide_provider_migration_record (20261219150000): taking the source's version of a reviewed
 * record rewrites only what is still open. An issued sales invoice and a settled supplier invoice
 * keep their values; a draft and an open supplier invoice follow the source.
 */
async function seedReview(resource: 'salesInvoices' | 'supplierInvoices', status: string) {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  const consentId = randomUUID()
  await pool.query(
    `INSERT INTO provider_consents(id,company_id,name,provider,org_number,status)
     VALUES($1,$2,'Review','bokio','556000-0005',1)`, [consentId, companyId])
  let targetId: string
  if (resource === 'salesInvoices') {
    const customerId = randomUUID()
    targetId = randomUUID()
    await pool.query(
      `INSERT INTO customers(id,company_id,user_id,name,customer_type,org_number)
       VALUES($1,$2,$3,'Kund AB','swedish_business','5560000013')`, [customerId, companyId, userId])
    await pool.query(
      `INSERT INTO invoices(id,company_id,user_id,customer_id,document_type,invoice_number,invoice_date,due_date,currency,
         subtotal,subtotal_sek,vat_amount,vat_amount_sek,total,total_sek,vat_treatment,vat_rate,status,paid_amount,remaining_amount)
       VALUES($1,$2,$3,$4,'invoice','7001','2026-08-14','2026-09-13','SEK',1000,1000,250,250,1250,1250,'standard_25',25,
         $5,0,1250)`, [targetId, companyId, userId, customerId, status])
  } else {
    const supplierId = randomUUID()
    targetId = randomUUID()
    await pool.query(
      `INSERT INTO suppliers(id,user_id,company_id,name,supplier_type,country,default_payment_terms,default_currency)
       VALUES($1,$2,$3,'Leverantör AB','swedish_business','SE',30,'SEK')`, [supplierId, userId, companyId])
    const paid = status === 'paid' ? 1250 : 0
    await pool.query(
      `INSERT INTO supplier_invoices(id,user_id,company_id,supplier_id,arrival_number,supplier_invoice_number,
         invoice_date,due_date,received_date,status,currency,subtotal,vat_amount,total,paid_amount,remaining_amount,
         vat_treatment,reverse_charge,is_credit_note)
       VALUES($1,$2,$3,$4,1,'LF-1','2026-08-14','2026-09-13','2026-08-14',$5,'SEK',1000,250,1250,$6,$7,
         'standard_25',false,false)`, [targetId, userId, companyId, supplierId, status, paid, 1250 - paid])
  }
  const { rows: [job] } = await pool.query<{ id: string }>(
    `INSERT INTO migration_jobs(company_id,user_id,consent_id,provider,account_key,resources,state,phase)
     VALUES($1,$2,$3,'bokio','5560000005',ARRAY[$4],'needs_attention','completed') RETURNING id`,
    [companyId, userId, consentId, resource])
  const { rows: [chunk] } = await pool.query<{ id: string }>(
    `INSERT INTO migration_job_chunks(job_id,company_id,resource,source_id,resource_order,payload,payload_hash,state,
       target_id,receipt,error_code,error_phase,source_hash)
     VALUES($1,$2,$3,'7001',1,'c','h','needs_attention',$4,'{}','MIGRATION_SOURCE_CHANGED','import','new-hash')
     RETURNING id`, [job.id, companyId, resource, targetId])
  const table = resource === 'salesInvoices' ? 'invoices' : 'supplier_invoices'
  const { rows: [row] } = await pool.query<{ updated_at: string }>(`SELECT updated_at::text AS updated_at FROM ${table} WHERE id=$1`, [targetId])
  return { userId, companyId, jobId: job.id, chunkId: chunk.id, targetId, table, updatedAt: row.updated_at }
}

async function takeSource(seeded: Awaited<ReturnType<typeof seedReview>>, values: Record<string, unknown>) {
  return getPool().query(
    `SELECT public.decide_provider_migration_record($1,$2,$3,$4,'source',$5::jsonb,NULL,$6) AS result`,
    [seeded.jobId, seeded.chunkId, seeded.companyId, seeded.userId, JSON.stringify(values), seeded.updatedAt])
}

describe('decide_provider_migration_record: the source version rewrites only what is still open', () => {
  it.each([
    ['an issued sales invoice', 'salesInvoices', 'sent'],
    ['a paid sales invoice', 'salesInvoices', 'paid'],
    ['a paid supplier invoice', 'supplierInvoices', 'paid'],
    ['a credited supplier invoice', 'supplierInvoices', 'credited'],
  ] as const)('keeps %s, and still takes its notes', async (_name, resource, status) => {
    const seeded = await seedReview(resource, status)
    await expect(takeSource(seeded, { total: 999 })).rejects.toMatchObject({ message: 'MIGRATION_REVIEW_BOOKED_CONFLICT' })
    const { rows: [row] } = await getPool().query(`SELECT total FROM ${seeded.table} WHERE id=$1`, [seeded.targetId])
    expect(Number(row.total)).toBe(1250)
    await expect(takeSource(seeded, { notes: 'Från Bokio' })).resolves.toBeDefined()
  })

  it.each([
    ['a draft sales invoice', 'salesInvoices', 'draft'],
    ['an open supplier invoice', 'supplierInvoices', 'registered'],
  ] as const)('rewrites %s', async (_name, resource, status) => {
    const seeded = await seedReview(resource, status)
    await takeSource(seeded, { total: 999 })
    const { rows: [row] } = await getPool().query(`SELECT total FROM ${seeded.table} WHERE id=$1`, [seeded.targetId])
    expect(Number(row.total)).toBe(999)
  })
})
