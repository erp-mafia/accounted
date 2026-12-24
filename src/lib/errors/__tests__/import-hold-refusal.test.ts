/**
 * A year an SIE import still holds: the guards raise plain text under 55000,
 * every sentence with the prefix SIE_IMPORT_HOLD. Read in the same table as
 * the lock refusals (lib/errors/database-refusal.ts), but it is no lock: the
 * import ends, and then the same write goes through.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { BookkeepingDatabaseError, isBookkeepingError } from '@/lib/bookkeeping/errors'
import { databaseRefusal } from '../database-refusal'
import { classifyError, errorResponse, isLockDateRefusal, isPeriodLockRefusal } from '../get-structured-error'
import { getErrorMessage } from '../get-error-message'
import { getErrorEntry } from '../structured-errors'

const RAISED = 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad'
const answer = getErrorEntry('SIE_IMPORT_UNFINISHED')!

describe('a write to a year an SIE import holds', () => {
  const dir = resolve(__dirname, '../../../../supabase/migrations')
  const sentences = new Set(
    readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .flatMap((file) => [...readFileSync(resolve(dir, file), 'utf8').matchAll(/RAISE EXCEPTION '(SIE_IMPORT_HOLD[^']*)'/g)])
      .map(([, sentence]) => sentence),
  )

  it('is named by every sentence the guards raise, and is never a lock', () => {
    expect(sentences).toContain(RAISED)
    for (const sentence of sentences) {
      expect(databaseRefusal(sentence), sentence).toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
      expect(isPeriodLockRefusal(sentence), sentence).toBe(false)
      expect(isLockDateRefusal(sentence), sentence).toBe(false)
    }
  })

  it.each([
    ['as PostgREST gives it', { code: '55000', message: RAISED }],
    ['through the engine', new BookkeepingDatabaseError('create_reversal_entry', RAISED, '55000')],
    ['through the storno service, which keeps no SQLSTATE', new BookkeepingDatabaseError('create_reversal_entry', RAISED)],
  ])('answers that the import is not finished, %s', async (_label, error) => {
    expect(classifyError(error)).toMatchObject({ code: 'SIE_IMPORT_UNFINISHED', transient: false })
    expect(getErrorMessage(error)).toBe(answer.message_sv)
    expect(getErrorMessage(error, { locale: 'en' })).toBe(answer.message_en)
    const res = errorResponse(error, { error: () => {}, warn: () => {} }, { requestId: 'req-1' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'SIE_IMPORT_UNFINISHED', message: answer.message_sv })
  })

  it('stays the engine\'s own typed error', () => {
    expect(isBookkeepingError(new BookkeepingDatabaseError('create_draft_entry', RAISED, '55000'))).toBe(true)
  })
})
