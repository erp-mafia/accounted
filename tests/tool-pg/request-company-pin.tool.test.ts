/**
 * A session client that names its company keeps acting there after the person
 * switched company in another tab, end to end over HTTP: the application's
 * own fetch (withCompanyHeader), a real supabase-js, a real PostgREST and
 * current_active_company_id() of migration 20261220171500. The pg-real test
 * (tests/pg/request-company-pin.pg.test.ts) sets request.headers by hand;
 * this one proves that the header the client sends is the one the database
 * reads.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import {
  insertAuthUser,
  insertBalancedLines,
  insertCompany,
  insertCompanyMember,
  insertDraftJournalEntry,
  seedCompany,
  setActiveCompany,
} from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { sessionClient } from './session-client'

beforeAll(installClaimsAuthUid)

async function switchedMidApproval() {
  const { userId: authorId, companyId, fiscalPeriodId } = await seedCompany()
  const approverId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: approverId, role: 'member' })
  const otherCompanyId = await insertCompany({ createdBy: approverId, name: 'Andra AB' })
  await insertCompanyMember({ companyId: otherCompanyId, userId: approverId, role: 'owner' })
  await setActiveCompany(approverId, otherCompanyId)
  const entryId = await insertDraftJournalEntry({ userId: authorId, companyId, fiscalPeriodId })
  await insertBalancedLines(entryId, 1250)
  return { approverId, companyId, otherCompanyId, entryId }
}

describe('a session client that names its company (x-accounted-company)', () => {
  it('reads and writes there after the switch; the plain client is refused', async () => {
    const { approverId, companyId, otherCompanyId } = await switchedMidApproval()
    const row = (company: string) => ({ user_id: approverId, company_id: company, name: 'Kund AB', customer_type: 'swedish_business' })

    const plain = await sessionClient(approverId).from('customers').insert(row(companyId))
    expect(plain.error?.code).toBe('42501')

    const pinned = sessionClient(approverId, companyId)
    expect((await pinned.from('customers').insert(row(companyId))).error).toBeNull()
    expect((await pinned.from('customers').insert(row(otherCompanyId))).error?.code).toBe('42501')
  })

  it('posts a verifikat after the switch in the name of the person', async () => {
    const { approverId, companyId, entryId } = await switchedMidApproval()
    const { error } = await sessionClient(approverId, companyId).rpc('commit_journal_entry', { p_company_id: companyId, p_entry_id: entryId })
    expect(error).toBeNull()
    const { rows } = await getPool().query(
      `SELECT status, committed_by, committed_auth_uid, committed_auth_role FROM public.journal_entries WHERE id = $1`,
      [entryId],
    )
    expect(rows).toEqual([{ status: 'posted', committed_by: approverId, committed_auth_uid: approverId, committed_auth_role: 'authenticated' }])
  })
})
