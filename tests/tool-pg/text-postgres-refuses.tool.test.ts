/**
 * Text from outside that holds a character the database refuses, over a real
 * PostgREST and Postgres. A mail whose text held U+0000 was lost on it: the
 * receipt's row was refused, and so was the error row meant to show that,
 * with nobody reading the answer. The unit tests' databases only play the
 * refusal; here the answer to what can be stored is the database's own.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { createToolPgClient } from './client'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { storableJson, storableText } from '@/lib/invariants/storable-text'

const supabase = createToolPgClient()

async function insertItem(columns: { email_subject?: string; raw_email_payload?: unknown }) {
  const { companyId, userId } = await seedCompany()
  return supabase
    .from('invoice_inbox_items')
    .insert({ company_id: companyId, user_id: userId, status: 'error', source: 'email', ...columns })
    .select('email_subject, raw_email_payload')
    .single()
}

const isSurrogate = (code: number) => code >= 0xd800 && code <= 0xdfff
const char = (code: number) => String.fromCharCode(code)

describe('a character the database refuses', () => {
  it.each([
    ['U+0000', char(0)],
    ['the first half of a surrogate pair', char(0xd83d)],
    ['the second half of one', char(0xde00)],
  ])('%s: the row is refused, in text and in jsonb, and stored as storableText and storableJson make it', async (_name, held) => {
    const subject = `Kvitto${held}`
    expect((await insertItem({ email_subject: subject })).error).not.toBeNull()
    expect((await insertItem({ raw_email_payload: { subject } })).error).not.toBeNull()

    const { data, error } = await insertItem({ email_subject: storableText(subject), raw_email_payload: storableJson({ subject }) })
    expect(error).toBeNull()
    const stored = held === char(0) ? 'Kvitto' : `Kvitto${char(0xfffd)}`
    expect(data).toEqual({ email_subject: stored, raw_email_payload: { subject: stored } })
  })

  it('no other character is refused', async () => {
    const others = Array.from({ length: 0x10000 }, (_, code) => code).filter((code) => code !== 0 && !isSurrogate(code)).map(char)
    const { data, error } = await insertItem({ email_subject: others.join(''), raw_email_payload: { others } })
    expect(error).toBeNull()
    expect(data?.email_subject === others.join('')).toBe(true)
    expect((data?.raw_email_payload as { others: string[] }).others.every((c, i) => c === others[i])).toBe(true)
  })
})

describe('a mail that holds one', () => {
  // No storage here, so the receipt itself cannot be filed: what is left to show for the mail is its error row.
  it('keeps the error row that shows it in the Inkorg', async () => {
    const { companyId, userId } = await seedCompany()
    await fileReceivedMail(supabase, {
      mail: {
        provider: 'gmail',
        providerRef: 'message',
        from: `Butiken${char(0)} <kvitto@butik.example>`,
        to: ['anna@company.example'],
        subject: `Ditt kvitto${char(0)}`,
        messageId: `<${randomUUID()}@butik.example>`,
        receivedAt: new Date().toISOString(),
        cc: [],
        replyTo: [],
        headers: null,
        text: `Kvitto order 4711${char(0)}\nTotalt 1 188,00 kr\nBetalt med kort`,
        html: null,
        attachments: [],
        original: null,
      },
      dedupeKey: randomUUID().replace(/-/g, '').slice(0, 16),
      door: {
        arrivalSource: 'mailbox',
        fetchedBy: { type: 'cron', label: 'mailbox-reader' },
        historyActor: { type: 'system', id: 'mailbox-reader' },
      },
      targets: [{ companyId, userId, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
    })

    const { data, error } = await supabase
      .from('invoice_inbox_items')
      .select('status, email_from, email_subject, email_body_text')
      .eq('company_id', companyId)
    expect(error).toBeNull()
    expect(data).toEqual([
      {
        status: 'error',
        email_from: 'Butiken <kvitto@butik.example>',
        email_subject: 'Ditt kvitto',
        email_body_text: 'Kvitto order 4711\nTotalt 1 188,00 kr\nBetalt med kort',
      },
    ])
  })
})
