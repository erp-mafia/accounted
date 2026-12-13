/**
 * What the classifier's log lines carry: the document, the type it landed on
 * and how long a replaced label was, never the words of the model's answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const generateStructured = vi.hoisted(() => vi.fn())
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => log }))
vi.mock('@/lib/arkiv/graph/snapshot', () => ({ markCompanyGraphStale: vi.fn() }))
vi.mock('@/lib/ai', () => ({
  getAiService: () => ({ generateStructured }),
  getAiStatus: () => ({ configured: true }),
  isAiSwitchedOffError: () => false,
}))

import { classifyDocument } from '../classify'

const company = { name: 'Exempelbolaget AB', orgNumber: '559000-0000' }

function classify() {
  const { supabase } = createTableMockSupabase({
    document_attachments: { data: { id: 'doc-1', company_id: 'co-1', file_name: 'scan.pdf', page_count: 1, admission_state: 'held' } },
    document_classifications: [{ data: null }, { data: [] }],
    document_pages: { data: [{ page_no: 1, text: 'Sida ett', reader: 'pdf_text', has_text_layer: true }] },
  })
  return classifyDocument(supabase as never, 'doc-1', company)
}

const logged = () => JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])

beforeEach(() => vi.clearAllMocks())

describe('the classifier log', () => {
  it('says what an off-list label became and how long it was, not what it said', async () => {
    generateStructured.mockResolvedValue({
      value: { doc_type: 'hyresavtal för lokal', confidence: 0.4, relevance: 'svårt att säga', relevance_reason: '', summary: '', suggested_type: null },
      model: 'haiku',
      usage: {},
    })

    const out = await classify()

    expect(out).toMatchObject({ status: 'classified', classification: { doc_type: 'other', relevance: 'ask', suggested_type: 'hyresavtal för lokal' } })
    expect(log.warn).toHaveBeenCalledWith('classification normalised', {
      doc: 'doc-1',
      doc_type: 'other',
      relevance: 'ask',
      replaced_chars: { doc_type: 20, relevance: 14 },
    })
    expect(logged()).not.toMatch(/hyresavtal|svårt/)
  })

  it('says that an answer was not JSON, without quoting it', async () => {
    // JSON.parse puts what it could not read in its message.
    generateStructured.mockImplementation(async () => JSON.parse('Hyresavtal'))

    const out = await classify()

    expect(out).toEqual({ status: 'error', reason: 'the answer was not JSON' })
    expect(log.warn).toHaveBeenCalledWith('classify failed', { doc: 'doc-1', reason: 'the answer was not JSON' })
    expect(logged()).not.toContain('Hyresavtal')
  })
})
