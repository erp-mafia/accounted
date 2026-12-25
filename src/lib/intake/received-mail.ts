/**
 * One received mail, as a mail door hands it to the Inkorg.
 *
 * What a mail becomes is decided once, whichever door it came through: its
 * attachments and, when the body is the receipt, its body as underlag; a
 * forwarded mail's parts; an SIE file as a proposal; the error rows that keep
 * a refused part visible; one history event per company; and the arrival
 * (Inkorg, Inkommande) with the whole message. The intake address (the
 * invoice-inbox extension's Resend webhook) files every mail through it, and
 * a connected mailbox is to hand its mails to the same function rather than
 * keep a copy of these rules.
 *
 * The function lives with the Inkorg's pipeline in the invoice-inbox
 * extension and is registered as that extension's `fileReceivedMail`
 * service. A door outside the extension reaches it through the registry
 * (extensionRegistry.get(INVOICE_INBOX_EXTENSION_ID)), never by importing
 * it, the way the v1 partner door reaches fileInboxDelivery
 * (lib/intake/partner-delivery.ts); without the extension there is no Inkorg
 * to file into. This module holds the shapes both sides agree on.
 *
 * Core lib: no extension imports.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { arrivalSourceRef, type ArrivalActor, type ArrivalOriginalBytes, type ArrivalSource } from '@/lib/intake/arrivals'
import type { InboxDeliveryKind } from '@/lib/intake/partner-delivery'

/**
 * Who the connected mailbox's scheduled reader is on what it records (the
 * arrival's fetched_by; extensions/general/mail/lib/mail-reader.ts): the
 * mark that tells its arrivals from the receipt hunt's in the same mailbox,
 * and the Inkorg's line about the mails it could not file
 * (lib/inkorg/unsaved-arrivals.ts).
 */
export const MAILBOX_READER_ACTOR = { type: 'cron', label: 'mailbox-reader' } as const satisfies ArrivalActor

/** The invoice-inbox registry service that files a received mail. */
export const FILE_RECEIVED_MAIL_SERVICE = 'fileReceivedMail' as const

/** A part's bytes, as its door fetched them. */
export interface ReceivedMailPartDownload {
  filename: string
  contentType: string
  buffer: ArrayBuffer
}

/** One part of the mail, as the provider lists it. */
export interface ReceivedMailAttachment {
  /**
   * The provider's id of the part, the same on every delivery of the mail:
   * the part's dedupe key. A part found inside a forwarded mail is keyed
   * `<id>#<position>`, so an id holding '#' (or '%') is stored with those
   * escaped (%23, %25): no part's key can be another's forwarded part.
   */
  id: string
  filename: string | null
  contentType: string | null
  contentDisposition: string | null
  contentId: string | null
  /** Bytes as the provider reports them; null when unknown (never taken for decoration then). */
  size: number | null
  /** The part's bytes. Called only for a part that may become a document. */
  download: () => Promise<ReceivedMailPartDownload>
}

/** The header fields a mail is filed and recorded under. */
export interface ReceivedMailHeaders {
  from: string
  to: string[]
  subject: string | null
  /** The RFC 5322 Message-ID, when the mail has one. */
  messageId: string | null
  /** ISO time the provider received the mail. */
  receivedAt: string
}

export interface ReceivedMail extends ReceivedMailHeaders {
  /** The provider that read it ('resend' for the intake address). Metadata only. */
  provider: string
  /** The provider's id of the message (Resend's email_id), for logs. */
  providerRef: string
  cc: string[]
  replyTo: string[]
  /** Every header as received; the arrival keeps a trimmed copy. */
  headers: Record<string, string> | null
  text: string | null
  /** The HTML body with its inline images as data: URIs, the form the body underlag embeds. */
  html: string | null
  /**
   * The HTML body with its `cid:` references as received, read only when a
   * small image with a content id might be one the body shows. Omit when
   * `html` keeps the `cid:` references itself.
   */
  cidHtml?: () => Promise<string | null>
  /** Every part, in the provider's order. */
  attachments: ReceivedMailAttachment[]
  /**
   * The whole message as received (.eml), for the arrival. Called at most
   * once per company whose arrival is new, so it should share one download
   * across companies. Null when the provider offers no copy.
   */
  original: (() => Promise<ArrivalOriginalBytes | null>) | null
  /**
   * The header fields as the provider's full record of the message holds
   * them, when the door read the fields above from another view of the same
   * mail: Resend's webhook event carries the ones the documents are filed
   * under, the fetched message is the record the arrival keeps. Omitted, the
   * arrival records the fields above.
   */
  record?: ReceivedMailHeaders
}

