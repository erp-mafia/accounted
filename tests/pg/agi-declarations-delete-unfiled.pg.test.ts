import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, insertDraftJournalEntry, seedCompany, setActiveCompany } from './fixtures'

/**
 * agi_declarations delete policy (20261203162500): a member who writes the
 * active company's payroll deletes the company's AGI declaration that is only
 * generated, which is what a salary run's step back does on the dashboard
 * (run-status-recall.ts). Every other row is refused as PostgREST's delete
 * sees it, zero rows and no error: one Skatteverket has, is signing or may
 * have (submitted, accepted, pending_signature, exported), a rejected one, one
 * the tax was paid from, one whose period has a submission record (the
 * underlag posted while the row is still generated), another company's, and
 * any row for a read-only member.
 */

interface DeclarationPatch {
  status?: string
  month?: number
  kvittensnummer?: string | null
  submittedAt?: string | null
  taxPaymentFileGeneratedAt?: string | null
  taxPaidAt?: string | null
  taxPaymentJournalEntryId?: string | null
}

async function insertDeclaration(companyId: string, userId: string, patch: DeclarationPatch = {}): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.agi_declarations
       (company_id, user_id, period_year, period_month, xml_content, individuppgifter, status,
        kvittensnummer, submitted_at, tax_payment_file_generated_at, tax_paid_at, tax_payment_journal_entry_id)
     VALUES ($1, $2, 2026, $3, '<agd/>', '[]'::jsonb, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      companyId,
      userId,
      patch.month ?? 11,
      patch.status ?? 'generated',
      patch.kvittensnummer ?? null,
      patch.submittedAt ?? null,
      patch.taxPaymentFileGeneratedAt ?? null,
      patch.taxPaidAt ?? null,
      patch.taxPaymentJournalEntryId ?? null,
    ],
  )
  return rows[0].id
}

