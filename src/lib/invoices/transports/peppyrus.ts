import { XMLParser } from 'fast-xml-parser'
import {
  PeppolTransportError,
  PEPPOL_UPSTREAM_SHAPE_CODE,
  type PeppolDeliveryEvidence,
  type PeppolDeliveryStatus,
  type PeppolInboundDocumentType,
  type PeppolInboundListOptions,
  type PeppolInboundMessage,
  type PeppolParticipant,
  type PeppolRecipientCapability,
  type PeppolRecipientLookup,
  type PeppolRecipientRegistration,
  type PeppolRecipientRegistrationInput,
  type PeppolSubmission,
  type PeppolSubmissionReceipt,
  type PeppolTransport,
  type PeppolVerifiedEvent,
  type PeppolWebhookRequest,
} from '@/lib/invoices/peppol-transport'
import { sha256Hex } from '@/lib/invoices/peppol-delivery'
import { normalizePeppolDocumentTypeId } from '@/lib/invoices/transports/qvalia'
import { createLogger } from '@/lib/logger'

const log = createLogger('peppol/peppyrus')

export const PEPPYRUS_PROVIDER = 'peppyrus'
export const PEPPYRUS_PRODUCTION_BASE_URL = 'https://api.peppyrus.be/v1'

/** How long a Peppyrus call may take, response body included. */
const PEPPYRUS_REQUEST_TIMEOUT_MS = 20_000
/** Page size of an inbox listing when the caller sets no limit. */
const PEPPYRUS_DEFAULT_PAGE_SIZE = 50
/** Upper bound on pages read in one listing, so a huge inbox cannot loop forever. */
const PEPPYRUS_MAX_PAGES = 20

const DOCUMENT_TYPE_SCHEME = 'busdox-docid-qns'
const PROCESS_SCHEME = 'cenbii-procid-ubl'

/**
 * Peppyrus API configuration.
 *
 *   PEPPYRUS_API_KEY      API key from peppyrus.be
 *   PEPPYRUS_BASE_URL     Optional override (e.g. https://api.test.peppyrus.be/v1)
 */
export interface PeppyrusConfig {
  apiKey: string
  baseUrl?: string
}

export function readPeppyrusConfigFromEnv(env: Record<string, string | undefined> = process.env): PeppyrusConfig | null {
  const apiKey = env.PEPPYRUS_API_KEY?.trim()
  if (!apiKey) return null
  return {
    apiKey,
    baseUrl: env.PEPPYRUS_BASE_URL?.trim() || PEPPYRUS_PRODUCTION_BASE_URL,
  }
}

/** `Message` in the Peppyrus OpenAPI (https://api.peppyrus.be/v1/openapi.json). */
export interface PeppyrusMessage {
  id: string
  sender?: string
  recipient?: string
  direction?: 'IN' | 'OUT'
  folder?: 'Inbox' | 'Outbox' | 'Sent' | 'Failed'
  processType?: string
  documentType?: string
  fileContent?: string
  created?: string
  confirmed?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function shapeError(what: string): PeppolTransportError {
  return new PeppolTransportError(`Peppyrus: unexpected ${what} response`, {
    retryable: false,
    code: PEPPOL_UPSTREAM_SHAPE_CODE,
  })
}

const FOLDERS = ['Inbox', 'Outbox', 'Sent', 'Failed'] as const

/** The live API answers `sent`/`inbox` although the OpenAPI enum says `Sent`/`Inbox`. */
function readFolder(value: string | undefined): PeppyrusMessage['folder'] {
  const lower = value?.toLowerCase()
  return FOLDERS.find((folder) => folder.toLowerCase() === lower)
}

const PEPPYRUS_TIME_ZONE = 'Europe/Brussels'

/**
 * `created` comes as Belgian wall-clock time without an offset
 * ("2026-12-18 15:55:34" for 14:55:34Z). Made an ISO instant, so receivedAt and
 * acceptedAt are not an hour off and Date.parse does not depend on the host's zone.
 * A value that already carries an offset is kept as it is.
 */
export function peppyrusCreatedToIso(value: string | undefined): string | undefined {
  const m = value?.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/)
  if (!m) return value
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number)
  const wall = Date.UTC(y, mo - 1, d, h, mi, s)
  const offsetAt = (instant: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: PEPPYRUS_TIME_ZONE, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).formatToParts(instant).map((p) => [p.type, p.value]),
    )
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - instant
  }
  let instant = wall - offsetAt(wall)
  instant = wall - offsetAt(instant)
  return new Date(instant).toISOString()
}

