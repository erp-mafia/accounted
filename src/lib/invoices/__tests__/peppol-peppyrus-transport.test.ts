import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createPeppyrusTransport,
  peppyrusCreatedToIso,
  peppyrusXmlToUblJson,
  readPeppyrusConfigFromEnv,
} from '@/lib/invoices/transports/peppyrus'
import {
  PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
  PEPPOL_BIS_BILLING_PROFILE_ID,
} from '@/lib/invoices/peppol-bis-billing'
import { parseUblJsonDocument } from '@/lib/invoices/peppol-inbound-ubl'

const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => logMock }))

const INVOICE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0</cbc:CustomizationID>
  <cbc:ID>INV-1</cbc:ID>
  <cbc:IssueDate>2026-12-18</cbc:IssueDate>
  <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
  <cac:LegalMonetaryTotal>
    <cbc:PayableAmount currencyID="EUR">100.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:LineExtensionAmount currencyID="EUR">100.00</cbc:LineExtensionAmount>
  </cac:InvoiceLine>
</Invoice>`

const CREDIT_NOTE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:ID>CN-1</cbc:ID>
</CreditNote>`

const base64 = (value: string) => Buffer.from(value, 'utf-8').toString('base64')

/** A documented Peppyrus `Message` (OpenAPI v1, components.schemas.Message). */
function message(overrides: Record<string, unknown> = {}) {
  return {
    id: '01234567-89ab-cdef-0123-456789abcdef',
    sender: '9925:be0123456789',
    recipient: '0007:5561111111',
    direction: 'IN',
    folder: 'Inbox',
    processType: `cenbii-procid-ubl::${PEPPOL_BIS_BILLING_PROFILE_ID}`,
    documentType: `busdox-docid-qns::${PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID}`,
    fileContent: base64(INVOICE_XML),
    created: '2026-12-18T10:00:00+00:00',
    confirmed: false,
    ...overrides,
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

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

  describe('capabilities', () => {
    it('restores retrieveEvidence', async () => {
      expect(await transport.retrieveEvidence('msg-1')).toEqual([])
    })
  })

  describe('registerRecipient (links a portal-registered participant)', () => {
    const input = {
      participant: { scheme: '0007', identifier: '5591638076' },
      businessCard: { companyName: 'Hartmark IT AB', countryCode: 'SE' },
      documentTypes: [],
    }
    const peppol = (participants: unknown[]) => json({ participants })

    it('accepts a participant the key\'s organization holds and can receive on', async () => {
      const mockFetch = vi.fn().mockResolvedValue(peppol([{ participantId: '0007:5591638076', canReceive: true, isSender: true }]))
      vi.stubGlobal('fetch', mockFetch)
      const result = await transport.registerRecipient!(input)
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/organization/peppol',
        expect.objectContaining({ headers: expect.objectContaining({ 'X-Api-Key': 'test-key' }) }),
      )
      expect(mockFetch.mock.calls[0][1].method).toBeUndefined()
      expect(result).toMatchObject({ status: 'registered', participant: input.participant, providerAccountReference: null })
    })

    it('refuses a participant that is not on this Peppyrus account (ownership check)', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(peppol([{ participantId: '0007:5560000000', canReceive: true }])))
      await expect(transport.registerRecipient!(input)).rejects.toMatchObject({
        retryable: false,
        code: 'PEPPYRUS_PARTICIPANT_NOT_ON_ACCOUNT',
        detail: expect.stringContaining('0007:5591638076'),
      })
    })

    it('refuses a participant that cannot receive', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(peppol([{ participantId: '0007:5591638076', canReceive: false }])))
      await expect(transport.registerRecipient!(input)).rejects.toMatchObject({ retryable: false, code: 'PEPPYRUS_PARTICIPANT_CANNOT_RECEIVE' })
    })

    it('refuses an unexpected response shape', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ participants: null })))
      await expect(transport.registerRecipient!(input)).rejects.toMatchObject({ retryable: false })
    })

    it('unregisterRecipient calls nothing: the portal keeps the registration', async () => {
      const mockFetch = vi.fn()
      vi.stubGlobal('fetch', mockFetch)
      await transport.unregisterRecipient!(input.participant)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('request errors', () => {
    it('carries the provider reason in detail', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json('Invalid document', 422)))
      await expect(transport.lookupRecipient({ scheme: '0088', identifier: '1' }))
        .rejects.toMatchObject({ code: 'HTTP_422', detail: 'Invalid document' })
    })

    it('reports an abort while reading the error body as a retryable timeout', async () => {
      vi.useFakeTimers()
      try {
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init: RequestInit) => ({
          ok: false,
          status: 500,
          json: () => new Promise((_resolve, reject) => {
            init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          }),
        })))
        const pending = transport.lookupRecipient({ scheme: '0088', identifier: '1' })
        const assertion = expect(pending).rejects.toMatchObject({ retryable: true, code: 'TIMEOUT' })
        await vi.advanceTimersByTimeAsync(20_000)
        await assertion
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('lookupRecipient', () => {
    it('calls GET /peppol/lookup with the participantId query and maps services', async () => {
      const mockFetch = vi.fn().mockResolvedValue(json({
        scheme: 'iso6523-actorid-upis',
        participantId: '0088:123',
        services: [
          {
            documentType: `busdox-docid-qns::${PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID}`,
            process: `cenbii-procid-ubl::${PEPPOL_BIS_BILLING_PROFILE_ID}`,
            transportProfile: 'peppol-transport-as4-v2_0',
          },
        ],
      }))
      vi.stubGlobal('fetch', mockFetch)

      const result = await transport.lookupRecipient({ scheme: '0088', identifier: '12/3?x' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/peppol/lookup?participantId=0088%3A12%2F3%3Fx',
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Api-Key': 'test-key',
            'Accept': 'application/json',
          }),
        }),
      )
      expect(result.reachable).toBe(true)
      if (result.reachable) {
        expect(result.capabilities).toEqual([
          { documentTypeId: PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID, processId: PEPPOL_BIS_BILLING_PROFILE_ID },
        ])
      }
    })

    it('returns reachable: false on 404', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json('Not found', 404)))
      const result = await transport.lookupRecipient({ scheme: '0088', identifier: 'not-found' })
      expect(result.reachable).toBe(false)
    })

    it('rethrows other failures as retryable transport errors', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json('Server error', 503)))
      await expect(transport.lookupRecipient({ scheme: '0088', identifier: '1' }))
        .rejects.toMatchObject({ retryable: true, code: 'HTTP_503' })
    })
  })

  describe('submit', () => {
    it('posts the documented MessageBody to POST /message', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce(json(message({ id: 'msg-123', direction: 'OUT', folder: 'Outbox' })))
      vi.stubGlobal('fetch', mockFetch)

      const receipt = await transport.submit({
        idempotencyKey: 'key-1',
        tenantReference: 'tenant-1',
        sender: { scheme: '0007', identifier: '5560000000' },
        recipient: { scheme: '0007', identifier: '5561111111' },
        documentTypeId: PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
        processId: PEPPOL_BIS_BILLING_PROFILE_ID,
        filename: 'invoice.xml',
        contentType: 'application/xml',
        document: '<xml/>',
        documentSha256: 'sha',
      })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [url, init] = mockFetch.mock.calls[0]
      expect(url).toBe('https://api.peppyrus.be/v1/message')
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual({
        sender: '0007:5560000000',
        recipient: '0007:5561111111',
        documentType: `busdox-docid-qns::${PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID}`,
        processType: `cenbii-procid-ubl::${PEPPOL_BIS_BILLING_PROFILE_ID}`,
        fileContent: base64('<xml/>'),
      })
      expect(receipt.providerSubmissionId).toBe('msg-123')
      expect(receipt.idempotencyKey).toBe('key-1')
    })

    it('marks a 422 as non-retryable', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json('Invalid document', 422)))
      await expect(transport.submit({
        idempotencyKey: 'key-1',
        tenantReference: 'tenant-1',
        sender: { scheme: '0007', identifier: '5560000000' },
        recipient: { scheme: '0007', identifier: '5561111111' },
        documentTypeId: PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID,
        processId: PEPPOL_BIS_BILLING_PROFILE_ID,
        filename: 'invoice.xml',
        contentType: 'application/xml',
        document: '<xml/>',
        documentSha256: 'sha',
      })).rejects.toMatchObject({ retryable: false, code: 'HTTP_422', message: 'Peppyrus: Invalid document' })
    })
  })

  describe('pollDeliveryStatus', () => {
    it.each([
      ['Outbox', 'submission_accepted', false],
      ['Sent', 'transport_succeeded', false],
      ['Failed', 'failed', true],
    ] as const)('maps folder %s to %s (terminal %s)', async (folder, status, terminal) => {
      const mockFetch = vi.fn().mockResolvedValue(json(message({ id: 'msg-1', direction: 'OUT', folder })))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      const events = await transport.pollDeliveryStatus('msg-1')

      expect(mockFetch).toHaveBeenCalledWith('https://api.peppyrus.be/v1/message/msg-1', expect.anything())
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        provider: 'peppyrus',
        providerTenantId: 'peppyrus',
        providerSubmissionId: 'msg-1',
        eventCode: folder,
        normalizedStatus: status,
        isTerminal: terminal,
        verificationMethod: 'poll',
      })
      expect(events[0].eventSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(events[0].rawPayload).not.toHaveProperty('fileContent')
    })

    it('gives the same state the same fingerprint and a new state a new one', async () => {
      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(json(message({ id: 'msg-1', folder: 'Sent' })))
        .mockResolvedValueOnce(json(message({ id: 'msg-1', folder: 'Sent' })))
        .mockResolvedValueOnce(json(message({ id: 'msg-1', folder: 'Failed' }))))

      const [first] = await transport.pollDeliveryStatus('msg-1')
      const [again] = await transport.pollDeliveryStatus('msg-1')
      const [failed] = await transport.pollDeliveryStatus('msg-1')

      expect(again.eventSha256).toBe(first.eventSha256)
      expect(failed.eventSha256).not.toBe(first.eventSha256)
    })

    it('never emits a terminal recipient_acknowledged', async () => {
      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      for (const folder of ['Outbox', 'Sent', 'Failed']) {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(message({ folder }))))
        for (const event of await transport.pollDeliveryStatus('msg-1')) {
          if (event.isTerminal) expect(['business_accepted', 'business_rejected', 'no_route', 'failed']).toContain(event.normalizedStatus)
        }
      }
    })

    it('reads the folder as the live API spells it (lowercase)', async () => {
      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      // A real self-send answered folder "sent", confirmed true; inbound copies say "inbox".
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(message({ id: 'msg-1', direction: 'OUT', folder: 'sent', confirmed: true }))))
      const [event] = await transport.pollDeliveryStatus('msg-1')
      expect(event).toMatchObject({ eventCode: 'Sent', normalizedStatus: 'transport_succeeded', providerEventId: 'msg-1:Sent' })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(message({ id: 'msg-1', folder: 'inbox' }))))
      expect(await transport.pollDeliveryStatus('msg-1')).toEqual([])
    })

    it('returns empty array for an unknown folder or no content', async () => {
      if (!transport.pollDeliveryStatus) throw new Error('pollDeliveryStatus not defined')
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(message({ folder: 'Archive' }))))
      expect(await transport.pollDeliveryStatus('msg-1')).toEqual([])
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
      expect(await transport.pollDeliveryStatus('missing')).toEqual([])
    })
  })

  describe('peppyrusCreatedToIso', () => {
    it('reads Peppyrus wall-clock time as Brussels time', () => {
      // Sent at 14:55:33Z, answered created "2026-12-18 15:55:34".
      expect(peppyrusCreatedToIso('2026-12-18 15:55:34')).toBe('2026-12-18T14:55:34.000Z')
      expect(peppyrusCreatedToIso('2026-07-01 12:00:00')).toBe('2026-07-01T10:00:00.000Z')
    })

    it('keeps a value that carries its own offset, and nothing', () => {
      expect(peppyrusCreatedToIso('2026-12-18T10:00:00+00:00')).toBe('2026-12-18T10:00:00+00:00')
      expect(peppyrusCreatedToIso(undefined)).toBeUndefined()
    })

    it('gives receivedAt and acceptedAt as instants', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({
        items: [message({ id: 'in-1', folder: 'inbox', created: '2026-12-18 15:55:37' })],
        meta: { pages: 1, currentPage: 1, itemCount: 1 },
      })))
      if (!transport.listInboundDocuments) throw new Error('listInboundDocuments not defined')
      const [doc] = await transport.listInboundDocuments({ documentType: 'Invoice' })
      expect(doc.receivedAt).toBe('2026-12-18T14:55:37.000Z')
    })
  })

  describe('listInboundDocuments', () => {
    it('lists unconfirmed INBOX messages from items and parses the UBL XML', async () => {
      const mockFetch = vi.fn().mockResolvedValue(json({
        items: [message({ id: 'in-1' })],
        meta: { pages: 1, currentPage: 1, itemCount: 1 },
      }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.listInboundDocuments) throw new Error('listInboundDocuments not defined')
      const docs = await transport.listInboundDocuments({ documentType: 'Invoice', limit: 10 })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.peppyrus.be/v1/message/list?folder=INBOX&page=1&perPage=10&confirmed=false',
        expect.anything(),
      )
      expect(docs).toHaveLength(1)
      expect(docs[0]).toMatchObject({
        provider: 'peppyrus',
        providerDocumentId: 'in-1',
        documentType: 'Invoice',
        receivedAt: '2026-12-18T10:00:00+00:00',
      })
      const parsed = parseUblJsonDocument(docs[0].payload)
      expect(parsed).toMatchObject({ documentType: 'Invoice', documentId: 'INV-1', issueDate: '2026-12-18', currency: 'EUR' })
    })

    it('follows meta.pages and filters by document type and receivedAfter', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(json({
          items: [
            message({ id: 'old', created: '2026-12-01T00:00:00+00:00' }),
            message({ id: 'cn', fileContent: base64(CREDIT_NOTE_XML), documentType: 'busdox-docid-qns::urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2::CreditNote##x' }),
          ],
          meta: { pages: 2, currentPage: 1, itemCount: 3 },
        }))
        .mockResolvedValueOnce(json({
          items: [message({ id: 'new' })],
          meta: { pages: 2, currentPage: 2, itemCount: 3 },
        }))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.listInboundDocuments) throw new Error('listInboundDocuments not defined')
      const docs = await transport.listInboundDocuments({
        documentType: 'Invoice',
        includeRead: true,
        receivedAfter: '2026-12-10T00:00:00Z',
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(mockFetch.mock.calls[1][0]).toBe('https://api.peppyrus.be/v1/message/list?folder=INBOX&page=2&perPage=50')
      expect(docs.map((doc) => doc.providerDocumentId)).toEqual(['new'])

      mockFetch.mockReset().mockResolvedValueOnce(json({
        items: [message({ id: 'cn', fileContent: base64(CREDIT_NOTE_XML) })],
        meta: { pages: 1, currentPage: 1, itemCount: 1 },
      }))
      const credits = await transport.listInboundDocuments({ documentType: 'CreditNote' })
      expect(credits.map((doc) => [doc.providerDocumentId, doc.documentType])).toEqual([['cn', 'CreditNote']])
    })

    it('rejects a response without items', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ data: [] })))
      if (!transport.listInboundDocuments) throw new Error('listInboundDocuments not defined')
      await expect(transport.listInboundDocuments({ documentType: 'Invoice' }))
        .rejects.toMatchObject({ retryable: false, code: 'CONNECTOR_UPSTREAM_SHAPE' })
    })

    it('passes the caller timeout to the request and gives up when it expires', async () => {
      vi.useFakeTimers()
      try {
        vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })))
        if (!transport.listInboundDocuments) throw new Error('listInboundDocuments not defined')
        const pending = transport.listInboundDocuments({ documentType: 'Invoice', timeoutMs: 1_000 })
        const assertion = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true })
        await vi.advanceTimersByTimeAsync(1_000)
        await assertion
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('fetchInboundDocumentXml', () => {
    it('fetches GET /message/{id} and decodes fileContent', async () => {
      const mockFetch = vi.fn().mockResolvedValue(json(message({ id: '101' })))
      vi.stubGlobal('fetch', mockFetch)

      if (!transport.fetchInboundDocumentXml) throw new Error('fetchInboundDocumentXml not defined')
      const xml = await transport.fetchInboundDocumentXml('101', 'Invoice')

      expect(mockFetch).toHaveBeenCalledWith('https://api.peppyrus.be/v1/message/101', expect.anything())
      expect(xml).toBe(INVOICE_XML)
    })

    it('returns null when fileContent is missing', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(message({ fileContent: undefined }))))
      if (!transport.fetchInboundDocumentXml) throw new Error('fetchInboundDocumentXml not defined')
      expect(await transport.fetchInboundDocumentXml('101', 'Invoice')).toBeNull()
    })
  })

  describe('peppyrusXmlToUblJson', () => {
    it('returns an empty object for unparseable input', () => {
      expect(parseUblJsonDocument(peppyrusXmlToUblJson('not xml'))).toBeNull()
    })

    it('decodes character references, so a name reads with å, ä and ö', () => {
      const supplier = `<cac:AccountingSupplierParty><cac:Party><cac:PartyLegalEntity>
        <cbc:RegistrationName>If Skadef&#xF6;rs&#xE4;kring &amp; Co &#229;</cbc:RegistrationName>
      </cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty>`
      const xml = INVOICE_XML.replace('  <cac:LegalMonetaryTotal>', `  ${supplier}\n  <cac:LegalMonetaryTotal>`)
      expect(parseUblJsonDocument(peppyrusXmlToUblJson(xml))?.supplier.name).toBe('If Skadeförsäkring & Co å')
    })
  })
})
