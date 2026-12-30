/**
 * The approval of an SIE file mailed to the inbox (on_existing_year
 * 'append_if_imported', lib/import/sie-mail-proposal.ts): whether it tops up
 * the year's import or is the year's first is read when it is approved, so
 * two daily files waiting at once can both be approved.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/import/sie-jobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-jobs')>()),
  submitSIEJob: vi.fn(),
}))
vi.mock('@/lib/import/sie-mail-proposal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-mail-proposal')>()),
  mailedSIETopsUp: vi.fn(),
}))
vi.mock('@/lib/operations/imports', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/imports')>()),
  kickSIEWorker: vi.fn(),
}))

import { lockDateRefusal } from '@/lib/import/sie-append'
import { sieAdmissionRefusalError, sieAppendRefusalError, submitSIEJob } from '@/lib/import/sie-jobs'
import { mailedSIETopsUp } from '@/lib/import/sie-mail-proposal'
import { kickSIEWorker } from '@/lib/operations/imports'
import { commitPendingOperation, type CommitOptions } from '@/lib/pending-operations/commit'

/** As a register wrote it: CP437, where 0x94 is ö. */
const FILE_BYTES = Buffer.concat([Buffer.from('#FLAGGA 0\r\n#FORMAT PC8\r\n#FNAMN "K'), Buffer.from([0x94]), Buffer.from('k AB"\r\n')])

const operation = (onExistingYear: string) => ({
  id: 'op-1', company_id: 'company-1', user_id: 'owner-1', operation_type: 'import_sie', status: 'pending', title: 'SIE-import',
  risk_level: 'high', actor_type: 'system', actor_label: 'Mejl till Inkorgen', preview_data: {},
  params: {
    ...(onExistingYear === 'append' ? { file_content: '#FLAGGA 0\n' } : { file_base64: FILE_BYTES.toString('base64') }),
    filename: 'kassa.si', mappings: [], create_fiscal_period: false, import_opening_balances: false,
    update_account_names: false, only_used_accounts: true, on_existing_year: onExistingYear,
  },
}) as unknown as PendingOperation

const IN_APP: CommitOptions = { commitMethod: 'user_accept', actor: { type: 'user' }, keepFixableRefusals: true }

function approve(onExistingYear = 'append_if_imported', options = IN_APP) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { id: 'op-1' } }) // CAS claim
  enqueue({ data: null }) // dispatcher's update
  return commitPendingOperation(supabase as never, 'user-1', 'company-1', operation(onExistingYear), options)
}

const submitted = () => vi.mocked(submitSIEJob).mock.calls[0]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(submitSIEJob).mockResolvedValue({ id: 'imp-1', fiscal_period_id: 'fp-1', job_state: 'queued' } as never)
})

describe('approving a mailed SIE file', () => {
  it('tops up a year that holds an import', async () => {
    vi.mocked(mailedSIETopsUp).mockResolvedValue(true)
    expect(await approve()).toMatchObject({ status: 'committed', data: { import_id: 'imp-1' } })
    expect(mailedSIETopsUp).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.stringContaining('#FNAMN "Kök AB"'), expect.any(Array))
    expect(submitted()[5]).toMatchObject({
      onExistingPeriod: 'append', createFiscalPeriod: false, importOpeningBalances: false, updateAccountNames: false, onlyUsedAccounts: true,
    })
  })

  it("imports the file as the year's first when the year holds none", async () => {
    vi.mocked(mailedSIETopsUp).mockResolvedValue(false)
    expect(await approve()).toMatchObject({ status: 'committed' })
    expect(submitted()[5]).not.toHaveProperty('onExistingPeriod')
    expect(submitted()[5]).toMatchObject({ createFiscalPeriod: false, importOpeningBalances: false })
  })

  it('records the door as the mail and the approver as who read it in', async () => {
    vi.mocked(mailedSIETopsUp).mockResolvedValue(true)
    await approve()
    expect(submitted()[8]).toEqual({
      source: 'sie', via: 'email', fetchedBy: { type: 'user', user_id: 'user-1', label: 'email-approval' },
    })
  })

  it('hands the import the file as it was mailed, byte for byte, to archive', async () => {
    vi.mocked(mailedSIETopsUp).mockResolvedValue(true)
    await approve()
    const original = submitted()[6] as File
    expect(original.name).toBe('kassa.si')
    expect(Buffer.from(await original.arrayBuffer()).equals(FILE_BYTES)).toBe(true)
    expect(submitted()[3]).toContain('#FNAMN "Kök AB"')
  })

  it('is approved by a person in the app only: a key or an agent leaves it waiting', async () => {
    const viaKey = await approve('append_if_imported', { commitMethod: 'api_key', actor: { type: 'api_key' } })
    expect(viaKey).toMatchObject({ status: 'failed', code: 'COLLECTION_ATTESTATION_WEB_ONLY' })
    expect(submitSIEJob).not.toHaveBeenCalled()
  })

  it('keeps the proposal waiting when the books are locked: unlocking is all it needs', async () => {
    vi.mocked(mailedSIETopsUp).mockResolvedValue(true)
    vi.mocked(submitSIEJob).mockRejectedValue(sieAppendRefusalError(lockDateRefusal('2026-03-31', '2026-03-10')))
    expect(await approve()).toMatchObject({ status: 'failed', code: 'SIE_IMPORT_PERIOD_LOCKED', operation_status: 'pending' })
  })

  it('keeps the proposal waiting when its year was closed or locked since it was staged', async () => {
    vi.mocked(mailedSIETopsUp).mockRejectedValue(sieAppendRefusalError({
      code: 'SIE_IMPORT_PERIOD_LOCKED', message: 'Räkenskapsåret 2026 (2026-01-01 till 2026-12-31) är låst.', details: { fiscal_period_id: 'fp-1' },
    }))
    expect(await approve()).toMatchObject({ status: 'failed', code: 'SIE_IMPORT_PERIOD_LOCKED', operation_status: 'pending' })
    expect(submitSIEJob).not.toHaveBeenCalled()
  })

  it("runs the import at once, so the next day's file can be approved after it", async () => {
    vi.mocked(mailedSIETopsUp).mockResolvedValue(true)
    await approve()
    expect(kickSIEWorker).toHaveBeenCalledWith('imp-1')
  })

  it('keeps the proposal waiting while another import of the company runs', async () => {
    vi.mocked(mailedSIETopsUp).mockRejectedValue(sieAdmissionRefusalError({ reason: 'unfinished_import', importId: null }))
    expect(await approve()).toMatchObject({ status: 'failed', code: 'SIE_IMPORT_UNFINISHED', operation_status: 'pending' })
    expect(submitSIEJob).not.toHaveBeenCalled()
    expect(kickSIEWorker).not.toHaveBeenCalled()
  })

  it("leaves an agent's top-up as it was: no second reading of the year, the MCP door, the worker cron", async () => {
    await approve('append')
    expect(mailedSIETopsUp).not.toHaveBeenCalled()
    expect(submitted()[5]).toMatchObject({ onExistingPeriod: 'append' })
    expect(submitted()[8]).toMatchObject({ via: 'mcp', fetchedBy: { label: 'mcp-approval' } })
    expect(kickSIEWorker).not.toHaveBeenCalled()
  })
})
