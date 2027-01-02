import { describe, it, expect } from 'vitest'
import { leavesAccountsOutMessage } from '@/lib/import/opening-balance/existing'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { closedByRefusalReason, halfDoneOutcome, personRefusalText, readApprovalRefusal, refusalForPerson, stripAgentWording } from '../approval-refusal'

describe('stripAgentWording', () => {
  it('drops a tool name in brackets and keeps its sentence', () => {
    expect(stripAgentWording('Matcha banktransaktionen mot fakturan (gnubok_match_transaction_to_invoice) i stället.')).toBe(
      'Matcha banktransaktionen mot fakturan i stället.',
    )
  })

  it('drops the sentence that names an argument, a tool or a raw code', () => {
    expect(stripAgentWording('Betalningen är redan bokförd. Kör om med allow_duplicate=true bara om det är en separat betalning.')).toBe(
      'Betalningen är redan bokförd.',
    )
    expect(stripAgentWording('Använd accounted_credit_invoice i stället.')).toBe('')
    expect(stripAgentWording('ENTRY_NOT_OPEN')).toBe('')
  })

  it('leaves a sentence for a person untouched, amounts and dates included', () => {
    const sentence = 'Fakturan på 1 234,50 kr förföll 2026-10-31. Den kan inte skickas igen.'
    expect(stripAgentWording(sentence)).toBe(sentence)
  })

  it('answers empty for nothing', () => {
    expect(stripAgentWording(null)).toBe('')
    expect(stripAgentWording(undefined)).toBe('')
  })
})

describe('personRefusalText', () => {
  it('is the Swedish sentence, or null for English and for agent wording only', () => {
    expect(personRefusalText('Underlaget är redan bokfört.')).toBe('Underlaget är redan bokfört.')
    expect(personRefusalText('Credit notes must be issued through the invoice send flow')).toBeNull()
    expect(personRefusalText('kör om med allow_duplicate=true')).toBeNull()
  })
})

describe('refusalForPerson', () => {
  it("is the executor's sentence for a person, else the one for the status", () => {
    const conflict = getErrorMessage(null, { statusCode: 409 })
    expect(refusalForPerson('Verifikationen hittades inte.', 404)).toBe('Verifikationen hittades inte.')
    expect(refusalForPerson('Ingen koppling kunde göras: ENTRY_NOT_OPEN', 409)).toBe(conflict)
    expect(refusalForPerson('Resource already deleted', 409)).toBe(conflict)
    expect(refusalForPerson(null, 409)).toBe(conflict)
  })
})

describe('readApprovalRefusal', () => {
  it('reads the structured envelope: code, Swedish message, closed, details', () => {
    const refusal = readApprovalRefusal(
      { error: { code: 'INBOX_ITEM_ALREADY_BOOKED', message: 'Underlaget är redan bokfört.', details: { operation_status: 'rejected', journal_entry_id: 'je-1' } } },
      409,
    )
    expect(refusal).toMatchObject({ code: 'INBOX_ITEM_ALREADY_BOOKED', message: 'Underlaget är redan bokfört.', closed: true })
    expect(refusal.details.journal_entry_id).toBe('je-1')
  })

  it('names the accounts an opening balance leaves out, not only that there are some (#5524)', () => {
    const message = personRefusalText(leavesAccountsOutMessage(['1510', '2440']))
    expect(readApprovalRefusal({ error: { code: 'OB_LEAVES_ACCOUNTS_OUT', message } }, 409).message).toBe(
      'Räkenskapsåret öppnar med saldon på konton som verifikationen inte har med: 1510, 2440. ' +
        'Ett år öppnar bara med raderna i sin ingående balans, så de kontona skulle börja på noll.',
    )
  })

  it('reads the plain answer with operation_status beside the sentence', () => {
    expect(readApprovalRefusal({ error: 'Fakturan kunde inte hittas.', operation_status: 'rejected' }, 404)).toMatchObject({
      code: null,
      message: 'Fakturan kunde inte hittas.',
      closed: true,
    })
  })

  it('is not closed while the proposal is pending, or when the route did not say', () => {
    expect(readApprovalRefusal({ error: { code: 'SKATTEVERKET_NOT_CONNECTED', message: 'Sessionen har gått ut.', details: { operation_status: 'pending' } } }, 401).closed).toBe(false)
    expect(readApprovalRefusal({ error: 'Unauthorized' }, 401).closed).toBe(false)
    expect(readApprovalRefusal(null, 500).closed).toBe(false)
  })

  it('counts a partial commit as closed', () => {
    expect(readApprovalRefusal({ error: 'Något gick fel.', operation_status: 'failed_partial' }, 500).closed).toBe(true)
  })
})