function readMessage(value: unknown): PeppyrusMessage {
  if (!isRecord(value) || (typeof value.id !== 'string' && typeof value.id !== 'number')) {
    throw shapeError('message')
  }
  const folder = optionalString(value.folder)
  const direction = optionalString(value.direction)
  return {
    id: String(value.id),
    sender: optionalString(value.sender),
    recipient: optionalString(value.recipient),
    direction: direction === 'IN' || direction === 'OUT' ? direction : undefined,
    folder: readFolder(folder),
    processType: optionalString(value.processType),
    documentType: optionalString(value.documentType),
    fileContent: optionalString(value.fileContent),
    created: peppyrusCreatedToIso(optionalString(value.created)),
    confirmed: typeof value.confirmed === 'boolean' ? value.confirmed : undefined,
  }
}

function withScheme(scheme: string, identifier: string): string {
  return identifier.startsWith(`${scheme}::`) ? identifier : `${scheme}::${identifier}`
}

function stripProcessScheme(value: string): string {
  return value.trim().replace(/^cenbii-procid-ubl::/, '')
}

function decodeFileContent(fileContent: string | undefined): string | null {
  if (!fileContent) return null
  const xml = Buffer.from(fileContent, 'base64').toString('utf-8')
  return xml.trim().startsWith('<') ? xml : null
}

const ublXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  attributesGroupName: '$',
  textNodeName: '_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  // Character references too: senders write "If Skadef&#xF6;rs&#xE4;kring"
  // for å, ä and ö, which the five predefined entities alone leave as is.
  htmlEntities: true,
})

/**
 * Received UBL XML as the UBL-JSON the inbound archive reads
 * (peppol-inbound-ubl.ts): element text under `_`, attributes under `$`.
 */
export function peppyrusXmlToUblJson(xml: string): Record<string, unknown> {
  try {
    const parsed: unknown = ublXmlParser.parse(xml)
    return isRecord(parsed) ? parsed : {}
  } catch (error) {
    log.warn('Peppyrus received XML could not be parsed as UBL', {
      error: error instanceof Error ? error.message : String(error),
      bytes: xml.length,
    })
    return {}
  }
}

function inboundDocumentType(message: PeppyrusMessage, payload: Record<string, unknown>): PeppolInboundDocumentType {
  if ('CreditNote' in payload) return 'CreditNote'
  if ('Invoice' in payload) return 'Invoice'
  return /CreditNote-2::CreditNote/.test(message.documentType ?? '') ? 'CreditNote' : 'Invoice'
}

/**
 * Peppyrus keeps an outbound message in a folder: Outbox while queued, Sent
 * once the access point transmitted it, Failed when transmission failed.
 * Only `failed` may be terminal here (the delivery event table allows a
 * terminal event for business_accepted, business_rejected, no_route, failed).
 */
const FOLDER_STATUS: Record<'Outbox' | 'Sent' | 'Failed', { status: PeppolDeliveryStatus; terminal: boolean }> = {
  Outbox: { status: 'submission_accepted', terminal: false },
  Sent: { status: 'transport_succeeded', terminal: false },
  Failed: { status: 'failed', terminal: true },
}

/**
 * Peppyrus Peppol Access Point adapter.
 *
 * Peppyrus provides a free Peppol Access Point with a JSON API.
 * Docs: https://api.peppyrus.be/v1/openapi.json
 *
 * The published API has no operation to register a receiving participant:
 * participants are registered in the Peppyrus portal. registerRecipient links
 * such a participant to the company in Accounted (the inbound sync routes by
 * that link) after checking that the API key's organization holds it and can
 * receive (GET /organization/peppol). unregisterRecipient only ends that link;
 * the portal registration stays.
 */
