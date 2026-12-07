/**
 * 20261207090000_writer_roles_sie_uploads_counters_arrivals.sql
 *
 * A viewer reads, and the invoicing role (`invoicer`) writes only through the
 * service-role client of its invoice routes: neither writes anything through
 * its own session. Four things still took a write from such a session:
 *
 *   - the sie-files bucket admitted a viewer's upload into the company's
 *     folder (sie_files_insert read membership only);
 *   - generate_delivery_note_number drew a följesedel number for any member;
 *   - check_and_increment_inbox_quota counted an upload for any member, so a
 *     member who uploads nothing could run the company's intake quota, which
 *     the inbound mail and WhatsApp doors share, to its cap;
 *   - arrivals and arrival_outputs took a viewer's insert.
 *
 * Each now asks caller_can_write_company (owner, admin, member), the
 * predicate of the table-level writer guard. Writers and the service role
 * keep every door.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'

type Role = 'member' | 'viewer' | 'invoicer'

async function addMember(companyId: string, role: Role): Promise<string> {
  const userId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId, role })
  return userId
}

/** A company with settings (the delivery-note counter lives there) and one member of each role. */
async function seedRoles(): Promise<{ companyId: string } & Record<'owner' | Role, string>> {
  const { userId: owner, companyId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2) ON CONFLICT (company_id) DO NOTHING`,
    [owner, companyId],
  )
  return {
    companyId,
    owner,
    member: await addMember(companyId, 'member'),
    viewer: await addMember(companyId, 'viewer'),
    invoicer: await addMember(companyId, 'invoicer'),
  }
}

describe('the sie-files bucket takes uploads from the roles that may import (pg)', () => {
  // Real Supabase grants authenticated INSERT on storage.objects; a bare image may not.
  const grant = () => getPool().query(`GRANT SELECT, INSERT ON storage.objects TO authenticated`).catch(() => {})

  async function upload(client: PoolClient, companyId: string): Promise<void> {
    await client.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('sie-files', $1)`, [
      `${companyId}/sie-intake/${randomUUID()}.se`,
    ])
  }

  it("refuses a viewer's upload into the company's folder", async () => {
    await grant()
    const roles = await seedRoles()
    await expect(withUserContext(roles.viewer, (c) => upload(c, roles.companyId))).rejects.toMatchObject({
      code: '42501',
    })
  })

  it("refuses the invoicing role's upload", async () => {
    await grant()
    const roles = await seedRoles()
    await expect(withUserContext(roles.invoicer, (c) => upload(c, roles.companyId))).rejects.toMatchObject({
      code: '42501',
    })
  })

  it('still takes an owner and a member', async () => {
    await grant()
    const roles = await seedRoles()
    await withUserContext(roles.owner, (c) => upload(c, roles.companyId))
    await withUserContext(roles.member, (c) => upload(c, roles.companyId))
  })
})

describe('the delivery-note counter moves only for writers (pg)', () => {
  const DRAW = `SELECT public.generate_delivery_note_number($1) AS n`

  async function counter(companyId: string): Promise<number> {
    const { rows } = await getPool().query<{ n: number }>(
      `SELECT next_delivery_note_number AS n FROM public.company_settings WHERE company_id = $1`,
      [companyId],
    )
    return rows[0]!.n
  }

  it('refuses a viewer and the invoicing role, and the counter stays', async () => {
    const roles = await seedRoles()
    for (const userId of [roles.viewer, roles.invoicer]) {
      await expect(withUserContext(userId, (c) => c.query(DRAW, [roles.companyId]))).rejects.toMatchObject({
        code: '42501',
      })
    }
    expect(await counter(roles.companyId)).toBe(1)
  })

  it('still draws for a member and on the service path', async () => {
    const roles = await seedRoles()
    const drawn = await withUserContext(roles.member, async (c) => (await c.query<{ n: string }>(DRAW, [roles.companyId])).rows[0]!.n)
    expect(drawn).toMatch(/^FS-\d{4}001$/)
    // The invoicing role's invoice routes draw here on the service-role client.
    const service = await runAsServiceRole(async (c) => (await c.query<{ n: string }>(DRAW, [roles.companyId])).rows[0]!.n)
    expect(service).toMatch(/^FS-\d{4}001$/)
    expect(await counter(roles.companyId)).toBe(2)
  })
})

describe('the inbox quota counts only for writers (pg)', () => {
  const COUNT = `SELECT public.check_and_increment_inbox_quota($1, 30, 500) AS result`

  async function counted(companyId: string): Promise<number> {
    const { rows } = await getPool().query<{ n: string }>(
      `SELECT count(*) AS n FROM public.inbox_rate_counters WHERE company_id = $1`,
      [companyId],
    )
    return Number(rows[0]!.n)
  }

  it('refuses a viewer and the invoicing role', async () => {
    const roles = await seedRoles()
    for (const userId of [roles.viewer, roles.invoicer]) {
      await expect(withUserContext(userId, (c) => c.query(COUNT, [roles.companyId]))).rejects.toMatchObject({
        code: '42501',
      })
    }
    expect(await counted(roles.companyId)).toBe(0)
  })

  it('still counts for a member and on the service path', async () => {
    const roles = await seedRoles()
    const member = await withUserContext(
      roles.member,
      async (c) => (await c.query<{ result: { ok: boolean } }>(COUNT, [roles.companyId])).rows[0]!.result,
    )
    expect(member.ok).toBe(true)
    const service = await runAsServiceRole(
      async (c) => (await c.query<{ result: { ok: boolean } }>(COUNT, [roles.companyId])).rows[0]!.result,
    )
    expect(service.ok).toBe(true)
  })
})

describe('arrivals are recorded by writers (pg)', () => {
  async function insertArrival(client: PoolClient | ReturnType<typeof getPool>, companyId: string): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.arrivals (company_id, source, source_ref, received_at, fetched_by)
       VALUES ($1, 'upload', $2, now(), '{"type":"user"}'::jsonb)
       RETURNING id`,
      [companyId, `up_${randomUUID()}`],
    )
    return rows[0]!.id
  }

  async function insertOutput(client: PoolClient, arrivalId: string, companyId: string): Promise<void> {
    await client.query(
      `INSERT INTO public.arrival_outputs (arrival_id, company_id, output_kind, output_id, role)
       VALUES ($1, $2, 'document', $3, 'attachment')`,
      [arrivalId, companyId, randomUUID()],
    )
  }

  it("refuses a viewer's arrival and a viewer's output", async () => {
    const roles = await seedRoles()
    const arrivalId = await insertArrival(getPool(), roles.companyId)
    await expect(withUserContext(roles.viewer, (c) => insertArrival(c, roles.companyId))).rejects.toMatchObject({
      code: '42501',
    })
    await expect(
      withUserContext(roles.viewer, (c) => insertOutput(c, arrivalId, roles.companyId)),
    ).rejects.toMatchObject({ code: '42501' })
  })

  it('still records for a member, with its output', async () => {
    const roles = await seedRoles()
    await withUserContext(roles.member, async (c) => {
      const arrivalId = await insertArrival(c, roles.companyId)
      await insertOutput(c, arrivalId, roles.companyId)
    })
  })
})
