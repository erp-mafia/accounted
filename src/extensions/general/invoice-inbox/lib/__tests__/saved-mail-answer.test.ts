import { describe, expect, it } from 'vitest'
import { savedMailAnswer } from '../saved-mail'

const filing = (over: Partial<Parameters<typeof savedMailAnswer>[0]> = {}) => ({ companyId: 'c', processed: 1, attachments: [], ...over })

describe('savedMailAnswer', () => {
  it('says a mail whose every file the company had already is already had, not uploaded', () => {
    const answer = savedMailAnswer(filing({ results: [{ attachment_id: 'a', inbox_item_id: 'i1', duplicate: true }] }))
    expect(answer).toMatchObject({ inbox_item_ids: ['i1'], nothing_to_file: false, already_had: true })
  })

  it('says the same of a body receipt found again', () => {
    expect(savedMailAnswer(filing({ reason: 'email_body_duplicate', inbox_item_id: 'i1' })).already_had).toBe(true)
  })

  it('counts a mail that filed one new file among old ones as uploaded', () => {
    const answer = savedMailAnswer(
      filing({ results: [{ attachment_id: 'a', inbox_item_id: 'i1', duplicate: true }, { attachment_id: 'b', inbox_item_id: 'i2' }] }),
    )
    expect(answer).toMatchObject({ inbox_item_ids: ['i1', 'i2'], already_had: false })
  })

  it('never calls an empty mail or a proposal already had', () => {
    expect(savedMailAnswer(filing()).already_had).toBe(false)
    expect(savedMailAnswer(filing({ results: [{ attachment_id: 'a', pending_operation_id: 'p1' }] })).already_had).toBe(false)
  })
})