/** How the door reached one company, for the mail's history event and its arrival. */
export interface ReceivedMailRouting {
  companyId: string
  /** The intake address that received it; null for a door without one. */
  inboxId: string | null
  /** The documented address tags (+lev, +ver) the mail reached the company under. */
  tags: string[]
  /** Tags outside the documented set: counted, never stored (they are sender-typed text). */
  unknownTagCount: number
  /** The kind the sender declared; null when none, or when the tags contradict each other. */
  kindHint: InboxDeliveryKind | null
  tagConflict: boolean
}

/** A company the mail is filed for. */
export interface ReceivedMailTarget extends ReceivedMailRouting {
  /**
   * The user the inbox items and documents are filed as: the company's owner
   * for a mail door, the person for their own upload.
   */
  userId: string
}

/**
 * The doors that hand a mail to fileReceivedMail (lib/intake/sources.ts): the
 * intake address, a connected mailbox, and a saved mail a person uploads.
 */
export type ReceivedMailDoorId = Extract<ArrivalSource, 'intake_email' | 'mailbox' | 'upload'>

/**
 * Who the door is. Every row the mail becomes says it: the arrival's source,
 * the inbox items' source (inboxSourceForIntake) with the door in
 * channel_context.intake_source, the documents' upload_source (email,
 * mail_hunt, file_upload) and the actor on the history events. The intake
 * address writes what it wrote before there were other doors: no
 * channel_context, and its documents' DocumentIngested names resend-inbound.
 */
export interface ReceivedMailDoor {
  arrivalSource: ReceivedMailDoorId
  fetchedBy: ArrivalActor
  /**
   * The actor on the mail's history events and on each document's
   * DocumentIngested: the door's system actor, or the person whose own
   * upload it is (the targets' userId).
   */
  historyActor: { type: 'system' | 'user'; id: string }
  /**
   * The connected mailbox the door read the mail out of, by its address: kept
   * with each item (channel_context.mail_mailbox), so a company with several
   * mailboxes sees which one a document came from. Absent for the intake
   * address and an uploaded .eml.
   */
  mailbox?: string | null
}

export interface FileReceivedMailInput {
  mail: ReceivedMail
  /**
   * The door's own id of the mail (Resend's email_id for the intake address,
   * the provider's message id for a mailbox): a second delivery under the
   * same id files nothing twice. The arrival keeps it as it is, as its
   * source_ref: the arrival's source already names the door, so a mailbox's
   * reader and the receipt hunt record one arrival per message. Where doors
   * share a column, the id goes under the door's prefix (receivedMailKey):
   * the inbox items' resend_email_id (each part's key as
   * resend_attachment_id), the history events' ids (receivedMailHistoryId)
   * and a mailed SIE file's proposal. An id receivedMailKeyProblem refuses is
   * not filed.
   */
  dedupeKey: string
  door: ReceivedMailDoor
  /** The companies to file for, in order; a company named again is filed once, under its first naming. */
  targets: ReceivedMailTarget[]
  /** Companies the mail named past the door's fan-out cap: recorded as not processed, nothing filed. A company already among the targets is not recorded again. */
  notProcessed?: ReceivedMailRouting[]
  /**
   * Whether the door can have the mail delivered again later, asked when a
   * company is over its per-minute inbox quota. Yes: the whole mail is
   * handed back and nothing is filed or recorded for any company. No (or
   * omitted): that company's copy is dropped and recorded. The day quota
   * always drops.
   *
   * Asked too when storage or the database did not answer while the mail was
   * filed (isOutage). Yes: that error is thrown, the door has the mail
   * delivered again, and what this delivery filed is found there. No: the
   * mail leaves an error row, as for any failure on our side.
   */
  mayHandBack?: () => boolean
  /**
   * Read each document after the door has its answer: a person's upload,
   * which waits on it, as the dashboard's own upload does. Omitted, each is
   * read before the function returns (the intake address).
   */
  deferExtraction?: boolean
  /**
   * A person's upload only (the upload door): the request was already
   * charged against the company's inbox quota before its file was read, so
   * the function charges it no second time. Never derived from the mail;
   * refused for any other door.
   */
  quotaAlreadyCharged?: boolean
}

