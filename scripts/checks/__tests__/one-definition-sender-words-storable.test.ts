/**
 * The sender-words-storable guard catches a door that writes a sender's words
 * as they came, and leaves the doors that make them storable, the reads and
 * the types alone.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/sender-words-storable.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('sender-words-storable', () => {
  it.each([
    'email_from: message.from,',
    "email_subject: envelope.subject?.slice(0, 200) ?? null,",
    '.insert({ company_id: companyId, email_body_text: mail.text })',
    "body_text: msg.type === 'text' ? msg.text : null,",
    'row.email_from = message.from',
    'email_from: `${message.name} <${message.address}>`,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'email_from: storableText(message.from),',
    'email_subject: item.email_subject,',
    'row.email_from = storableText(message.from)',
    'if (row.email_from === message.from) return row',
    'email_from: text(item.email_from),',
    'email_body_text: null,',
    'email_from: string | null',
    'email_subject: z.string().nullable(),',
    "email_from: 'kvitto@butik.example',",
    'email_subject: `Ditt kvitto`,',
    ".select('id, email_from, email_subject, email_body_text')",
    "'actor_type, email_from:removed_item->>email_from'",
    '.update({ body_text: null, raw_payload: null })',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
