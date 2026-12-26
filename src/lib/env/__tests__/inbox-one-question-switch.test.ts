import { describe, expect, it } from 'vitest'
import { isInboxOneQuestionEnabled } from '../inbox-one-question-switch'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const SORTER_ON = { INFLOW_SORTER_COMPANY_IDS: '*', ATT_GORA_LIST_COMPANY_IDS: '*', BOOKING_SCREEN_COMPANY_IDS: '*' }

describe('isInboxOneQuestionEnabled', () => {
  it('is on for the companies it names, where the inflow sorter is on', () => {
    expect(isInboxOneQuestionEnabled(A, { ...SORTER_ON, INBOX_ONE_QUESTION_COMPANY_IDS: A })).toBe(true)
    expect(isInboxOneQuestionEnabled(B, { ...SORTER_ON, INBOX_ONE_QUESTION_COMPANY_IDS: A })).toBe(false)
  })

  it('is off without the sorter: its answers move items out of the Inkorg as the sorter does', () => {
    expect(isInboxOneQuestionEnabled(A, { INBOX_ONE_QUESTION_COMPANY_IDS: A })).toBe(false)
  })

  it('is off while unset, and without a company', () => {
    expect(isInboxOneQuestionEnabled(A, SORTER_ON)).toBe(false)
    expect(isInboxOneQuestionEnabled(null, { ...SORTER_ON, INBOX_ONE_QUESTION_COMPANY_IDS: '*' })).toBe(false)
  })
})
