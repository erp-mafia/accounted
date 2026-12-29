/**
 * The received-mail history for agents and API clients: the same rows the
 * Inkorg's Inkomna mejl panel shows, one per mail and inbox, read by
 * lib/inkorg/inbound-mail-history.ts (the panel's route reads it there too).
 * Before this an agent saw inbox items only, and a mail whose every
 * attachment was already in the inbox files no new item: the agent took the
 * mail for lost.
 *
 * Both doors: v1 (GET /inbox-items/inbound-mail) and the MCP tool
 * gnubok_list_inbound_mail (search visibility). Read-only. Like the panel,
 * it carries no sender, no subject and no address beyond the company's own
 * inbox local part: the history never stored them.
 */
import { z } from 'zod'
import {
  INBOUND_MAIL_HISTORY_DEFAULT_DAYS,
  INBOUND_MAIL_HISTORY_LIMIT,
  INBOUND_MAIL_HISTORY_MAX_DAYS,
  readInboundMailHistory,
  type InboundMailHistoryRow,
} from '@/lib/inkorg/inbound-mail-history'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const InboundMailAttachmentOut = z.object({
  attachment_id: z.string().describe('The attachment\'s id in the mail (a part of a forwarded .eml has "#n" after it).'),
  outcome: z
    .string()
    .describe(
      'filed: a new inbox item; proposed: an SIE file whose vouchers wait for a person to approve them (pending_operation_id); duplicate: the same file was already in the inbox, or already waits as a proposal, nothing new was filed (inbox_item_id or pending_operation_id is the earlier one); rejected: type, content or size refused; failed: our side, the mail may be sent again; ignored: a signature image or a mail part.',
    ),
  inbox_item_id: z
    .string()
    .nullable()
    .describe('The inbox item the attachment filed, joined (duplicate) or left as an error row (rejected, failed).'),
  pending_operation_id: z
    .string()
    .nullable()
    .describe('The staged SIE import the attachment became (proposed) or joined (duplicate).'),
  reason: z.string().nullable().describe('Why, for a rejected, ignored or duplicate attachment: e.g. unsupported_type, unreadable_content, too_large, sie_refused, signature_image, duplicate_content. A filed attachment carries already_on_verifikat when a verifikat already held the file: its item was booked at once.'),
  mime: z.string().nullable(),
})

const InboundMailOut = z.object({
  event_id: z.string().describe('The history event of this mail and inbox.'),
  email_id: z.string().describe('The mail\'s id at the mail provider, after mailbox: for a mail read from a connected mailbox, or the file\'s hash after upload: for an uploaded mail. One mail sent to two inboxes is two rows with the same email_id.'),
  occurred_at: z.string().describe('When the mail was received (ISO 8601).'),
  inbox_id: z.string().nullable().describe('The company inbox the mail reached.'),
  inbox_local_part: z
    .string()
    .nullable()
    .describe('The local part of that inbox address (before the @); null when the address was rotated away and removed.'),
  inbox_status: z.string().nullable(),
  tags: z.array(z.string()).describe('The +tags the mail was sent to (e.g. lev, ver).'),
  unknown_tag_count: z.number().int(),
  kind_hint: z.string().nullable().describe('The document kind the tags declared.'),
  tag_conflict: z.boolean().describe('The tags declared two different kinds.'),
  outcome: z
    .string()
    .describe(
      'attachments: see attachments[]; email_body: the body was filed as a document; email_body_duplicate: the same mail was filed before; no_attachments: nothing to file; rate_limited: dropped, too many mails in a short time; fan_out_capped: sent to more than five inboxes, not processed.',
    ),
  attachment_count: z.number().int(),
  inbox_item_id: z.string().nullable().describe('The inbox item a mail body became (email_body, email_body_duplicate).'),
  attachments: z.array(InboundMailAttachmentOut),
})

type InboundMail = z.infer<typeof InboundMailOut>

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** One history row as the output names it: the stored payload, ids qualified. */
function inboundMailOut(row: InboundMailHistoryRow): InboundMail {
  const attachments = Array.isArray(row.attachments) ? (row.attachments as Array<Record<string, unknown>>) : []
  return {
    event_id: row.event_id,
    email_id: row.email_id,
    occurred_at: row.occurred_at,
    inbox_id: textOrNull(row.inbox_id),
    inbox_local_part: row.inbox_local_part,
    inbox_status: row.inbox_status,
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    unknown_tag_count: typeof row.unknown_tag_count === 'number' ? row.unknown_tag_count : 0,
    kind_hint: textOrNull(row.kind_hint),
    tag_conflict: row.tag_conflict === true,
    outcome: textOrNull(row.outcome) ?? 'attachments',
    attachment_count: typeof row.attachment_count === 'number' ? row.attachment_count : attachments.length,
    inbox_item_id: textOrNull(row.inbox_item_id),
    attachments: attachments.map((attachment) => ({
      attachment_id: textOrNull(attachment.id) ?? '',
      outcome: textOrNull(attachment.outcome) ?? 'unknown',
      inbox_item_id: textOrNull(attachment.inbox_item_id),
      pending_operation_id: textOrNull(attachment.pending_operation_id),
      reason: textOrNull(attachment.reason),
      mime: textOrNull(attachment.mime),
    })),
  }
}

