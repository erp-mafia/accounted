/**
 * pg-real test for 20261203161700_invoicer_records_invoice_deliveries.sql.
 *
 * authorize_invoice_delivery_service_actor decides whom the server may name
 * as the person who sends an invoice, or marks it sent, when it records the
 * delivery: reserve, capture and finalize for an email, record_manual for
 * mark-sent. The invoicing-only role may do both (src/lib/auth/invoicer-role.ts),
 * so it is admitted for its own company. What must hold:
 *   - owner, admin, member and invoicer record a delivery of their company;
 *   - a viewer records none, and nobody records one for a company they are
 *     not a member of, an invoicer of another company included;
 *   - the invoicer reads back what it recorded as any sender does: the masked
 *     history on its own session, its own exact payload, and the history the
 *     archived PDF route reads for it;
 *   - the check stays service-only, with its definer settings and grants.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

type Role = 'owner' | 'admin' | 'member' | 'viewer' | 'invoicer'

const RESERVE = `SELECT public.reserve_invoice_delivery($1, $2, $3)::text AS id`
const MARK_SENT = `SELECT public.record_manual_invoice_delivery($1, $2, $3) AS delivery`
const NOT_A_SENDER = /invoice delivery actor is not a writable company member/
const SHA256 = 'c'.repeat(64)

interface Seed {
  companyId: string
  users: Record<Role, string>
  draftInvoiceId: string
  sentInvoiceId: string
  documentId: string
  other: { companyId: string; owner: string; invoicer: string }
}

let seed: Seed

async function insertInvoice(userId: string, companyId: string, status: 'draft' | 'sent'): Promise<string> {
  const customerId = randomUUID()
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name)
     VALUES ($1, $2, $3, 'Delivery Actor Customer')`,
    [customerId, userId, companyId],
  )
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number,
        invoice_date, due_date, currency, subtotal, vat_amount, total,
        vat_treatment, vat_rate, moms_ruta, status)
     VALUES ($1, $2, $3, $4, $5,
             '2026-12-01', '2026-12-31', 'SEK', 1000, 250, 1250,
             'standard_25', 25, '10', $6)`,
    [invoiceId, userId, companyId, customerId, status === 'sent' ? `F-${randomUUID().slice(0, 8)}` : null, status],
  )
  return invoiceId
}

async function insertDocument(userId: string, companyId: string): Promise<string> {
  const documentId = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, storage_path, file_name, file_size_bytes, mime_type, sha256_hash)
     VALUES ($1, $2, $3, $4, 'Faktura.pdf', 2048, 'application/pdf', $5)`,
    [documentId, userId, companyId, `documents/${companyId}/${documentId}.pdf`, SHA256],
  )
  return documentId
}

/** record_manual_invoice_delivery on the service role, as mark-sent calls it. */
async function markSent(companyId: string, invoiceId: string, actor: string): Promise<{ user_id: string; channel: string; status: string }> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ delivery: { user_id: string; channel: string; status: string } }>(
      MARK_SENT,
      [companyId, invoiceId, actor],
    )
    return rows[0].delivery
  })
}

beforeAll(async () => {
  const { userId: owner, companyId } = await seedCompany()
  const users: Record<Role, string> = {
    owner,
    admin: await insertAuthUser(),
    member: await insertAuthUser(),
    viewer: await insertAuthUser(),
    invoicer: await insertAuthUser(),
  }
  for (const role of ['admin', 'member', 'viewer', 'invoicer'] as const) {
    await insertCompanyMember({ companyId, userId: users[role], role })
  }
  await setActiveCompany(users.invoicer, companyId)

  const other = await seedCompany()
  const otherInvoicer = await insertAuthUser()
  await insertCompanyMember({ companyId: other.companyId, userId: otherInvoicer, role: 'invoicer' })

  seed = {
    companyId,
    users,
    draftInvoiceId: await insertInvoice(owner, companyId, 'draft'),
    sentInvoiceId: await insertInvoice(owner, companyId, 'sent'),
    documentId: await insertDocument(owner, companyId),
    other: { companyId: other.companyId, owner: other.userId, invoicer: otherInvoicer },
  }
})

