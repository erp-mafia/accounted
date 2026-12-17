import {
  PeppolTransportError,
  type PeppolDeliveryEvidence,
  type PeppolInboundMessage,
  type PeppolParticipant,
  type PeppolRecipientLookup,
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

  async function request(path: string, options: RequestInit = {}) {
    const url = `${baseUrl.replace(/\/$/, '')}${path}`
    const response = await fetch(url, {
      ...options,
      headers: {
        'Authorization': apiKey,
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
  }

  return {
    provider: PEPPYRUS_PROVIDER,
    tenantId: PEPPYRUS_PROVIDER,

    async lookupRecipient(participant: PeppolParticipant): Promise<PeppolRecipientLookup> {
      try {
        // GET /peppol/lookup/{scheme}/{id}
        const data = await request(`/peppol/lookup/${participant.scheme}/${participant.identifier}`)
        
        // Based on common patterns and Java client hints. 
        // reachable: true if the lookup succeeded.
        return {
          reachable: true,
          participant,
          capabilities: (data.document_types || []).map((dt: any) => ({
            documentTypeId: dt.document_type_id || dt.documentTypeId,
            processId: dt.process_id || dt.processId,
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
      // Map Accounted document type ID to Peppyrus document_type
      const isCreditNote = submission.documentTypeId.toLowerCase().includes('creditnote')
      const documentType = isCreditNote ? 'CREDIT_NOTE' : 'INVOICE'
      
      const body = {
        sender: `${submission.sender.scheme}:${submission.sender.identifier}`,
        receiver: `${submission.recipient.scheme}:${submission.recipient.identifier}`,
        document_type: documentType,
        document: Buffer.from(submission.document).toString('base64'),
      }

      const data = await request('/messages', {
        method: 'POST',
        body: JSON.stringify(body),
      })

      return {
        provider: PEPPYRUS_PROVIDER,
        providerSubmissionId: String(data.id),
        idempotencyKey: submission.idempotencyKey,
        tenantReference: submission.tenantReference,
        acceptedAt: new Date().toISOString(),
      }
    },

    async verifyWebhook(_request: PeppolWebhookRequest): Promise<PeppolVerifiedEvent[]> {
      // Peppyrus webhook support expected but not fully documented in search.
      // Returning empty for now; the system will rely on polling if implemented.
      return []
    },

    async retrieveEvidence(_providerSubmissionId: string): Promise<PeppolDeliveryEvidence[]> {
      return []
    },

    async listInboundDocuments(options) {
      const params = new URLSearchParams()
      params.append('folder', 'INBOX')
      if (options.limit) params.append('perPage', options.limit.toString())
      
      const data = await request(`/messages?${params.toString()}`)
      
      // Mappers for inbound documents
      return (data.data || []).map((msg: any) => ({
        provider: PEPPYRUS_PROVIDER,
        providerDocumentId: String(msg.id),
        documentType: msg.document_type === 'CREDIT_NOTE' ? 'CreditNote' : 'Invoice',
        payload: msg.payload || {}, 
        receivedAt: msg.created_at || null,
      }))
    },
    
    async fetchInboundDocumentXml(providerDocumentId: string): Promise<string | null> {
      const data = await request(`/messages/${providerDocumentId}`)
      if (data && data.document) {
        return Buffer.from(data.document, 'base64').toString('utf-8')
      }
      return null
    }
  }
}