export const inboxItemsListInboundMail = defineOperation({
  id: 'inbox-items.list-inbound-mail',
  kind: 'read',
  scope: 'documents:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the mails the company\'s inbox addresses received, newest first, with what became of each.',
    description: `The rows of the Inkomna mejl panel in the Inkorg: one per mail and inbox received in the last days (default ${INBOUND_MAIL_HISTORY_DEFAULT_DAYS}, at most ${INBOUND_MAIL_HISTORY_MAX_DAYS}), at most ${INBOUND_MAIL_HISTORY_LIMIT}, newest first. Each says what the mail became (outcome) and, per attachment, whether it was filed, proposed (an SIE file that waits for approval), a duplicate of a file already in the inbox, rejected, failed or ignored, with the inbox item or proposal it became or joined. has_more is true when the window held more mails than were returned. No sender, subject or full address is kept.`,
    useWhen: 'A mail sent to the inbox address does not show as an inbox item: check whether it arrived and what became of it.',
    doNotUseFor: 'The inbox items themselves (GET /inbox-items) or the document archive (GET /documents).',
    pitfalls: [
      'An SIE file that was proposed leaves no inbox item: its proposal is pending_operation_id. One the import would not take is rejected with the reason sie_refused, and its error row says why.',
      'A mail whose attachments were all duplicates arrived but filed no new inbox item: its attachments name the existing item in inbox_item_id.',
      'No row for a mail means it never reached Accounted (wrong address, or stopped before delivery), not that it was rejected: rejections are rows too.',
      'One mail sent to two inboxes is two rows with the same email_id.',
    ],
    example: {
      request: { days: 30 },
      response: {
        data: {
          days: 30,
          has_more: false,
          mails: [
            {
              event_id: '7d1e…',
              email_id: '6ec3…',
              occurred_at: '2026-11-28T09:14:03Z',
              inbox_id: '2a9f…',
              inbox_local_part: 'exempel-ab-x7f2',
              inbox_status: 'active',
              tags: [],
              unknown_tag_count: 0,
              kind_hint: null,
              tag_conflict: false,
              outcome: 'attachments',
              attachment_count: 1,
              inbox_item_id: null,
              attachments: [
                { attachment_id: 'b41c…', outcome: 'duplicate', inbox_item_id: '1b2c…', pending_operation_id: null, reason: 'duplicate_content', mime: null },
              ],
            },
          ],
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      // Coerced: over v1 the window arrives in the query string.
      days: z.coerce
        .number()
        .int()
        .min(1)
        .max(INBOUND_MAIL_HISTORY_MAX_DAYS)
        .default(INBOUND_MAIL_HISTORY_DEFAULT_DAYS)
        .describe(`How many days back, 1 to ${INBOUND_MAIL_HISTORY_MAX_DAYS}; default ${INBOUND_MAIL_HISTORY_DEFAULT_DAYS}.`),
    })
    .strict(),
  output: z.object({
    days: z.number().int(),
    has_more: z.boolean(),
    mails: z.array(InboundMailOut),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/inbox-items/inbound-mail' },
  mcp: {
    name: 'gnubok_list_inbound_mail',
    title: 'List Inbound Mail',
    description:
      'Mails received at the company inbox address, newest first (default 30 days): per attachment filed, proposed (an SIE file awaiting approval), duplicate (already in the inbox, no new item), rejected, failed or ignored. Use when a sent mail is not among the inbox items.',
    keywords: [
      'inkomna mejl',
      'mejl',
      'e-post',
      'mail',
      'email',
      'inbound',
      'received mail',
      'kom mejlet fram',
      'mejlet syns inte',
      'dubblett',
      'duplicate',
      'avvisad',
      'rejected',
      'inkorgsadress',
    ],
  },
  run: async (ctx, input) => {
    try {
      const history = await readInboundMailHistory(ctx.supabase, ctx.companyId, input.days)
      return {
        ok: true,
        data: { days: history.days, has_more: history.has_more, mails: history.mails.map(inboundMailOut) },
      }
    } catch (error) {
      return { ok: false, code: 'UNKNOWN_ERROR', error }
    }
  },
})
