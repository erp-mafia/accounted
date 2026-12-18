import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createPeppyrusTransport,
  readPeppyrusConfigFromEnv,
} from '@/lib/invoices/transports/peppyrus'
import {
  PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
  PEPPOL_BIS_BILLING_PROFILE_ID,
} from '@/lib/invoices/peppol-bis-billing'

const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => logMock }))

describe('Peppyrus Transport', () => {
  const config = { apiKey: 'test-key', baseUrl: 'https://api.peppyrus.be/v1' }
  const transport = createPeppyrusTransport(config)

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  describe('readPeppyrusConfigFromEnv', () => {
    it('reads from env correctly', () => {
      const env = { PEPPYRUS_API_KEY: 'abc', PEPPYRUS_BASE_URL: 'https://test.be' }
      expect(readPeppyrusConfigFromEnv(env)).toEqual({ apiKey: 'abc', baseUrl: 'https://test.be' })
    })

    it('defaults to production URL if base URL is missing', () => {
      const env = { PEPPYRUS_API_KEY: 'abc' }
      expect(readPeppyrusConfigFromEnv(env)?.baseUrl).toBe('https://api.peppyrus.be/v1')
    })

    it('returns null if API key is missing', () => {
      expect(readPeppyrusConfigFromEnv({})).toBeNull()
    })
  })

  describe('lookupRecipient', () => {
    it('calls the correct endpoint with encoded participant ID', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        services: [
          { document_type: 'urn:invoice', process_id: 'urn:billing' }
        ]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      vi.stubGlobal('fetch', mockFetch)

      const result = await transport.lookupRecipient({ scheme: '0088', identifier: '123' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/peppol/lookup/0088%3A123',
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Api-Key': 'test-key',
            'Accept': 'application/json'
          })
        })
      )
      expect(result.reachable).toBe(true)
      if (result.reachable) {
        expect(result.capabilities).toHaveLength(1)
        expect(result.capabilities[0].documentTypeId).toBe('urn:invoice')
        expect(result.capabilities[0].processId).toBe('urn:billing')
      }
    })

    it('returns reachable: false on 404', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })))
      const result = await transport.lookupRecipient({ scheme: '0088', identifier: 'not-found' })
      expect(result.reachable).toBe(false)
    })
  })

  describe('submit', () => {
    it('posts the document and confirms it', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'msg-123' }), { status: 201 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
      vi.stubGlobal('fetch', mockFetch)

      const submission = {
        idempotencyKey: 'key-1',
        tenantReference: 'tenant-1',
        sender: { scheme: '0007', identifier: '5560000000' },
        recipient: { scheme: '0007', identifier: '5561111111' },
        documentTypeId: PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
        processId: PEPPOL_BIS_BILLING_PROFILE_ID,
        filename: 'invoice.xml',
        contentType: 'application/xml' as const,
        document: '<xml/>',
        documentSha256: 'sha',
      }

      const receipt = await transport.submit(submission)

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/messages',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining(`"documentType":"${PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID}"`)
        })
      )
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/messages/msg-123/confirm',
        expect.objectContaining({ method: 'POST' })
      )
      expect(receipt.providerSubmissionId).toBe('msg-123')
    })
  })

  describe('registerRecipient', () => {
    it('posts to the organization participants endpoint', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.registerRecipient) throw new Error('registerRecipient not defined')
      
      const input = {
        participant: { scheme: '0007', identifier: '5560000000' },
        businessCard: { companyName: 'Test AB', countryCode: 'SE' },
        documentTypes: []
      }
      
      await transport.registerRecipient(input)

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/organization/peppol/participants',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ identifier_scheme: '0007', identifier: '5560000000' })
        })
      )
    })
  })

  describe('unregisterRecipient', () => {
    it('deletes the participant', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.unregisterRecipient) throw new Error('unregisterRecipient not defined')
      
      await transport.unregisterRecipient({ scheme: '0007', identifier: '5560000000' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/organization/peppol/participants/0007%3A5560000000',
        expect.objectContaining({
          method: 'DELETE'
        })
      )
    })
  })

  describe('pollDeliveryStatus', () => {
    it('returns a verified event with the mapped status', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        id: 'msg-1',
        status: 'DELIVERED',
        updated_at: '2026-12-18T10:00:00Z'
      }), { status: 200 }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      
      const events = await transport.pollDeliveryStatus('msg-1')

      expect(events).toHaveLength(1)
      expect(events[0].normalizedStatus).toBe('recipient_acknowledged')
      expect(events[0].isTerminal).toBe(true)
      expect(events[0].occurredAt).toBe('2026-12-18T10:00:00Z')
    })

    it('returns empty array if message not found', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      const events = await transport.pollDeliveryStatus('missing')
      expect(events).toEqual([])
    })
  })

  describe('listInboundDocuments', () => {
    it('lists messages from INBOX with metadata in payload', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        data: [
          { 
            id: 101, 
            document_type: 'INVOICE', 
            document_number: 'INV-1',
            document_date: '2026-12-18',
            sender: '0088:123',
            recipient: '0007:556',
            created_at: '2026-12-18T00:00:00Z' 
          }
        ]
      }), { status: 200 }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.listInboundDocuments) throw new Error('listInboundDocuments not defined')
      
      const docs = await transport.listInboundDocuments({ documentType: 'Invoice', limit: 10 })

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/messages?folder=INBOX&perPage=10'),
        expect.anything()
      )
      expect(docs).toHaveLength(1)
      expect(docs[0].providerDocumentId).toBe('101')
      expect(docs[0].payload).toMatchObject({
        invoice_number: 'INV-1',
        issue_date: '2026-12-18',
        sender_id: '0088:123'
      })
    })
  })

  describe('fetchInboundDocumentXml', () => {
    it('fetches and decodes the document', async () => {
      const base64Xml = Buffer.from('<xml/>').toString('base64')
      const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
        fileContent: base64Xml
      }), { status: 200 }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.fetchInboundDocumentXml) throw new Error('fetchInboundDocumentXml not defined')
      
      const xml = await transport.fetchInboundDocumentXml('101', 'Invoice')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/messages/101',
        expect.anything()
      )
      expect(xml).toBe('<xml/>')
    })
  })
})
