/**
 * The delete operation's dry run read the document and answered a failed read
 * as "not found", so an agent was told the document was gone. It now answers
 * the read's error, as the commit path (deleteDocument) does; a document that
 * is really missing is still not found.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { removeDocument } from '../document-actions'

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as unknown as Logger

function ctx(supabase: unknown) {
  return { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log }
}

describe('removeDocument dry run: the document read', () => {
  it('answers a failed read as the error, not DOC_NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    enqueue({ data: null, error: timeout })
    expect(await removeDocument(ctx(supabase), 'doc-1', { dryRun: true })).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: timeout })
  })

  it('still answers a document that is not there as not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    expect(await removeDocument(ctx(supabase), 'doc-1', { dryRun: true })).toMatchObject({ ok: false, code: 'DOC_NOT_FOUND' })
  })
})
