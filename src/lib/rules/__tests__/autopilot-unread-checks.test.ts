/**
 * The autopilot through its real questions: one of them that cannot be read
 * leaves the line for a person. Only what the questions read is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const RULE = '11111111-1111-4111-8111-111111111111'
const TX = { id: 'tx-1', amount: -499, merchant_name: 'Google Cloud' }

vi.mock('@/lib/suggestion-log/record', () => ({
  snapshotSuggestions: async () => ({
    companyId: 'company-1',
    directBooking: { enabled: true },
    byTransaction: new Map([
      [
        TX.id,
        {
          read: null,
          documentId: null,
          inputHash: null,
          proposals: [
            {
              template_id: `counterparty:${RULE}`,
              source: 'counterparty',
              booking: { kind: 'counterparty', counterparty_template_id: RULE },
              name_sv: 'Google Cloud',
              name_en: 'Google Cloud',
              group: 'counterparty',
              debit_account: '6540',
              credit_account: '1930',
              confidence: 0.9,
              description_sv: '',
              risk_level: 'LOW',
              requires_review: false,
              vat_treatment: 'standard_25',
              seen_count: 12,
              rule_mode: 'auto',
              template_version: 2,
              rule_own: true,
            },
          ],
        },
      ],
    ]),
  }),
}))
vi.mock('../track-record', async (original) => ({
  ...(await original<typeof import('../track-record')>()),
  readRuleRecentDecisions: async () =>
    Array.from({ length: 6 }, () => ({ asProposed: true, boxUnconfirmed: false, amount: -499, counterparty: 'google cloud', version: 2 })),
}))
vi.mock('../service', () => ({ readRuleAmountLimit: async () => 25 }))
const categorizeTransactionMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/transactions/categorize-core', () => ({ categorizeTransaction: categorizeTransactionMock }))
const listVatFilingsMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: listVatFilingsMock }))

import { autoBookByRule } from '../autopilot'
import { createTableMockSupabase } from '@/tests/helpers'

const timeout = { message: 'canceling statement due to statement timeout' }
const ROW = { id: 'tx-1', date: '2026-09-27', amount: -499, document_id: null }
const readable = {
  // One question reads the row alone, another a list of rows.
  transactions: (calls: { method: string }[]) => ({ data: calls.some((call) => call.method === 'maybeSingle') ? ROW : [ROW] }),
  categorization_templates: { data: { debit_account: '6540', credit_account: '1930', line_pattern: null } },
  invoice_inbox_items: { data: [] },
}
const book = (tables: Parameters<typeof createTableMockSupabase>[0]) =>
  autoBookByRule(createTableMockSupabase(tables).supabase as never, 'company-1', 'user-1', TX)

beforeEach(() => {
  vi.clearAllMocks()
  listVatFilingsMock.mockResolvedValue([])
  categorizeTransactionMock.mockResolvedValue({ ok: true, dryRun: false, booked: { journal_entry_id: 'je-1', journal_entry_created: true } })
})

describe('autoBookByRule, a question that cannot be read', () => {
  it('books when every question is answered with no', async () => {
    expect(await book(readable)).toEqual({ booked: true, journalEntryId: 'je-1', templateId: RULE })
  })

  it('leaves the line when the filed momsperioder cannot be read', async () => {
    listVatFilingsMock.mockRejectedValue(new Error(timeout.message))
    expect(await book(readable)).toEqual({ booked: false, reason: 'failed' })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves the line when it cannot be read whether its invoice is booked already', async () => {
    expect(await book({ ...readable, invoice_inbox_items: { data: null, error: timeout } })).toEqual({ booked: false, reason: 'failed' })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })
})
