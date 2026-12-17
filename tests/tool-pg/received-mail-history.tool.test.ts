/**
 * A received mail's history events over a real PostgREST and Postgres:
 * processing_history types its correlation and aggregate ids as uuid, and a
 * mail door's own key (`mailbox:<message id>`, `upload:<sha256>`) is none, so
 * Postgres refused every event of such a mail. The append is best effort, so
 * nothing showed it, and the unit tests' fake gateway does not type its
 * columns. Here the mail is filed by fileReceivedMail and read back by the
 * two readers of the history.
 */
import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { createToolPgClient } from './client'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createServiceClient: () => createToolPgClient() }
})

import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { readInboundMailHistory } from '@/lib/inkorg/inbound-mail-history'
import { readUnsavedArrivals } from '@/lib/inkorg/unsaved-arrivals'
import type { ReceivedMail, ReceivedMailDoor } from '@/lib/intake/received-mail'

const supabase = createToolPgClient()

const MAILBOX: ReceivedMailDoor = {
  arrivalSource: 'mailbox',
  fetchedBy: { type: 'cron', label: 'mailbox-reader' },
  historyActor: { type: 'system', id: 'mailbox-reader' },
}
const INTAKE: ReceivedMailDoor = {
  arrivalSource: 'intake_email',
  fetchedBy: { type: 'webhook', label: 'resend-inbound' },
  historyActor: { type: 'system', id: 'resend-inbound' },
}
const upload = (userId: string): ReceivedMailDoor => ({
  arrivalSource: 'upload',
  fetchedBy: { type: 'user', user_id: userId },
  historyActor: { type: 'user', id: userId },
})

/** Two files past the cap of 20, and not one the Inkorg can keep: the mail only its history tells of. */
const FILES = 22

function refusedMail(): ReceivedMail {
  return {
    provider: 'gmail',
    providerRef: 'message',
    from: 'billing@supplier.example',
    to: ['anna@company.example'],
    subject: 'Underlag',
    messageId: `<${randomUUID()}@supplier.example>`,
    receivedAt: new Date().toISOString(),
    cc: [],
    replyTo: [],
    headers: null,
    text: 'Se bifogat.',
    html: null,
    attachments: Array.from({ length: FILES }, (_, i) => ({
      id: String(i),
      filename: `arkiv-${i}.zip`,
      contentType: 'application/zip',
      contentDisposition: 'attachment',
      contentId: null,
      size: 4_000,
      download: async () => ({
        filename: `arkiv-${i}.zip`,
        contentType: 'application/zip',
        buffer: new TextEncoder().encode('PK').buffer as ArrayBuffer,
      }),
    })),
    original: null,
  }
}

async function file(door: (userId: string) => ReceivedMailDoor, dedupeKey: string) {
  const { companyId, userId } = await seedCompany()
  const target = { companyId, userId, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }
  await fileReceivedMail(supabase, { mail: refusedMail(), dedupeKey, door: door(userId), targets: [target] })
  return companyId
}

/** Gmail's own form of a message id: 16 hex digits. */
const gmailId = () => randomUUID().replace(/-/g, '').slice(0, 16)

describe('the history of a received mail', () => {
  it.each([
    { name: 'a connected mailbox', door: () => MAILBOX, ref: gmailId(), prefix: 'mailbox:' },
    { name: 'an uploaded .eml', door: upload, ref: createHash('sha256').update(randomUUID()).digest('hex'), prefix: 'upload:' },
    { name: 'the intake address', door: () => INTAKE, ref: randomUUID(), prefix: '' },
  ])('$name: the mail is listed under its own key, with the files past the cap', async ({ door, ref, prefix }) => {
    const companyId = await file(door, ref)
    const key = `${prefix}${ref}`

    const { mails } = await readInboundMailHistory(supabase, companyId, 1)
    expect(mails.map((mail) => [mail.email_id, mail.attachment_count])).toEqual([[key, FILES]])
    expect((mails[0].attachments as Array<{ outcome: string }>).every((a) => a.outcome === 'rejected')).toBe(true)

    const { arrivals } = await readUnsavedArrivals(supabase, companyId)
    expect(arrivals.map((line) => [line.email_id, line.reason, line.count, line.file_names])).toEqual([
      [key, 'over_cap', 2, ['arkiv-20.zip', 'arkiv-21.zip']],
    ])
  })
})