/** What became of one part, for the mail's history event (codes only). */
export interface ReceivedMailPartOutcome {
  id: string
  outcome: 'filed' | 'proposed' | 'duplicate' | 'rejected' | 'failed' | 'ignored'
  inbox_item_id?: string
  pending_operation_id?: string
  reason?: string
  mime?: string
  /** The error row this filing replaced: a redelivery's, or an overlapping delivery's (BFL 5 kap 5 §: the replacement leaves a trace). */
  replaced_item_id?: string
}

/** One part's result, as the door may answer it. */
export interface ReceivedMailPartResult {
  attachment_id: string
  inbox_item_id?: string
  /** The proposal an SIE file became, in Att godkänna; it has no inbox item. */
  pending_operation_id?: string
  error?: string
  duplicate?: boolean
}

/** What the mail became for one company. */
export interface ReceivedMailFiling {
  companyId: string
  processed: number
  /** Set when the mail did not take the attachment path: email_body, email_body_duplicate, no_attachments, rate_limited. */
  reason?: string
  /** With rate_limited: when the company's quota takes mail again, as the quota said. */
  retryAfterSec?: number
  /**
   * Parts the mail's caps left unread (its own and a forwarded mail's), when
   * any did; told to every door but the intake address.
   */
  truncated?: number
  /** The body underlag (or the one a redelivery found) when the body was filed. */
  inbox_item_id?: string
  results?: ReceivedMailPartResult[]
  attachments: ReceivedMailPartOutcome[]
}

export type FileReceivedMailResult =
  | { handedBack: false; filings: ReceivedMailFiling[] }
  /** A company was over its per-minute quota and the door may deliver the mail again: nothing was filed. */
  | { handedBack: true; retryAfterSec: number }

export type FileReceivedMail = (
  supabase: SupabaseClient,
  input: FileReceivedMailInput,
) => Promise<FileReceivedMailResult>

/**
 * A mail's key where doors share a column (the inbox items' resend_email_id;
 * the history's ids are read from it, receivedMailHistoryId): the door's own
 * id of the mail under the door's prefix (`mailbox:<message id>`). The intake address's keys are
 * Resend's email ids as they have always been stored, so a Resend retry of a
 * mail filed before there were other doors still finds it; no other door's
 * key can equal one, since only they carry a prefix. The arrival keeps the
 * bare id: its source column tells the doors apart.
 */
export function receivedMailKey(door: ReceivedMailDoorId, ref: string): string {
  return door === 'intake_email' ? ref : `${door}:${ref}`
}

/**
 * The forms one mail's Message-ID is stored in, whichever door read it: the
 * header as a door hands it on is "<id@host>" or the bare "id@host", and an
 * inbox row keeps it as it came (raw_email_payload.messageId). The same mail
 * through two doors has one Message-ID, unlike its door keys
 * (receivedMailKey), so it is what tells two doors' copies of one mail
 * apart from two mails. Empty for a mail without one.
 */
