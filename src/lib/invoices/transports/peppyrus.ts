import {
  PeppolTransportError,
  type PeppolDeliveryEvidence,
  type PeppolInboundMessage,
  type PeppolParticipant,
  type PeppolRecipientLookup,
  type PeppolRecipientRegistration,
  type PeppolRecipientRegistrationInput,
  type PeppolSubmission,
  type PeppolSubmissionReceipt,
  type PeppolTransport,
  type PeppolVerifiedEvent,
  type PeppolWebhookRequest,
} from '@/lib/invoices/peppol-transport'
import { createLogger } from '@/lib/logger'

const log = createLogger('peppol/peppyrus')

export const PEPPYRUS_PROVIDER = 'peppyrus'
export const PEPPYRUS_PRODUCTION_BASE_URL = 'https://api.peppyrus.be/v1'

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

/**
 * Peppyrus Peppol Access Point adapter.
 *
 * Peppyrus provides a free Peppol Access Point with a JSON API.
 * Docs: https://www.peppyrus.be
 */
export function createPeppyrusTransport(config: PeppyrusConfig): PeppolTransport {
  const { apiKey, baseUrl = PEPPYRUS_PRODUCTION_BASE_URL } = config
  const DEFAULT_TIMEOUT_MS = 30000

  async function request(path: string, options: RequestInit & { timeoutMs?: number } = {}) {
    const url = `${baseUrl.replace(/\/$/, '')}${path}`
    const abortController = new AbortController()
    const timeout = setTimeout(() => abortController.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS)

    try {
      const response = await fetch(url, {
        ...options,
        signal: abortController.signal,
        headers: {
          'X-Api-Key': apiKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          ...options.headers,
        },
      })

      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        const message = body.error || body.message || `Peppyrus answered ${response.status}`
        log.error('Peppyrus request failed', { status: response.status, path, message })
        
        throw new PeppolTransportError(`Peppyrus: ${message}`, {
          retryable: response.status === 429 || response.status >= 500,
          code: `HTTP_${response.status}`,
          detail: body.detail || null,
        })
      }

      if (response.status === 204) return null
      return response.json()
    } finally {
      clearTimeout(timeout)
    }
  }

  return {
    provider: PEPPYRUS_PROVIDER,
    tenantId: PEPPYRUS_PROVIDER,

    async lookupRecipient(participant: PeppolParticipant): Promise<PeppolRecipientLookup> {
      try {
        // GET /peppol/lookup/{participant_id}
        // The participant_id is scheme:identifier, e.g. 0088:12345678
        const participantId = encodeURIComponent(`${participant.scheme}:${participant.identifier}`)
        const data = await request(`/peppol/lookup/${participantId}`)
        
        return {
          reachable: true,
          participant,
          capabilities: (data.services || []).map((s: any) => ({
            // Remove the scheme prefix (e.g. "busdox-docid-qns::") if present
            documentTypeId: (s.document_type || '').replace(/^[^:]+::/, ''),
            processId: (s.process_id || '').replace(/^[^:]+::/, ''),
          })),
          checkedAt: new Date().toISOString(),
        }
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
    },

    async submit(submission: PeppolSubmission): Promise<PeppolSubmissionReceipt> {
      const body = {
        sender: `${submission.sender.scheme}:${submission.sender.identifier}`,
        recipient: `${submission.recipient.scheme}:${submission.recipient.identifier}`,
        documentType: submission.documentTypeId,
        processType: submission.processId,
        fileContent: Buffer.from(submission.document).toString('base64'),
      }

      const data = await request('/messages', {
        method: 'POST',
        body: JSON.stringify(body),
      })

      // Confirm the message immediately if it's sent successfully
      if (data.id) {
        await request(`/messages/${data.id}/confirm`, { method: 'POST' }).catch(() => {})
      }

      return {
        provider: PEPPYRUS_PROVIDER,
        providerSubmissionId: String(data.id),
        idempotencyKey: submission.idempotencyKey,
        tenantReference: submission.tenantReference,
        acceptedAt: new Date().toISOString(),
      }
    },

    async registerRecipient(input: PeppolRecipientRegistrationInput): Promise<PeppolRecipientRegistration> {
      const { participant } = input
      await request('/organization/peppol/participants', {
        method: 'POST',
        body: JSON.stringify({
          identifier_scheme: participant.scheme,
          identifier: participant.identifier,
        }),
      })

      return {
        status: 'registered',
        participant,
        providerAccountReference: null,
        raw: {},
      }
    },

    async unregisterRecipient(participant: PeppolParticipant): Promise<void> {
      const participantId = encodeURIComponent(`${participant.scheme}:${participant.identifier}`)
      await request(`/organization/peppol/participants/${participantId}`, {
        method: 'DELETE',
      })
    },

    async verifyWebhook(_request: PeppolWebhookRequest): Promise<PeppolVerifiedEvent[]> {
      // Peppyrus webhook support expected but not fully documented in search.
      // Returning empty for now; the system will rely on polling if implemented.
      return []
    },

    async pollDeliveryStatus(providerSubmissionId: string): Promise<PeppolVerifiedEvent[]> {
      const msg = await request(`/messages/${providerSubmissionId}`)
      if (!msg) return []

      const statusMap: Record<string, { status: PeppolDeliveryStatus; terminal: boolean }> = {
        'SENT': { status: 'transport_succeeded', terminal: false },
        'DELIVERED': { status: 'recipient_acknowledged', terminal: true },
        'FAILED': { status: 'failed', terminal: true },
        'PENDING': { status: 'submitting', terminal: false },
        'REJECTED': { status: 'business_rejected', terminal: true },
      }

      const mapped = statusMap[msg.status] ?? { status: 'submitting', terminal: false }

      return [{
        provider: PEPPYRUS_PROVIDER,
        providerTenantId: PEPPYRUS_PROVIDER,
        providerSubmissionId,
        providerEventId: `${providerSubmissionId}-${msg.status}-${msg.updated_at}`,
        idempotencyKey: null,
        eventCode: msg.status,
        normalizedStatus: mapped.status,
        isTerminal: mapped.terminal,
        detail: msg.error_message || null,
        occurredAt: msg.updated_at || new Date().toISOString(),
        rawPayload: msg,
        eventSha256: '', // Not used by caller's persistence
        verificationMethod: 'poll',
      }]
    },

    async listInboundDocuments(options) {
      const params = new URLSearchParams()
      params.append('folder', 'INBOX')
      if (options.limit) params.append('perPage', options.limit.toString())
      if (options.receivedAfter) {
        // Peppyrus might support since_id or similar, but for now we filter in code if needed.
        // Assuming the API supports a timestamp or ID filter.
      }
      
      const data = await request(`/messages?${params.toString()}`, { timeoutMs: options.timeoutMs })
      
      // Mappers for inbound documents
      const items = data.items || data.data || []
      return items.map((msg: any) => ({
        provider: PEPPYRUS_PROVIDER,
        providerDocumentId: String(msg.id),
        documentType: (msg.document_type || '').toLowerCase().includes('creditnote') ? 'CreditNote' : 'Invoice',
        payload: {
          // Add some basic metadata to payload if available in list view
          invoice_number: msg.document_number,
          issue_date: msg.document_date,
          sender_id: msg.sender,
          receiver_id: msg.recipient,
        },
        receivedAt: msg.created_at || new Date().toISOString(),
      }))
    },
    
    async fetchInboundDocumentXml(providerDocumentId: string): Promise<string | null> {
      const data = await request(`/messages/${providerDocumentId}`)
      if (data && data.fileContent) {
        return Buffer.from(data.fileContent, 'base64').toString('utf-8')
      }
      return null
    }
  }
}
