import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompanyMember } from './fixtures'

// pg-real coverage for 20261208004319_annual_report_step_approvals: members
// read (an invoicer, who sees no årsredovisning, does not), writers (owner,
// admin, member) approve as themselves, re-approve and withdraw, viewers,
// invoicers and strangers cannot write, an approval names
// a year of its own company, one row per step, and the step key and
// fingerprint CHECKs.
//
// withUserContext always rolls back, so rows a test reads are seeded on the
// superuser connection first; a write as a user is judged by its own result.

async function seedApproval(
  companyId: string,
  fiscalPeriodId: string,
  approvedBy: string,
  stepKey = 'income_statement',
  fingerprint = 'abc123:1f',
): Promise<void> {
  await getPool().query(
    `INSERT INTO public.annual_report_step_approvals (company_id, fiscal_period_id, step_key, fingerprint, approved_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [companyId, fiscalPeriodId, stepKey, fingerprint, approvedBy],
  )
}

async function approveAs(
  userId: string,
  companyId: string,
  fiscalPeriodId: string,
  stepKey = 'income_statement',
  approvedBy = userId,
): Promise<number | null> {
  return withUserContext(userId, async (client) => {
    const result = await client.query(
      `INSERT INTO public.annual_report_step_approvals (company_id, fiscal_period_id, step_key, fingerprint, approved_by)
       VALUES ($1, $2, $3, 'abc123:1f', $4)`,
      [companyId, fiscalPeriodId, stepKey, approvedBy],
    )
    return result.rowCount
  })
}

async function readAs(userId: string, companyId: string): Promise<number> {
  return withUserContext(userId, async (client) => {
    const result = await client.query(
      `SELECT step_key FROM public.annual_report_step_approvals WHERE company_id = $1`,
      [companyId],
    )
    return result.rows.length
  })
}

describe('annual_report_step_approvals RLS', () => {
  it('lets a writer approve as themselves', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    expect(await approveAs(userId, companyId, fiscalPeriodId)).toBe(1)

    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })
    expect(await approveAs(member, companyId, fiscalPeriodId, 'tax')).toBe(1)
  })

  it('lets members read an approval and strangers see nothing', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await seedApproval(companyId, fiscalPeriodId, userId)

    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })
    expect(await readAs(member, companyId)).toBe(1)

    const stranger = await insertAuthUser()
    expect(await readAs(stranger, companyId)).toBe(0)
    await expect(approveAs(stranger, companyId, fiscalPeriodId, 'tax')).rejects.toThrow(/row-level security/)
  })

  it('refuses an approval written in someone else\'s name', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const other = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: other, role: 'member' })
    await expect(approveAs(userId, companyId, fiscalPeriodId, 'tax', other)).rejects.toThrow(/row-level security/)
  })

  it("refuses an approval of another company's year, inserted or moved there", async () => {
    const mine = await seedCompany()
    const theirs = await seedCompany()
    await expect(approveAs(mine.userId, mine.companyId, theirs.fiscalPeriodId, 'tax')).rejects.toThrow(/row-level security/)

    await seedApproval(mine.companyId, mine.fiscalPeriodId, mine.userId, 'tax')
    const moved = withUserContext(mine.userId, (client) =>
      client.query(
        `UPDATE public.annual_report_step_approvals SET fiscal_period_id = $1 WHERE company_id = $2 AND step_key = 'tax'`,
        [theirs.fiscalPeriodId, mine.companyId],
      ),
    )
    await expect(moved).rejects.toThrow(/row-level security/)
  })

  // A viewer reads the årsredovisning; an invoicer sees none of it (user_company_ids leaves invoicers out).
  it.each([
    ['viewer', 1],
    ['invoicer', 0],
  ] as const)('lets a %s read %i approval(s) but not approve, re-approve or withdraw', async (role, visible) => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await seedApproval(companyId, fiscalPeriodId, userId)
    const reader = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: reader, role })

    expect(await readAs(reader, companyId)).toBe(visible)
    await expect(approveAs(reader, companyId, fiscalPeriodId, 'tax')).rejects.toThrow(/row-level security/)

    const updated = await withUserContext(reader, (client) =>
      client.query(
        `UPDATE public.annual_report_step_approvals SET fingerprint = 'x:1', approved_by = $2 WHERE company_id = $1`,
        [companyId, reader],
      ),
    )
    expect(updated.rowCount).toBe(0)

    const deleted = await withUserContext(reader, (client) =>
      client.query(`DELETE FROM public.annual_report_step_approvals WHERE company_id = $1`, [companyId]),
    )
    expect(deleted.rowCount).toBe(0)
  })

  it('lets another writer re-approve in their own name and withdraw', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await seedApproval(companyId, fiscalPeriodId, userId)
    const colleague = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: colleague, role: 'admin' })

    const reapproved = await withUserContext(colleague, (client) =>
      client.query(
        `UPDATE public.annual_report_step_approvals SET fingerprint = 'def456:2a', approved_by = $2, approved_at = now()
         WHERE company_id = $1 AND step_key = 'income_statement'`,
        [companyId, colleague],
      ),
    )
    expect(reapproved.rowCount).toBe(1)

    await expect(
      withUserContext(colleague, (client) =>
        client.query(
          `UPDATE public.annual_report_step_approvals SET approved_by = $2 WHERE company_id = $1`,
          [companyId, userId],
        ),
      ),
    ).rejects.toThrow(/row-level security/)

    const withdrawn = await withUserContext(colleague, (client) =>
      client.query(`DELETE FROM public.annual_report_step_approvals WHERE company_id = $1`, [companyId]),
    )
    expect(withdrawn.rowCount).toBe(1)
  })

  it('holds one row per step and only the steps that can be approved', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await seedApproval(companyId, fiscalPeriodId, userId, 'notes')
    await expect(seedApproval(companyId, fiscalPeriodId, userId, 'notes')).rejects.toThrow(
      /annual_report_step_approvals_unique/,
    )
    await expect(seedApproval(companyId, fiscalPeriodId, userId, 'signatures')).rejects.toThrow(
      /annual_report_step_approvals_step_key_check/,
    )
    await expect(seedApproval(companyId, fiscalPeriodId, userId, 'company', '')).rejects.toThrow(
      /annual_report_step_approvals_fingerprint_check/,
    )
  })
})
