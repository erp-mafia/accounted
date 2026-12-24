/**
 * The companies a person already has under an org number, read in the person's
 * own session over a real PostgREST. The inner join, the archived filter and
 * the settings embed are one select string, and row level security decides
 * the rest: what the read finds makes a setup stop and ask instead of
 * creating a company a second time, and what it leaves out decides who starts
 * without a question.
 */
import { createHash, randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { ownCompaniesWithOrgNumber } from '@/lib/company/own-companies'
import { insertAuthUser, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { sessionClient } from './session-client'

beforeAll(installClaimsAuthUid)

const AB = '5560125790'
const SOLE_TRADER = '8406012388'

/** A company the owner set up, with the two stored copies of its number as given. */
async function company(
  owner: string,
  number: string | null,
  settingsNumber: string | null,
  createdAt = '2026-01-01T08:00:00Z',
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, org_number, created_at)
     VALUES ($1, 'Exempel AB', 'aktiebolag', $2, $3, $4)`,
    [id, owner, number, createdAt],
  )
  await insertCompanyMember({ companyId: id, userId: owner, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, org_number) VALUES ($1, $2, 'Exempel AB', $3)`,
    [owner, id, settingsNumber],
  )
  return id
}

const found = async (userId: string, orgNumber = AB) =>
  (await ownCompaniesWithOrgNumber(sessionClient(userId), userId, orgNumber)).map((own) => own.id)

describe('ownCompaniesWithOrgNumber in the person\'s own session', () => {
  it('finds a company by either stored copy of the number, however it is written, oldest first', async () => {
    const owner = await insertAuthUser()
    const settingsOnly = await company(owner, null, '556012-5790', '2026-03-01T08:00:00Z')
    const plain = await company(owner, AB, AB, '2026-01-01T08:00:00Z')
    const hyphen = await company(owner, '556012-5790', null, '2026-02-01T08:00:00Z')
    await company(owner, '5591715734', '5591715734')

    expect(await found(owner)).toEqual([plain, hyphen, settingsOnly])
  })

  it("finds a sole trader's own firm by the 10 digits, stored with or without the century", async () => {
    const owner = await insertAuthUser()
    const firm = await company(owner, SOLE_TRADER, '19840601-2388')

    expect(await found(owner, SOLE_TRADER)).toEqual([firm])
  })

  it('leaves out a company the person archived, so it can be started again', async () => {
    const owner = await insertAuthUser()
    const archived = await company(owner, AB, AB)
    await getPool().query('UPDATE public.companies SET archived_at = now() WHERE id = $1', [archived])
    expect(await found(owner)).toEqual([])

    const again = await company(owner, AB, AB)
    expect(await found(owner)).toEqual([again])
  })

  it("says nothing of a client's company to a consultant, until the client gives them access", async () => {
    const client = await insertAuthUser()
    const consultant = await insertAuthUser()
    const id = await company(client, AB, AB)
    expect(await found(consultant)).toEqual([])

    await insertCompanyMember({ companyId: id, userId: consultant, role: 'invoicer' })
    expect(await ownCompaniesWithOrgNumber(sessionClient(consultant), consultant, AB)).toEqual([
      expect.objectContaining({ id, name: 'Exempel AB', role: 'invoicer' }),
    ])
  })

  it('finds what another login of the same person brought when it was merged into this one', async () => {
    const into = await insertAuthUser()
    const from = await insertAuthUser()
    const id = await company(from, AB, AB)
    expect(await found(into)).toEqual([])

    const address = await getPool().query<{ email: string }>('SELECT email FROM auth.users WHERE id = $1', [from])
    const token = createHash('sha256').update(randomUUID()).digest('hex')
    await runAsServiceRole(async (client) => {
      await client.query(`SELECT public.create_account_merge_request($1, $2, $3, now() + interval '1 day')`, [
        into,
        address.rows[0]!.email,
        token,
      ])
      await client.query('SELECT public.merge_user_accounts($1, $2)', [token, into])
    })
    expect(await found(into)).toEqual([id])
    expect(await found(from)).toEqual([])
  })
})