describe('invoice delivery actor: who the server may name as the sender', () => {
  it('lets the invoicing role record an email send of its own company, and read it back as its sender', async () => {
    const { companyId, draftInvoiceId, documentId } = seed
    const invoicer = seed.users.invoicer

    const deliveryId = await runAsServiceRole(async (client) => {
      const reserved = await client.query<{ id: string }>(RESERVE, [companyId, draftInvoiceId, invoicer])
      const id = reserved.rows[0].id
      // Every send issues the draft before it emails it.
      await client.query(`UPDATE public.invoices SET status = 'sent', invoice_number = 'F-1001' WHERE id = $1`, [draftInvoiceId])
      await client.query(
        `SELECT public.capture_invoice_delivery_payload(
           $1, $2, $3, $4,
           ARRAY['kund@example.com'], ARRAY[]::text[], ARRAY[]::text[],
           'saljare@example.com', 'Test AB', 'Faktura F-1001',
           'Plain text', '<p>HTML</p>', $5,
           'Faktura.pdf', 'application/pdf', $6
         )`,
        [id, companyId, draftInvoiceId, invoicer, documentId, SHA256],
      )
      await client.query(`SELECT public.finalize_invoice_delivery($1, $2, $3, 'sent', 'resend', $4, NULL)`, [
        id,
        companyId,
        invoicer,
        `provider-${randomUUID()}`,
      ])
      return id
    })

    const stored = await getPool().query(
      `SELECT user_id::text, channel, status FROM public.invoice_deliveries WHERE id = $1`,
      [deliveryId],
    )
    expect(stored.rows).toEqual([{ user_id: invoicer, channel: 'email', status: 'sent' }])

    // GET /api/invoices/[id]/deliveries on the role's own session, and the
    // exact payload the sender-only policy shows its sender.
    const read = await withUserContext(invoicer, async (client) => ({
      history: (
        await client.query(
          `SELECT id::text, status, to_addresses FROM public.list_invoice_delivery_summaries($1, $2)`,
          [companyId, draftInvoiceId],
        )
      ).rows,
      payload: (await client.query(`SELECT subject FROM public.invoice_deliveries WHERE id = $1`, [deliveryId])).rows,
    }))
    expect(read.history).toEqual([{ id: deliveryId, status: 'sent', to_addresses: ['***@example.com'] }])
    expect(read.payload).toEqual([{ subject: 'Faktura F-1001' }])

    // GET /api/invoices/[id]/archived-pdf reads the history for the role by
    // name on the company-scoped service client.
    const archived = await runAsServiceRole((client) =>
      client.query(
        `SELECT id::text, document_attachment_id::text
           FROM public.list_invoice_delivery_summaries_for_service($1, $2, $3)`,
        [companyId, invoicer, draftInvoiceId],
      ),
    )
    expect(archived.rows).toEqual([{ id: deliveryId, document_attachment_id: documentId }])
  })

  it('records a mark-sent for every role that may send: owner, admin, member and invoicer', async () => {
    for (const role of ['owner', 'admin', 'member', 'invoicer'] as const) {
      const delivery = await markSent(seed.companyId, seed.sentInvoiceId, seed.users[role])
      expect(delivery, role).toMatchObject({ user_id: seed.users[role], channel: 'manual', status: 'marked_sent' })
    }
  })

  it('refuses a viewer, for a send and for a mark-sent', async () => {
    const viewer = seed.users.viewer
    await expect(
      runAsServiceRole((client) => client.query(RESERVE, [seed.companyId, seed.draftInvoiceId, viewer])),
    ).rejects.toThrow(NOT_A_SENDER)
    await expect(markSent(seed.companyId, seed.sentInvoiceId, viewer)).rejects.toThrow(NOT_A_SENDER)
  })

  it('refuses a member of another company, an invoicer included, and keeps each company to its own invoices', async () => {
    for (const outsider of [seed.other.owner, seed.other.invoicer]) {
      await expect(
        runAsServiceRole((client) => client.query(RESERVE, [seed.companyId, seed.draftInvoiceId, outsider])),
      ).rejects.toThrow(NOT_A_SENDER)
      await expect(markSent(seed.companyId, seed.sentInvoiceId, outsider)).rejects.toThrow(NOT_A_SENDER)
    }

    // Named for its own company, the other company's invoicer passes the
    // check and is still refused this company's invoice.
    await expect(
      runAsServiceRole((client) => client.query(RESERVE, [seed.other.companyId, seed.draftInvoiceId, seed.other.invoicer])),
    ).rejects.toThrow(/invoice not found for delivery reservation/)
    await expect(markSent(seed.other.companyId, seed.sentInvoiceId, seed.other.invoicer)).rejects.toThrow(
      /invoice is not in a manually sent state/,
    )
  })

  it('stays service-only, with its definer settings and grants', async () => {
    const { rows } = await getPool().query(
      `SELECT p.prosecdef AS definer, p.provolatile AS volatility, p.proconfig AS config,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role
         FROM pg_proc p
        WHERE p.oid = 'public.authorize_invoice_delivery_service_actor(uuid, uuid)'::regprocedure`,
    )
    expect(rows).toEqual([
      {
        definer: true,
        volatility: 's',
        config: ['search_path=pg_catalog, public'],
        anon: false,
        authenticated: false,
        service_role: true,
      },
    ])

    // The role's own session reaches neither the check nor a writer.
    const invoicer = seed.users.invoicer
    await expect(
      withUserContext(invoicer, (client) =>
        client.query(`SELECT public.authorize_invoice_delivery_service_actor($1, $2)`, [seed.companyId, invoicer]),
      ),
    ).rejects.toThrow(/permission denied/)
    await expect(
      withUserContext(invoicer, (client) => client.query(MARK_SENT, [seed.companyId, seed.sentInvoiceId, invoicer])),
    ).rejects.toThrow(/permission denied/)
  })
})
