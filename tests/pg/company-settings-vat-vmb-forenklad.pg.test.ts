import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * 20261214160131_company_settings_vat_vmb_forenklad: whether the company
 * applies förenklad vinstmarginalbeskattning (ML 2023:200 20 kap. 14 §). Not
 * answered (NULL) until the company says so: no default. The owner answers
 * under the table's own policies, as the settings page does, and the audit log
 * keeps each answer for the behandlingshistorik.
 */

async function handlare(): Promise<{ ownerId: string; companyId: string; settingsId: string }> {
  const ownerId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: ownerId, entityType: 'aktiebolag', name: 'Testantikvariatet AB' })
  await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2) RETURNING id`,
    [ownerId, companyId],
  )
  return { ownerId, companyId, settingsId: rows[0]!.id }
}

describe('company_settings.vat_vmb_forenklad', () => {
  it('is not answered until the company answers: no default', async () => {
    const { companyId } = await handlare()
    const { rows } = await getPool().query<{ vat_vmb_forenklad: boolean | null }>(
      `SELECT vat_vmb_forenklad FROM public.company_settings WHERE company_id = $1`,
      [companyId],
    )
    expect(rows[0]!.vat_vmb_forenklad).toBeNull()
  })

  it("takes the owner's yes, no and withdrawal, each kept in the audit log", async () => {
    const { ownerId, companyId, settingsId } = await handlare()

    // Asserted inside the session's transaction: withUserContext rolls back.
    const { seen, audited } = await withUserContext(ownerId, async (client) => {
      const answers: Array<boolean | null> = []
      for (const answer of [true, false, null]) {
        const res = await client.query<{ vat_vmb_forenklad: boolean | null }>(
          `UPDATE public.company_settings SET vat_vmb_forenklad = $2
            WHERE company_id = $1 RETURNING vat_vmb_forenklad`,
          [companyId, answer],
        )
        answers.push(res.rows[0]!.vat_vmb_forenklad)
      }
      await client.query('RESET ROLE')
      const audit = await client.query<{ new_answer: string | null }>(
        `SELECT new_state->>'vat_vmb_forenklad' AS new_answer FROM public.audit_log
          WHERE table_name = 'company_settings' AND record_id = $1 AND action = 'UPDATE'`,
        [settingsId],
      )
      return { seen: answers, audited: audit.rows.map((row) => row.new_answer) }
    })

    expect(seen).toEqual([true, false, null])
    expect(audited).toHaveLength(3)
    expect(audited).toEqual(expect.arrayContaining(['true', 'false', null]))
  })
})
