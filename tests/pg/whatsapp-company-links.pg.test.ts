import { describe, expect, it } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * Locks in migration 20261214171347: a WhatsApp number linked to a COMPANY
 * (a byrå's customer with no login) beside the personal links.
 *
 *  - a link belongs to a person or to a company, never both and never neither;
 *  - one member may make several company links and keep their own personal
 *    link (the one-active-link-per-person index counts personal links only);
 *  - a phone still has one active link, personal or company.
 */

let phoneSeq = 0
function phoneHash(): string {
  phoneSeq += 1
  return `pg-company-link-hash-${Date.now()}-${phoneSeq}`
}

async function insertLink(args: {
  userId: string | null
  companyId: string | null
  createdBy?: string | null
  hash?: string
}): Promise<string> {
  const res = await getPool().query<{ id: string }>(
    `INSERT INTO public.whatsapp_phone_links
       (user_id, company_id, created_by, phone_hash, phone_enc, phone_masked)
     VALUES ($1, $2, $3, $4, 'enc', '+46 70 *** ** 00')
     RETURNING id`,
    [args.userId, args.companyId, args.createdBy ?? null, args.hash ?? phoneHash()],
  )
  return res.rows[0]!.id
}

describe('whatsapp_phone_links: company links', () => {
  it('holds a link to a company with no person', async () => {
    const { userId, companyId } = await seedCompany()
    const id = await insertLink({ userId: null, companyId, createdBy: userId })
    const { rows } = await getPool().query(
      'SELECT user_id, company_id, created_by FROM public.whatsapp_phone_links WHERE id = $1',
      [id],
    )
    expect(rows[0]).toEqual({ user_id: null, company_id: companyId, created_by: userId })
  })

  it('refuses a link with neither a person nor a company, and one with both', async () => {
    const { userId, companyId } = await seedCompany()
    await expect(insertLink({ userId: null, companyId: null })).rejects.toMatchObject({ code: '23514' })
    await expect(insertLink({ userId, companyId })).rejects.toMatchObject({ code: '23514' })
  })

  it('lets one member make several company links and keep their own link', async () => {
    const { userId, companyId } = await seedCompany()
    await insertLink({ userId, companyId: null })
    await insertLink({ userId: null, companyId, createdBy: userId })
    await insertLink({ userId: null, companyId, createdBy: userId })
    const { rows } = await getPool().query<{ n: string }>(
      `SELECT count(*) AS n FROM public.whatsapp_phone_links
        WHERE revoked_at IS NULL AND (user_id = $1 OR created_by = $1)`,
      [userId],
    )
    expect(Number(rows[0]!.n)).toBe(3)
  })

  it('keeps one active link per phone, personal or company', async () => {
    const { userId, companyId } = await seedCompany()
    const hash = phoneHash()
    await insertLink({ userId, companyId: null, hash })
    await expect(insertLink({ userId: null, companyId, createdBy: userId, hash })).rejects.toMatchObject({ code: '23505' })
  })
})
