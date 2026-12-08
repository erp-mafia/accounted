/**
 * Redoing an import by replacing or undoing it stornos every verifikat of
 * the import and books the new file under the next free numbers. A company
 * that wanted to start over from a test import did that for every year
 * (tens of thousands of storno verifikat), while Gör om migrering, which
 * archives the company and opens an empty copy, was blocked only by a live
 * bank connection that nothing on the import pages named. These tests hold
 * the one answer every redo door now gives: the restart is open, open after
 * the owner's own step, or closed and why; and the SIE job refusals of a
 * redo end with that sentence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { migrationRestartFrom, migrationRestartSentence } from '../migration-restart'
import { readMigrationRestart } from '../migration-restart-read'
import { jobDatabaseError, offerMigrationRestart, requestSIEJobAction, SIEJobDatabaseError } from '../sie-jobs'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { userFacing, userFacingCode } from '@/lib/errors/user-facing'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { CompanyMigrationResetBlocker, CompanyMigrationResetEligibility } from '@/types'

const WINDOW_ENDS = '2027-03-01T12:00:00Z'

function eligibility(blockers: CompanyMigrationResetBlocker[]): CompanyMigrationResetEligibility {
  return {
    eligible: blockers.length === 0,
    display_name: 'Exempel AB',
    created_at: '2026-12-01T12:00:00Z',
    window_ends_at: WINDOW_ENDS,
    counts: {} as CompanyMigrationResetEligibility['counts'],
    blockers,
  }
}

const bank = { code: 'live_bank_connections', count: 1 } as const
const window = { code: 'migration_window_expired', count: 1 } as const

describe('migrationRestartFrom', () => {
  it('is open when nothing stands in the way', () => {
    expect(migrationRestartFrom(eligibility([]))).toEqual({ state: 'open', windowEndsAt: WINDOW_ENDS })
  })

  it('is open after the owner\'s own steps when only those stand in the way', () => {
    const automations = { code: 'active_integrations_or_schedules', count: 2 } as const
    expect(migrationRestartFrom(eligibility([bank, automations])))
      .toEqual({ state: 'after_steps', steps: [bank, automations], windowEndsAt: WINDOW_ENDS })
  })

  it('is closed by the first blocker no step of the owner\'s clears, even beside a step', () => {
    expect(migrationRestartFrom(eligibility([bank, window])))
      .toEqual({ state: 'closed', reason: window, windowEndsAt: WINDOW_ENDS })
  })

  it('says nothing for a test company or an archived one', () => {
    expect(migrationRestartFrom(eligibility([{ code: 'sandbox_company', count: 1 }]))).toEqual({ state: 'none' })
    expect(migrationRestartFrom(eligibility([{ code: 'company_already_archived', count: 1 }, bank])))
      .toEqual({ state: 'none' })
  })
})

describe('migrationRestartSentence', () => {
  it('names Gör om migrering, where it is and until when, when it is open', () => {
    const sentence = migrationRestartSentence({ state: 'open', windowEndsAt: WINDOW_ENDS })!
    expect(sentence).toContain('Gör om migrering under Inställningar > Företaget > Företagsuppgifter > Riskzon')
    expect(sentence).toContain('utan storno')
    expect(sentence).toMatch(/2027\.$/)
    expect(sentence).not.toMatch(/[\u2013\u2014]/)
  })

  it('names the step the owner takes first: disconnecting the bank', () => {
    const sentence = migrationRestartSentence({ state: 'after_steps', steps: [bank], windowEndsAt: WINDOW_ENDS })!
    expect(sentence).toContain('Gör om migrering')
    expect(sentence).toContain('koppla från banken under Inställningar > Kopplingar > Bank först.')
  })

  it('joins several steps', () => {
    const sentence = migrationRestartSentence({ state: 'after_steps', windowEndsAt: WINDOW_ENDS,
      steps: [bank, { code: 'imports_in_progress', count: 1 }] })!
    expect(sentence).toContain('koppla från banken under Inställningar > Kopplingar > Bank och vänta tills pågående import är klar först.')
  })

  it('says why it is closed', () => {
    expect(migrationRestartSentence({ state: 'closed', reason: window, windowEndsAt: WINDOW_ENDS }))
      .toMatch(/^Att börja om från början med Gör om migrering går inte för företaget: tiden för att göra om migreringen själv gick ut .*2027\.$/)
    expect(migrationRestartSentence({ state: 'closed', windowEndsAt: WINDOW_ENDS,
      reason: { code: 'authority_submission_detected', count: 2 } }))
      .toContain('en inlämning till Skatteverket eller Bolagsverket finns')
  })

  it('is silent when there is nothing to say', () => {
    expect(migrationRestartSentence({ state: 'none' })).toBeNull()
  })
})

const db = createQueuedMockSupabase()
const supabase = db.supabase as unknown as SupabaseClient

describe('readMigrationRestart', () => {
  beforeEach(() => { vi.clearAllMocks(); db.reset() })

  it('reads the owner\'s eligibility for the company', async () => {
    db.enqueue({ data: { ok: true, eligibility: eligibility([bank]) } })
    expect(await readMigrationRestart(supabase, 'company-1'))
      .toEqual({ state: 'after_steps', steps: [bank], windowEndsAt: WINDOW_ENDS })
    expect(db.supabase.rpc).toHaveBeenCalledWith('get_company_migration_reset_eligibility', { p_company_id: 'company-1' })
  })

  it('is null for anyone but the owner, and when the read fails', async () => {
    db.enqueue({ data: { ok: false, code: 'COMPANY_RESET_FORBIDDEN' } })
    expect(await readMigrationRestart(supabase, 'company-1')).toBeNull()
    db.enqueue({ error: { code: '57014', message: 'statement timeout' } })
    expect(await readMigrationRestart(supabase, 'company-1')).toBeNull()
  })
})

describe('offerMigrationRestart', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const ALREADY = 'Existing SIE import requires reviewed replacement or reconciliation'

  beforeEach(() => { vi.clearAllMocks(); db.reset() })

  it('ends the already-imported refusal with the restart, keeping its code and status', async () => {
    db.enqueue({ data: { ok: true, eligibility: eligibility([bank]) } })
    const offered = await offerMigrationRestart(jobDatabaseError({ code: '55000', message: ALREADY }), supabase, 'company-1')
    expect(offered).toMatchObject({ code: 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED', pgCode: '55000' })
    expect(userFacingCode(offered)).toBe('SIE_IMPORT_PERIOD_ALREADY_IMPORTED')
    const response = errorResponse(offered, log as never, { requestId: 'req-1' })
    expect(response.status).toBe(409)
    const message = getErrorMessage(await response.json())
    expect(message.startsWith(getErrorEntry('SIE_IMPORT_PERIOD_ALREADY_IMPORTED')!.message_sv)).toBe(true)
    expect(message).toContain('koppla från banken under Inställningar > Kopplingar > Bank först.')
  })

  it('keeps the sentence a refusal already had (the named corrections) and adds the restart after it', async () => {
    db.enqueue({ data: { ok: true, eligibility: eligibility([]) } })
    const named = userFacing(new SIEJobDatabaseError('Den tidigare importen kan inte ersättas: A12 med rättelse A340.',
      'SIE_IMPORT_HAS_LIVE_CORRECTION', '55000'), 'SIE_IMPORT_HAS_LIVE_CORRECTION')
    const offered = await offerMigrationRestart(named, supabase, 'company-1')
    expect(offered.message).toMatch(/^Den tidigare importen kan inte ersättas: A12 med rättelse A340\. Ska bokföringen i stället börja om från början, utan storno: Gör om migrering/)
  })

  it('leaves every other refusal as it came, without a read', async () => {
    const error = jobDatabaseError({ code: '55000', message: 'SIE import is unfinished: resume or undo it' })
    expect(await offerMigrationRestart(error, supabase, 'company-1')).toBe(error)
    expect(db.supabase.rpc).not.toHaveBeenCalled()
  })

  it('leaves the refusal as it came when the restart cannot be read (not the owner)', async () => {
    db.enqueue({ data: { ok: false, code: 'COMPANY_RESET_FORBIDDEN' } })
    const error = jobDatabaseError({ code: '55000', message: ALREADY })
    expect(await offerMigrationRestart(error, supabase, 'company-1')).toBe(error)
  })

  it('ends a refused undo with the restart', async () => {
    db.enqueueMany([
      { data: { id: 'import-1', job_state: 'completed' } }, // preflight
      { error: { code: '55000', message: 'SIE undo requires review: an append batch is live' } },
      { data: { ok: true, eligibility: eligibility([]) } },
    ])
    const error = await requestSIEJobAction(supabase, 'company-1', 'user-1', 'import-1', 'undo').catch(value => value)
    expect(error).toBeInstanceOf(SIEJobDatabaseError)
    expect(error.code).toBe('SIE_IMPORT_HAS_LIVE_APPEND')
    expect(error.message).toContain('Gör om migrering under Inställningar > Företaget > Företagsuppgifter > Riskzon')
  })

  it('does not offer the restart to a resume', async () => {
    db.enqueueMany([
      { data: { id: 'import-1', job_state: 'paused' } },
      { error: { code: '55000', message: 'SIE undo requires review: an append batch is live' } },
    ])
    const error = await requestSIEJobAction(supabase, 'company-1', 'user-1', 'import-1', 'resume').catch(value => value)
    expect(error.code).toBe('SIE_IMPORT_HAS_LIVE_APPEND')
    expect(db.supabase.rpc).not.toHaveBeenCalledWith('get_company_migration_reset_eligibility', expect.anything())
  })
})
