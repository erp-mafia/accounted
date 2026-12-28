import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getClient, getPool } from './setup'

/**
 * A sales invoice an earlier import stored as a draft, and that the provider
 * says went out, stops being a draft when a later register job finds it again:
 * commit_provider_migration_records (current definition: 20261229041723) gives
 * it the status, the payment columns and the öresavrundning the import writes for a new row. One
 * the provider still calls a draft, one that is no longer the provider's
 * invoice (number, dates, customer, VAT), and one with a deduction or a payment here
 * stays a draft; nothing is booked and no payment row is made. An invoice the
 * import left part paid follows the provider when more is paid there, and a
 * payment registered here at the same moment is never written over.
 */
it('issues a stored draft the provider reports issued, and only that', async () => {
  const client = await getClient()
  try {
    const sql = readFileSync(
      fileURLToPath(new URL('./sql/provider-migration-draft-issued-since.sql', import.meta.url)),
      'utf8',
    )
    await expect(client.query(sql)).resolves.toBeDefined()
  } finally {
    // A lost connection fails the rollback too: drop the client, and let the
    // error that broke it be the one reported.
    const rolledBack = await client.query('ROLLBACK').then(() => true, () => false)
    client.release(!rolledBack)
  }
})

/** Poll until the backend waits on a lock, so the order of the two sessions is certain. */
async function waitUntilBlockedOnLock(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid])
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Backend ${pid} never waited on a lock`)
}

it('keeps a payment registered here while the job waits for the invoice', async () => {
  const { userId, companyId } = await seedCompany()
  const [customerId, invoiceId, consentId, workerId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const pool = getPool()
  await pool.query(
    `INSERT INTO customers(id,company_id,user_id,name,customer_type,org_number)
     VALUES($1,$2,$3,'Kund AB','swedish_business','5560000013')`, [customerId, companyId, userId])
  await pool.query(
    `INSERT INTO invoices(id,company_id,user_id,customer_id,document_type,invoice_number,invoice_date,due_date,currency,
       subtotal,subtotal_sek,vat_amount,vat_amount_sek,total,total_sek,vat_treatment,vat_rate,status,paid_amount,remaining_amount)
     VALUES($1,$2,$3,$4,'invoice','7001','2026-08-14','2026-09-13','SEK',1000,1000,250,250,1250,1250,'standard_25',25,
       'partially_paid',500,750)`, [invoiceId, companyId, userId, customerId])
  await pool.query(
    `INSERT INTO provider_consents(id,company_id,name,provider,org_number,status)
     VALUES($1,$2,'Two sessions','fortnox','556000-0005',1)`, [consentId, companyId])
  await pool.query(
    `INSERT INTO provider_consent_tokens(consent_id,provider,access_token) VALUES($1,'fortnox','not-a-real-token')`, [consentId])
  await pool.query(
    `INSERT INTO sie_imports(company_id,user_id,filename,file_hash,sie_type,status)
     VALUES($1,$2,'test.se',$3,4,'completed')`, [companyId, userId, `two-sessions-${companyId}`])
  await pool.query(
    `INSERT INTO migration_source_records(company_id,user_id,provider,account_key,resource,source_id,target_id)
     VALUES($1,$2,'fortnox','5560000005','salesInvoices','7001',$3),($1,$2,'fortnox','5560000005','customers','cust-1',$4)`,
    [companyId, userId, invoiceId, customerId])
  // The earlier job, whose receipt says the import wrote the part payment.
  const { rows: [earlier] } = await pool.query<{ id: string }>(
    `INSERT INTO migration_jobs(company_id,user_id,consent_id,provider,account_key,resources,state,phase)
     VALUES($1,$2,$3,'fortnox','5560000005',ARRAY['salesInvoices'],'completed','completed') RETURNING id`,
    [companyId, userId, consentId])
  await pool.query(
    `INSERT INTO migration_job_chunks(job_id,company_id,resource,source_id,resource_order,payload,payload_hash,state,target_id,receipt)
     VALUES($1,$2,'salesInvoices','7001',1,'c','h','linked',$3,'{"imported":true}')`, [earlier.id, companyId, invoiceId])

  const importer = await getClient()
  const payer = await getClient()
  try {
    await importer.query(`SELECT set_config('request.jwt.claims','{"role":"service_role"}',false),
      set_config('request.jwt.claim.role','service_role',false)`)
    await importer.query('SET ROLE service_role')
    const { rows: [created] } = await importer.query<{ id: string }>(
      `SELECT id FROM create_provider_migration_job($1,$2,$3,ARRAY['salesInvoices'],NULL)`, [companyId, userId, consentId])
    const { rows: [job] } = await importer.query<{ id: string; attempt: number }>(
      'SELECT id, attempt FROM claim_provider_migration_job($1,$2)', [workerId, created.id])
    await importer.query(
      `SELECT save_provider_migration_page($1,$2,$3,'salesInvoices',1,'[{"source_id":"7001","payload":"c","payload_hash":"h"}]',NULL)`,
      [job.id, workerId, job.attempt])
    const { rows: [chunk] } = await importer.query<{ id: string }>(
      'SELECT id FROM migration_job_chunks WHERE job_id=$1', [job.id])
    const { rows: [backend] } = await importer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')

    await payer.query('BEGIN')
    await payer.query('UPDATE invoices SET paid_amount=600,remaining_amount=650 WHERE id=$1', [invoiceId])
    await payer.query(
      `INSERT INTO invoice_payments(user_id,company_id,invoice_id,payment_date,amount,currency)
       VALUES($1,$2,$3,'2026-10-01',100,'SEK')`, [userId, companyId, invoiceId])
    // A record without rows: nothing else in the function takes the invoice.
    const committed = importer.query('SELECT commit_provider_migration_records($1,$2,$3,$4)', [job.id, workerId, job.attempt,
      JSON.stringify([{
        id: chunk.id, party_source_id: 'cust-1', party: { name: 'Kund AB', org_number: '5560000013' }, items: [],
        row: { document_type: 'invoice', invoice_number: '7001', invoice_date: '2026-08-14', due_date: '2026-09-13',
          currency: 'SEK', total: 1250, status: 'paid', paid_amount: 1250, remaining_amount: 0, paid_at: null },
        link: { kind: 'customer', invoiceDate: '2026-08-14', totalSek: 1250 },
      }])])
    await waitUntilBlockedOnLock(backend.pid)
    await payer.query('COMMIT')
    await committed

    const { rows } = await pool.query(
      `SELECT i.status, i.paid_amount::float AS paid, i.remaining_amount::float AS remaining, c.state
         FROM invoices i, migration_job_chunks c WHERE i.id=$1 AND c.id=$2`, [invoiceId, chunk.id])
    expect(rows).toEqual([{ status: 'partially_paid', paid: 600, remaining: 650, state: 'imported' }])
  } finally {
    // The role and an open transaction must not follow a client into the pool.
    importer.release(true)
    payer.release(true)
  }
})