describe('closedByRefusalReason', () => {
  it('is the stored reason of a proposal a refused approval closed, without agent wording', () => {
    expect(
      closedByRefusalReason({
        status: 'rejected',
        rejection_category: 'failed',
        result_data: { auto_rejected: true, reason: 'Fakturan är redan betald. Kör om med allow_duplicate=true.' },
      }),
    ).toBe('Fakturan är redan betald.')
    expect(
      closedByRefusalReason({ status: 'rejected', rejection_category: 'failed', result_data: { error: 'Underlaget kunde inte läsas.', http_status: 500 } }),
    ).toBe('Underlaget kunde inte läsas.')
  })

  it('is null for a person\'s rejection, an expiry, and an unreadable reason', () => {
    expect(closedByRefusalReason({ status: 'rejected', rejection_category: 'other', result_data: { reason: 'Fel konto.' } })).toBeNull()
    expect(closedByRefusalReason({ status: 'rejected', rejection_category: 'expired', result_data: { auto_rejected: true, reason: 'expired' } })).toBeNull()
    expect(closedByRefusalReason({ status: 'rejected', rejection_category: 'failed', result_data: { error: 'duplicate key value violates unique constraint', threw: true } })).toBeNull()
    expect(closedByRefusalReason({ status: 'committed', rejection_category: null, result_data: {} })).toBeNull()
  })
})

describe('halfDoneOutcome', () => {
  it('gives the reason the person got and the verifikat that were posted, by no internal name', () => {
    expect(
      halfDoneOutcome({
        status: 'failed_partial',
        result_data: {
          error: 'Redan bokfört: A12, A13. Det ska inte bokföras igen.',
          posted_ids: {
            depreciation_a1: 'je-1',
            depreciation_a2: 'je-2',
            journal_entry_id: 'je-2',
            document_id: 'doc-1',
          },
        },
      }),
    ).toEqual({ reason: 'Redan bokfört: A12, A13. Det ska inte bokföras igen.', postedEntryIds: ['je-1', 'je-2'] })
  })

  // It asks the person to check in the books what was booked, and opened none of these.
  it.each([
    ['the invoice a credit booked first', { credit_note_id: 'inv-2', original_invoice_id: 'inv-1', original_journal_entry_id: 'je-1' }],
    ['the verifikat a salary correction reversed', { reversed_journal_entry_id_1: 'je-1', reversed_journal_entry_id_2: 'je-2' }],
    ['the invoices a batch booked first', { 'registration:si-1': 'je-1', 'sale:inv-1': 'je-2' }],
    ['the one nobody could tie or reverse', { booked_1: 'je-9', not_linked_1: 'je-1' }],
    ['the one a cut-off left to correct', { 'carry_inv-1': 'je-9', 'carry_inv-2': 'je-1', 'not_linked_inv-2': 'je-1' }],
    ['the payments a cut-off corrected', { 'carry_inv-1': 'je-9', 'correction_je-cash': 'je-1' }],
  ])('opens %s', (_case, posted) => {
    const ids = Object.values(posted).filter((id) => /^je-[12]$/.test(id))
    expect(halfDoneOutcome({ status: 'failed_partial', result_data: { posted_ids: posted } }).postedEntryIds).toEqual([...new Set(ids)])
  })

  it('opens nothing that is no verifikat', () => {
    const posted = { invoice_id: 'inv-1', corrected_salary_run_id: 'run-1', rattelse_log_ids: 'log-1,log-2', accounts_changed: '1930' }
    expect(halfDoneOutcome({ status: 'failed_partial', result_data: { posted_ids: posted } }).postedEntryIds).toEqual([])
  })

  it('leaves out a reason written for an agent, and says nothing of another outcome', () => {
    const stored = { error: 'The sale is booked, but the match stopped after it', posted_ids: { journal_entry_id: 'je-1' } }
    expect(halfDoneOutcome({ status: 'failed_partial', result_data: stored })).toEqual({ reason: null, postedEntryIds: ['je-1'] })
    expect(halfDoneOutcome({ status: 'rejected', result_data: stored })).toEqual({ reason: null, postedEntryIds: [] })
    expect(halfDoneOutcome({ status: 'failed_partial', result_data: null })).toEqual({ reason: null, postedEntryIds: [] })
  })
})