export function messageIdForms(raw: string | null | undefined): string[] {
  const trimmed = (raw ?? '').trim()
  const bare = (trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed).trim()
  // A value a PostgREST in-list cannot carry as given is no key: the door's own key stands alone then.
  if (bare === '' || /[,()"\\]/.test(bare)) return []
  return [bare, `<${bare}>`]
}

/**
 * A mail's sender as one key across doors: the address, lowercased, without
 * the display name a door may keep with it ("Butiken <kvitto@butik.se>" and
 * "kvitto@butik.se" are one sender). Null when no address can be read.
 */
export function senderAddressKey(from: string | null | undefined): string | null {
  const text = (from ?? '').trim()
  const bracketed = /<([^<>]+)>\s*$/.exec(text)
  const address = (bracketed ? bracketed[1] : text).trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : null
}

/** A door prefix, as receivedMailKey writes one. */
const DOOR_PREFIX = /^[a-z_]+:/

/** The doors that key a mail under a prefix (receivedMailKey). */
const PREFIXED_DOORS: ReadonlySet<string> = new Set<ReceivedMailDoorId>(['mailbox', 'upload'])

/**
 * The door and the arrival's own id of the mail a key names: receivedMailKey
 * read back. A key with no known door prefix is the intake address's.
 */
export function receivedMailKeyParts(key: string): { door: ReceivedMailDoorId; ref: string } {
  const colon = key.indexOf(':')
  const door = colon > 0 ? key.slice(0, colon) : ''
  if (PREFIXED_DOORS.has(door)) return { door: door as ReceivedMailDoorId, ref: key.slice(colon + 1) }
  return { door: 'intake_email', ref: key }
}

/**
 * The id a mail's history events carry as correlation and aggregate id.
 * Both columns of processing_history are uuid: the intake address's key is
 * Resend's email id, a uuid, and is stored as it is; another door's key
 * (receivedMailKey) is none, so its events carry a uuid derived from it, the
 * same on every delivery: the key's SHA-256 in RFC 9562's version 8 layout.
 * Fixed: a changed rule separates a mail from the events it already has. The
 * mail's InboundMailReceived event names the key itself in its payload
 * (mail_key).
 */
export function receivedMailHistoryId(key: string): string {
  if (receivedMailKeyParts(key).door === 'intake_email') return key
  const bytes = createHash('sha256').update(`accounted:received-mail:${key}`, 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x80
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Why a door may not file under this id of a mail, or null when it may. The
 * id is the arrival's source_ref as it is, so it must already be what the
 * arrival stores (arrivalSourceRef): an id the arrival would trim or cut is
 * one mail to the arrival and two to the inbox. The intake address's ids
 * carry no door prefix, so none can pose as another door's key.
 */
export function receivedMailKeyProblem(door: ReceivedMailDoorId, ref: string): string | null {
  if (arrivalSourceRef(ref) !== ref) return 'the id is empty, or not in the form an arrival stores it in'
  if (door === 'intake_email' && DOOR_PREFIX.test(ref)) return 'an intake address id carries a door prefix'
  return null
}

/**
 * The invoice-inbox registry service that reads a whole message as received
 * (.eml bytes) into a ReceivedMail: the one reading of a saved mail, shared by
 * a person's upload and a connected mailbox's reader. Its dedupeKey is the
 * bytes' SHA-256 and its mail names provider 'eml'; a door with an id of its
 * own for the message files under that id instead.
 */
export const RECEIVED_MAIL_FROM_EML_SERVICE = 'receivedMailFromEml' as const

export type ReceivedMailFromEml = (
  bytes: ArrayBuffer,
  fileName: string,
  now?: Date,
) => Promise<{ mail: ReceivedMail; dedupeKey: string }>

/** The invoice-inbox extension's registry services, as a mail door reads them. */
export interface ReceivedMailServices {
  [FILE_RECEIVED_MAIL_SERVICE]: FileReceivedMail
  [RECEIVED_MAIL_FROM_EML_SERVICE]: ReceivedMailFromEml
}