export function createPeppyrusTransport(config: PeppyrusConfig): PeppolTransport {
  const { apiKey, baseUrl = PEPPYRUS_PRODUCTION_BASE_URL } = config

  async function request(path: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<unknown> {
    const { timeoutMs = PEPPYRUS_REQUEST_TIMEOUT_MS, headers, ...init } = options
    const url = `${baseUrl.replace(/\/$/, '')}${path}`
    const abortController = new AbortController()
    const timeout = setTimeout(() => abortController.abort(), timeoutMs)

    try {
      const response = await fetch(url, {
        ...init,
        signal: abortController.signal,
        headers: {
          'X-Api-Key': apiKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          ...headers,
        },
      })

      if (!response.ok) {
        // An abort while reading the error body is the timeout, not a parse failure.
        const body: unknown = await response.json().catch((error: unknown) => {
          if (abortController.signal.aborted) throw error
          return null
        })
        const message = typeof body === 'string' && body.trim()
          ? body.trim()
          : isRecord(body) && typeof body.message === 'string'
            ? body.message
            : `Peppyrus answered ${response.status}`
        log.error('Peppyrus request failed', { status: response.status, path, message })

        throw new PeppolTransportError(`Peppyrus: ${message}`, {
          retryable: response.status === 429 || response.status >= 500,
          code: `HTTP_${response.status}`,
          detail: message,
        })
      }

      if (response.status === 204) return null
      // Awaited inside the try so the timeout also covers reading the body.
      return await response.json()
    } catch (error) {
      if (abortController.signal.aborted && !(error instanceof PeppolTransportError)) {
        throw new PeppolTransportError(`Peppyrus: request timed out after ${timeoutMs} ms`, {
          retryable: true,
          code: 'TIMEOUT',
          cause: error,
        })
      }
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }

  async function getMessage(id: string): Promise<PeppyrusMessage | null> {
    const data = await request(`/message/${encodeURIComponent(id)}`)
    return data === null ? null : readMessage(data)
  }

  return {
    provider: PEPPYRUS_PROVIDER,
    tenantId: PEPPYRUS_PROVIDER,

    async registerRecipient(input: PeppolRecipientRegistrationInput): Promise<PeppolRecipientRegistration> {
      const data = await request('/organization/peppol')
      if (!isRecord(data) || !Array.isArray(data.participants)) throw shapeError('organization peppol')
      const wanted = `${input.participant.scheme}:${input.participant.identifier}`.toLowerCase()
      const participant = data.participants
        .filter(isRecord)
        .find((p) => optionalString(p.participantId)?.trim().toLowerCase() === wanted)
      if (!participant) {
        const detail = `${wanted} is not a participant of this Peppyrus account; register it in the Peppyrus portal first`
        throw new PeppolTransportError(`Peppyrus: ${detail}`, { retryable: false, code: 'PEPPYRUS_PARTICIPANT_NOT_ON_ACCOUNT', detail })
      }
      if (participant.canReceive !== true) {
        const detail = `${wanted} cannot receive yet in Peppyrus (canReceive is false)`
        throw new PeppolTransportError(`Peppyrus: ${detail}`, { retryable: false, code: 'PEPPYRUS_PARTICIPANT_CANNOT_RECEIVE', detail })
      }
      return { status: 'registered', participant: input.participant, providerAccountReference: null, raw: participant }
    },

    async unregisterRecipient(_participant: PeppolParticipant): Promise<void> {
      // Nothing to call: the portal owns the registration; Accounted drops its link.
    },

    async lookupRecipient(participant: PeppolParticipant): Promise<PeppolRecipientLookup> {
      const query = new URLSearchParams({ participantId: `${participant.scheme}:${participant.identifier}` })
      let data: unknown
      try {
        data = await request(`/peppol/lookup?${query.toString()}`)
      } catch (error) {
        if (error instanceof PeppolTransportError && error.code === 'HTTP_404') {
          return {
            reachable: false,
            participant,
            reasonCode: 'NOT_FOUND',
            checkedAt: new Date().toISOString(),
          }
        }
        throw error
      }

      if (!isRecord(data)) throw shapeError('lookup')
      const services = Array.isArray(data.services) ? data.services : []
      const capabilities: PeppolRecipientCapability[] = services
        .filter(isRecord)
        .map((service) => ({
          documentTypeId: normalizePeppolDocumentTypeId(optionalString(service.documentType) ?? ''),
          processId: stripProcessScheme(optionalString(service.process) ?? ''),
        }))
        .filter((capability) => capability.documentTypeId)

      return {
        reachable: true,
        participant,
        capabilities,
        checkedAt: new Date().toISOString(),
      }
    },

    async submit(submission: PeppolSubmission): Promise<PeppolSubmissionReceipt> {
      const body = {
        sender: `${submission.sender.scheme}:${submission.sender.identifier}`,
        recipient: `${submission.recipient.scheme}:${submission.recipient.identifier}`,
        documentType: withScheme(DOCUMENT_TYPE_SCHEME, submission.documentTypeId),
        processType: withScheme(PROCESS_SCHEME, submission.processId),
        fileContent: Buffer.from(submission.document, 'utf-8').toString('base64'),
      }

      const message = readMessage(await request('/message', {
        method: 'POST',
        body: JSON.stringify(body),
      }))

      return {
        provider: PEPPYRUS_PROVIDER,
        providerSubmissionId: message.id,
        idempotencyKey: submission.idempotencyKey,
        tenantReference: submission.tenantReference,
        acceptedAt: message.created ?? new Date().toISOString(),
      }
    },

    async verifyWebhook(_request: PeppolWebhookRequest): Promise<PeppolVerifiedEvent[]> {
      // The published Peppyrus API has no webhooks; delivery status is polled.
      return []
    },

    async retrieveEvidence(_providerSubmissionId: string): Promise<PeppolDeliveryEvidence[]> {
      // Peppyrus publishes no delivery evidence (no AS4 receipt or MLR endpoint).
      return []
    },

    async pollDeliveryStatus(providerSubmissionId: string): Promise<PeppolVerifiedEvent[]> {
      const message = await getMessage(providerSubmissionId)
      if (!message || !message.folder || message.folder === 'Inbox') return []

      const mapped = FOLDER_STATUS[message.folder]
      const { fileContent: _fileContent, ...rawPayload } = message

      return [{
        provider: PEPPYRUS_PROVIDER,
        providerTenantId: PEPPYRUS_PROVIDER,
        providerSubmissionId,
        providerEventId: `${providerSubmissionId}:${message.folder}`,
        idempotencyKey: null,
        eventCode: message.folder,
        normalizedStatus: mapped.status,
        isTerminal: mapped.terminal,
        detail: null,
        occurredAt: new Date().toISOString(),
        rawPayload: { ...rawPayload },
        // Stable per state, so a repeated poll of the same state dedupes.
        eventSha256: sha256Hex(`${PEPPYRUS_PROVIDER}:${providerSubmissionId}:${message.folder}`),
        verificationMethod: 'poll',
      }]
    },

    async listInboundDocuments(options: PeppolInboundListOptions): Promise<PeppolInboundMessage[]> {
      const limit = options.limit && options.limit > 0 ? options.limit : undefined
      const perPage = Math.min(limit ?? PEPPYRUS_DEFAULT_PAGE_SIZE, PEPPYRUS_DEFAULT_PAGE_SIZE)
      const receivedAfter = options.receivedAfter ? Date.parse(options.receivedAfter) : Number.NaN
      const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : null
      const documents: PeppolInboundMessage[] = []

      // Listing does not confirm anything: a document the caller fails to
      // archive is listed again next run (the caller dedupes by id).
      for (let page = 1; page <= PEPPYRUS_MAX_PAGES; page++) {
        const remainingMs = deadline === null ? undefined : deadline - Date.now()
        if (remainingMs !== undefined && remainingMs <= 0) break

        const params = new URLSearchParams({ folder: 'INBOX', page: String(page), perPage: String(perPage) })
        if (!options.includeRead) params.set('confirmed', 'false')

        const data = await request(`/message/list?${params.toString()}`, { timeoutMs: remainingMs })
        if (!isRecord(data) || !Array.isArray(data.items)) throw shapeError('message list')

        for (const item of data.items) {
          const message = readMessage(item)
          if (!Number.isNaN(receivedAfter) && message.created && Date.parse(message.created) <= receivedAfter) continue

          const xml = decodeFileContent(message.fileContent)
          const payload = xml ? peppyrusXmlToUblJson(xml) : {}
          const documentType = inboundDocumentType(message, payload)
          if (documentType !== options.documentType) continue

          documents.push({
            provider: PEPPYRUS_PROVIDER,
            providerDocumentId: message.id,
            documentType,
            payload,
            receivedAt: message.created ?? null,
          })
          if (limit !== undefined && documents.length >= limit) return documents
        }

        const meta = isRecord(data.meta) ? data.meta : {}
        const pages = typeof meta.pages === 'number' ? meta.pages : page
        if (page >= pages || data.items.length === 0) break
      }

      return documents
    },

    async fetchInboundDocumentXml(providerDocumentId: string): Promise<string | null> {
      const message = await getMessage(providerDocumentId)
      return decodeFileContent(message?.fileContent)
    },
  }
}