/** The Skatteverket extension's record of a posted underlag, as the submit chain stores it (a JSON string). */
async function insertSubmissionRecord(companyId: string, userId: string, key: string, status: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.extension_data (user_id, company_id, extension_id, key, value)
     VALUES ($1, $2, 'skatteverket', $3, to_jsonb($4::text))`,
    [userId, companyId, key, JSON.stringify({ status, period: key.replace('agi_submission_', '') })],
  )
}

/** The delete the step back sends, on the caller's session: the ids it removed. Rolled back after. */
async function deleteAs(userId: string, declarationId: string): Promise<string[]> {
  return withUserContext(userId, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `DELETE FROM public.agi_declarations WHERE id = $1 RETURNING id`,
      [declarationId],
    )
    return rows.map((row) => row.id)
  })
}

async function stillThere(declarationId: string): Promise<boolean> {
  const { rowCount } = await getPool().query(`SELECT 1 FROM public.agi_declarations WHERE id = $1`, [declarationId])
  return (rowCount ?? 0) === 1
}

describe('agi_declarations delete policy', () => {
  let ownerId: string
  let companyId: string
  let fiscalPeriodId: string

  beforeAll(async () => {
    ;({ userId: ownerId, companyId, fiscalPeriodId } = await seedCompany())
    await setActiveCompany(ownerId, companyId)
  })

  it('lets a payroll writer of the active company delete a declaration that is only generated', async () => {
    const declarationId = await insertDeclaration(companyId, ownerId, { month: 1 })
    expect(await deleteAs(ownerId, declarationId)).toEqual([declarationId])

    const memberId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: memberId, role: 'member' })
    await setActiveCompany(memberId, companyId)
    expect(await deleteAs(memberId, declarationId)).toEqual([declarationId])
  })

  it.each([
    ['submitted', { status: 'submitted', kvittensnummer: 'kv-1', submittedAt: '2026-12-12T08:00:00Z' }],
    ['accepted', { status: 'accepted', kvittensnummer: 'kv-2', submittedAt: '2026-12-12T08:00:00Z' }],
    ['pending_signature', { status: 'pending_signature' }],
    ['exported', { status: 'exported' }],
    ['rejected', { status: 'rejected' }],
    ['generated with a receipt on it', { kvittensnummer: 'kv-3' }],
    ['generated with a filing time on it', { submittedAt: '2026-12-12T08:00:00Z' }],
  ] satisfies Array<[string, DeclarationPatch]>)('refuses a declaration that is %s', async (_label, patch) => {
    const declarationId = await insertDeclaration(companyId, ownerId, { month: 2, ...patch })
    try {
      expect(await deleteAs(ownerId, declarationId)).toEqual([])
      expect(await stillThere(declarationId)).toBe(true)
    } finally {
      await getPool().query(`DELETE FROM public.agi_declarations WHERE id = $1`, [declarationId])
    }
  })

  it('refuses a generated declaration the tax was paid from', async () => {
    const voucherId = await insertDraftJournalEntry({ userId: ownerId, companyId, fiscalPeriodId })
    const paid: DeclarationPatch[] = [
      { taxPaymentFileGeneratedAt: '2026-12-10T08:00:00Z' },
      { taxPaidAt: '2026-12-12T08:00:00Z' },
      { taxPaymentJournalEntryId: voucherId },
    ]
    for (const patch of paid) {
      const declarationId = await insertDeclaration(companyId, ownerId, { month: 3, ...patch })
      try {
        expect(await deleteAs(ownerId, declarationId)).toEqual([])
        expect(await stillThere(declarationId)).toBe(true)
      } finally {
        await getPool().query(`DELETE FROM public.agi_declarations WHERE id = $1`, [declarationId])
      }
    }
  })

  it('refuses a generated declaration whose period has its underlag with Skatteverket', async () => {
    // Posted, locked for signing, or answered: the row is still 'generated'
    // until the chain's last step, and the record is what says it is out.
    for (const [month, status] of [
      [4, 'underlag_submitted'],
      [5, 'awaiting_signing'],
      [6, 'underlag_rejected'],
    ] as const) {
      const declarationId = await insertDeclaration(companyId, ownerId, { month })
      await insertSubmissionRecord(companyId, ownerId, `agi_submission_2026${String(month).padStart(2, '0')}`, status)
      expect(await deleteAs(ownerId, declarationId)).toEqual([])
      expect(await stillThere(declarationId)).toBe(true)
    }

    // The dashed spelling of the key counts too.
    const dashed = await insertDeclaration(companyId, ownerId, { month: 7 })
    await insertSubmissionRecord(companyId, ownerId, 'agi_submission_2026-07', 'underlag_submitted')
    expect(await deleteAs(ownerId, dashed)).toEqual([])

    // Another month's record does not hold this one.
    const otherMonth = await insertDeclaration(companyId, ownerId, { month: 8 })
    expect(await deleteAs(ownerId, otherMonth)).toEqual([otherMonth])

    // Nor does another company's record for the same month.
    const neighbour = await seedCompany()
    await insertSubmissionRecord(neighbour.companyId, neighbour.userId, 'agi_submission_202609', 'awaiting_signing')
    const september = await insertDeclaration(companyId, ownerId, { month: 9 })
    expect(await deleteAs(ownerId, september)).toEqual([september])
  })

  it("refuses another company's declaration, also for a writer of both whose active company is the other", async () => {
    const other = await seedCompany()
    const theirs = await insertDeclaration(other.companyId, other.userId, { month: 10 })

    // A member of both, active in this company.
    await insertCompanyMember({ companyId: other.companyId, userId: ownerId, role: 'owner' })
    expect(await deleteAs(ownerId, theirs)).toEqual([])

    // A stranger to both.
    const strangerId = await insertAuthUser()
    expect(await deleteAs(strangerId, theirs)).toEqual([])
    expect(await stillThere(theirs)).toBe(true)

    // Their own owner, active there, may.
    await setActiveCompany(other.userId, other.companyId)
    expect(await deleteAs(other.userId, theirs)).toEqual([theirs])
  })

  it('refuses a read-only member and the invoicing role', async () => {
    const declarationId = await insertDeclaration(companyId, ownerId, { month: 12 })
    for (const role of ['viewer', 'invoicer'] as const) {
      const userId = await insertAuthUser()
      await insertCompanyMember({ companyId, userId, role })
      await setActiveCompany(userId, companyId)
      expect(await deleteAs(userId, declarationId)).toEqual([])
    }
    expect(await stillThere(declarationId)).toBe(true)
  })
})
