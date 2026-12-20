import { describe, expect, it } from 'vitest'
import {
  deliveryHistoryEmptyState,
  findArchivedInvoiceDelivery,
  invoiceArchivedPdfUrl,
  invoiceDocumentCaveat,
  invoicePaymentConfirmationUrl,
  invoiceRerenderUrl,
  latestSentDeliveryDocumentId,
  paymentConfirmationPdfSource,
  resolveInvoicePdfSource,
  type InvoicePdfDelivery,
} from '@/lib/invoices/invoice-pdf-source'
import { isCopyAfterManualIssue, type DeliveredFileRow } from '@/lib/core/documents/delivered-invoice-document'

const INVOICE_ID = '3f2b9a6e-1c4d-4a51-9d0f-8b7c6e5d4a31'
const DOCUMENT_ID = 'a1b2c3d4-e5f6-4708-89ab-cdef01234567'

function emailDelivery(overrides: Partial<InvoicePdfDelivery> = {}): InvoicePdfDelivery {
  return {
    id: 'delivery-1',
    status: 'sent',
    document_attachment_id: DOCUMENT_ID,
    sent_at: '2026-07-23T09:15:00.000Z',
    ...overrides,
  }
}

describe('resolveInvoicePdfSource', () => {
  it('serves the archived delivery when one exists', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries: [emailDelivery()],
    })

    expect(source).toEqual({
      kind: 'archived',
      url: `/api/documents/${DOCUMENT_ID}/inline`,
      deliveryId: 'delivery-1',
      sentAt: '2026-07-23T09:15:00.000Z',
    })
    expect(invoiceDocumentCaveat(source)).toBeNull()
  })

  it('serves the same archived delivery through the invoice for the invoicing-only role, which never reaches /api/documents (for #206)', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries: [emailDelivery()],
      archivedThroughInvoice: true,
    })

    expect(source).toEqual({
      kind: 'archived',
      url: `/api/invoices/${INVOICE_ID}/archived-pdf?delivery=delivery-1`,
      deliveryId: 'delivery-1',
      sentAt: '2026-07-23T09:15:00.000Z',
    })
    expect(invoiceArchivedPdfUrl(INVOICE_ID, 'delivery-1')).toBe(source.kind === 'archived' ? source.url : null)
    // Every other outcome is the same as for any role: the flag only moves the archived copy's address.
    const unsent = { invoiceId: INVOICE_ID, invoiceStatus: 'draft', deliveriesLoaded: true, deliveries: [] }
    expect(resolveInvoicePdfSource({ ...unsent, archivedThroughInvoice: true })).toEqual(resolveInvoicePdfSource(unsent))
    const unreadable = { invoiceId: INVOICE_ID, invoiceStatus: 'sent', deliveriesLoaded: false, deliveries: [] }
    expect(resolveInvoicePdfSource({ ...unreadable, archivedThroughInvoice: true })).toEqual(resolveInvoicePdfSource(unreadable))
  })

  it('serves the file of an email with no clear answer, never a new render under the same number', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries: [emailDelivery({ id: 'unconfirmed', status: 'pending', sent_at: null })],
    })

    expect(source).toEqual({ kind: 'archived', url: `/api/documents/${DOCUMENT_ID}/inline`, deliveryId: 'unconfirmed', sentAt: null })
  })

  it('picks the newest completed delivery, ignoring pending and failed attempts', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'paid',
      deliveriesLoaded: true,
      deliveries: [
        emailDelivery({ id: 'pending', status: 'pending', sent_at: null }),
        emailDelivery({
          id: 'failed',
          status: 'failed',
          document_attachment_id: null,
          sent_at: null,
        }),
        emailDelivery({ id: 'newest-sent', document_attachment_id: DOCUMENT_ID }),
        emailDelivery({ id: 'older-sent', document_attachment_id: 'older-doc' }),
      ],
    })

    expect(source).toMatchObject({ kind: 'archived', deliveryId: 'newest-sent' })
  })

  // The regression this module exists for: a failed delivery-history read used
  // to collapse to [], which is indistinguishable from "never sent", and the
  // download silently switched to a freshly re-rendered PDF while still
  // reporting success.
  it('never re-renders when the delivery history could not be read', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: false,
      deliveries: [],
    })

    expect(source).toEqual({ kind: 'unavailable', reason: 'delivery_history_unreadable' })
    expect(source.kind).not.toBe('rerender')
  })

  it.each(['sent', 'paid', 'partially_paid', 'overdue', 'credited'])(
    'reports unavailable rather than guessing for a %s invoice',
    (invoiceStatus) => {
      expect(
        resolveInvoicePdfSource({
          invoiceId: INVOICE_ID,
          invoiceStatus,
          deliveriesLoaded: false,
          deliveries: [],
        }).kind,
      ).toBe('unavailable')
    },
  )

  it('labels the re-render when a sent invoice genuinely has no delivery row', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries: [],
    })

    expect(source).toEqual({
      kind: 'rerender',
      url: `/api/invoices/${INVOICE_ID}/pdf`,
      reason: 'no_archived_copy',
    })
    expect(invoiceDocumentCaveat(source)).toBe('no_archived_copy')
  })

  it('labels the re-render when the latest delivery was marked sent manually', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'overdue',
      deliveriesLoaded: true,
      deliveries: [
        emailDelivery({ id: 'manual', status: 'marked_sent', document_attachment_id: null }),
        emailDelivery({ id: 'older-email' }),
      ],
    })

    expect(source).toEqual({
      kind: 'rerender',
      url: `/api/invoices/${INVOICE_ID}/pdf`,
      reason: 'sent_outside_accounted',
    })
    expect(invoiceDocumentCaveat(source)).toBe('sent_outside_accounted')
  })

  it('falls back to a labelled re-render when a sent row lost its attachment', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries: [emailDelivery({ document_attachment_id: null })],
    })

    expect(source).toMatchObject({ kind: 'rerender', reason: 'no_archived_copy' })
  })

  // A proforma can be emailed and makulerad afterwards, so `cancelled` does not
  // prove nothing was sent. A readable history outranks the status: the
  // archived copy exists and is what the recipient got.
  it('serves the archived copy of a sent invoice that was cancelled afterwards', () => {
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'cancelled',
      deliveriesLoaded: true,
      deliveries: [emailDelivery({ id: 'proforma-send' })],
    })

    expect(source).toMatchObject({ kind: 'archived', deliveryId: 'proforma-send' })
    expect(invoiceDocumentCaveat(source)).toBeNull()
  })

  it.each(['draft', 'cancelled'])(
    'serves the re-render unblocked for a %s invoice even if the history read failed',
    (invoiceStatus) => {
      const source = resolveInvoicePdfSource({
        invoiceId: INVOICE_ID,
        invoiceStatus,
        deliveriesLoaded: false,
        deliveries: [],
      })

      expect(source).toEqual({
        kind: 'rerender',
        url: `/api/invoices/${INVOICE_ID}/pdf`,
        reason: 'not_sent_yet',
      })
      // Nothing was ever sent, so there is no "sent document" to mislabel.
      expect(invoiceDocumentCaveat(source)).toBeNull()
    },
  )

  it('encodes identifiers into both urls', () => {
    const archived = resolveInvoicePdfSource({
      invoiceId: 'inv/1',
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries: [emailDelivery({ document_attachment_id: 'doc/1' })],
    })
    expect(archived).toMatchObject({ url: '/api/documents/doc%2F1/inline' })

    const rerender = resolveInvoicePdfSource({
      invoiceId: 'inv/1',
      invoiceStatus: 'draft',
      deliveriesLoaded: true,
      deliveries: [],
    })
    expect(rerender).toMatchObject({ url: '/api/invoices/inv%2F1/pdf' })
  })
})

describe('invoiceDocumentCaveat', () => {
  it.each(['sent_outside_accounted', 'no_archived_copy', 'archive_unreachable'] as const)(
    'refuses to present a %s re-render as the sent document',
    (reason) => {
      expect(
        invoiceDocumentCaveat({
          kind: 'rerender',
          url: `/api/invoices/${INVOICE_ID}/pdf`,
          reason,
        }),
      ).toBe(reason)
    },
  )

  // Nothing was downloaded, so there is nothing to caveat: the caller must
  // open the dialog rather than report any kind of success.
  it('returns no caveat for an unavailable source', () => {
    expect(
      invoiceDocumentCaveat({ kind: 'unavailable', reason: 'delivery_history_unreadable' }),
    ).toBeNull()
  })
})

describe('invoiceRerenderUrl', () => {
  it('defaults to the download endpoint', () => {
    expect(invoiceRerenderUrl(INVOICE_ID)).toBe(`/api/invoices/${INVOICE_ID}/pdf`)
  })

  // #1190: previewing must not silently become a download, and the archived
  // delivery URL above is already an inline proxy, so both source kinds can be
  // opened in the browser the same way.
  it('asks for an inline response when previewing', () => {
    expect(invoiceRerenderUrl(INVOICE_ID, { inline: true })).toBe(
      `/api/invoices/${INVOICE_ID}/pdf?disposition=inline`,
    )
  })

  it('encodes the invoice id', () => {
    expect(invoiceRerenderUrl('a/b', { inline: true })).toBe(
      '/api/invoices/a%2Fb/pdf?disposition=inline',
    )
  })

  // The preview probes the route before pointing the tab at it, so a refusal
  // (no payment account for the currency) is shown in the app instead of as
  // raw JSON in the new tab.
  it('adds the probe flag next to the inline disposition', () => {
    expect(invoiceRerenderUrl(INVOICE_ID, { inline: true, probe: true })).toBe(
      `/api/invoices/${INVOICE_ID}/pdf?disposition=inline&probe=1`,
    )
    expect(invoiceRerenderUrl(INVOICE_ID, { probe: true })).toBe(
      `/api/invoices/${INVOICE_ID}/pdf?probe=1`,
    )
  })
})

// #1693: the betalningsbekräftelse is always a re-render and always says so,
// however the delivery history looks. An archived delivery is the invoice as
// sent (unpaid); the paid copy is a different document and never replaces it.
describe('paymentConfirmationPdfSource', () => {
  it('is a re-render of the paid variant with its own caveat', () => {
    const source = paymentConfirmationPdfSource(INVOICE_ID)

    expect(source).toEqual({
      kind: 'rerender',
      url: `/api/invoices/${INVOICE_ID}/pdf?variant=paid`,
      reason: 'payment_confirmation',
    })
    expect(invoiceDocumentCaveat(source)).toBe('payment_confirmation')
  })

  it('never resolves to the archived delivery, even when one exists', () => {
    const archived = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'paid',
      deliveriesLoaded: true,
      deliveries: [emailDelivery()],
    })
    expect(archived.kind).toBe('archived')

    const confirmation = paymentConfirmationPdfSource(INVOICE_ID)
    expect(confirmation.kind).toBe('rerender')
    expect(confirmation.url).not.toContain('/api/documents/')
  })

  it('encodes the invoice id in the confirmation url', () => {
    expect(invoicePaymentConfirmationUrl('a/b')).toBe('/api/invoices/a%2Fb/pdf?variant=paid')
  })
})

describe('findArchivedInvoiceDelivery', () => {
  it('returns the newest completed email delivery with its archived file', () => {
    const archived = findArchivedInvoiceDelivery([
      emailDelivery({ id: 'pending', status: 'pending', sent_at: null }),
      emailDelivery({ id: 'newest-sent' }),
      emailDelivery({ id: 'older-sent', document_attachment_id: 'older-doc' }),
    ])

    expect(archived).toMatchObject({ id: 'newest-sent', document_attachment_id: DOCUMENT_ID })
  })

  it('returns null when the newest completed delivery was marked sent by hand', () => {
    expect(
      findArchivedInvoiceDelivery([
        emailDelivery({ id: 'manual', status: 'marked_sent', document_attachment_id: null }),
        emailDelivery({ id: 'older-sent' }),
      ]),
    ).toBeNull()
  })

  it('returns null without a completed delivery or when the file is gone', () => {
    expect(findArchivedInvoiceDelivery([])).toBeNull()
    expect(
      findArchivedInvoiceDelivery([emailDelivery({ status: 'failed', document_attachment_id: null })]),
    ).toBeNull()
    expect(findArchivedInvoiceDelivery([emailDelivery({ document_attachment_id: null })])).toBeNull()
  })

  it('agrees with the download on which file is archived', () => {
    const deliveries = [emailDelivery({ id: 'newest-sent' })]
    const source = resolveInvoicePdfSource({
      invoiceId: INVOICE_ID,
      invoiceStatus: 'sent',
      deliveriesLoaded: true,
      deliveries,
    })

    expect(source).toMatchObject({ kind: 'archived', deliveryId: findArchivedInvoiceDelivery(deliveries)?.id })
  })
})

describe('latestSentDeliveryDocumentId', () => {
  it('takes the latest sent_at, not the first row listed', () => {
    expect(
      latestSentDeliveryDocumentId([
        // Created last but sent earlier: list order is created_at, not sent_at.
        emailDelivery({ id: 'created-last', document_attachment_id: 'earlier-send', sent_at: '2026-11-20T08:00:00.000Z' }),
        emailDelivery({ id: 'created-first', document_attachment_id: 'later-send', sent_at: '2026-11-25T16:33:41.000Z' }),
      ]),
    ).toBe('later-send')
  })

  it('keeps the emailed copy past a later manual mark, unlike the download', () => {
    const deliveries = [
      emailDelivery({ id: 'manual', status: 'marked_sent', document_attachment_id: null, sent_at: '2026-11-26T09:00:00.000Z' }),
      emailDelivery({ id: 'emailed' }),
    ]

    expect(latestSentDeliveryDocumentId(deliveries)).toBe(DOCUMENT_ID)
    expect(findArchivedInvoiceDelivery(deliveries)).toBeNull()
  })

  // "Mejla fakturan" emails an invoice marked sent by hand as a fresh
  // render: that copy is recorded after the mark and is never the issued file.
  it('never takes a copy emailed after the invoice was marked sent by hand', () => {
    const mark: DeliveredFileRow = {
      status: 'marked_sent',
      document_attachment_id: null,
      sent_at: '2026-11-01T09:00:00.000Z',
      created_at: '2026-11-26T09:00:00.000Z',
    }
    const copy: DeliveredFileRow = {
      status: 'sent',
      document_attachment_id: 'fresh-render',
      sent_at: '2026-11-27T10:00:00.000Z',
      created_at: '2026-11-27T09:59:58.000Z',
    }

    expect(latestSentDeliveryDocumentId([copy, mark])).toBeNull()
    expect(isCopyAfterManualIssue(copy, [copy, mark])).toBe(true)
    // An email recorded before the mark is still the emailed file, even when
    // the mark names an earlier day.
    const emailed: DeliveredFileRow = {
      status: 'sent',
      document_attachment_id: DOCUMENT_ID,
      sent_at: '2026-11-25T08:00:02.000Z',
      created_at: '2026-11-25T08:00:00.000Z',
    }
    expect(latestSentDeliveryDocumentId([copy, mark, emailed])).toBe(DOCUMENT_ID)
    expect(isCopyAfterManualIssue(emailed, [copy, mark, emailed])).toBe(false)
  })

  // A migrated invoice issued here by hand (bulk Bokför och markera som
  // skickade) before the document import ran: the import records the previous
  // system's PDF as a delivery after the mark. That PDF is the issued
  // original, never a copy made afterwards.
  it('takes the original imported from the previous system although the import ran after a manual mark', () => {
    const mark: DeliveredFileRow = {
      channel: 'manual',
      status: 'marked_sent',
      document_attachment_id: null,
      sent_at: '2026-11-21T09:00:00.000Z',
      created_at: '2026-11-21T09:00:00.000Z',
    }
    const imported: DeliveredFileRow = {
      channel: 'import',
      status: 'sent',
      document_attachment_id: 'imported-original',
      sent_at: '2026-11-22T14:00:00.000Z',
      created_at: '2026-11-22T14:00:00.000Z',
    }

    expect(isCopyAfterManualIssue(imported, [imported, mark])).toBe(false)
    expect(latestSentDeliveryDocumentId([imported, mark])).toBe('imported-original')
    // A copy emailed after the mark is still never taken over the original.
    const copy: DeliveredFileRow = {
      channel: 'email',
      status: 'sent',
      document_attachment_id: 'fresh-render',
      sent_at: '2026-11-27T10:00:00.000Z',
      created_at: '2026-11-27T09:59:58.000Z',
    }
    expect(latestSentDeliveryDocumentId([copy, imported, mark])).toBe('imported-original')
  })

  it('takes the file of an email with no clear answer when nothing is known to have gone out: the customer may hold it', () => {
    const unconfirmed = emailDelivery({ id: 'unconfirmed', status: 'pending', document_attachment_id: 'may-have-arrived', sent_at: null })

    expect(latestSentDeliveryDocumentId([unconfirmed])).toBe('may-have-arrived')
    expect(latestSentDeliveryDocumentId([unconfirmed, emailDelivery()])).toBe(DOCUMENT_ID)
  })

  it('is null when no delivery completed as sent with a file', () => {
    expect(latestSentDeliveryDocumentId([])).toBeNull()
    expect(
      latestSentDeliveryDocumentId([
        emailDelivery({ status: 'failed', document_attachment_id: null, sent_at: null }),
        emailDelivery({ status: 'pending', sent_at: null }),
        emailDelivery({ status: 'marked_sent', document_attachment_id: null }),
      ]),
    ).toBeNull()
  })
})

describe('deliveryHistoryEmptyState', () => {
  it('says a credit note issued after the history began was never emailed', () => {
    // A kreditfaktura issued through a door that sends nothing (the MCP and
    // v1 credit doors): status sent, no delivery row, created in November.
    expect(
      deliveryHistoryEmptyState({ status: 'sent', created_at: '2026-11-29T14:56:47.733Z', isCreditNote: true }),
    ).toBe('credit_note_not_emailed')
  })

  it('says an invoice issued after the history began was never emailed', () => {
    expect(
      deliveryHistoryEmptyState({ status: 'paid', created_at: '2026-09-01T08:00:00.000Z', isCreditNote: false }),
    ).toBe('not_emailed')
  })

  it('keeps the hedged text for a document created before the history began', () => {
    expect(
      deliveryHistoryEmptyState({ status: 'sent', created_at: '2026-07-20T10:00:00.000Z', isCreditNote: false }),
    ).toBe('predates_history')
    // The rollout days count as before: a send then may have left no row.
    expect(
      deliveryHistoryEmptyState({ status: 'credited', created_at: '2026-07-23T21:59:59.000Z', isCreditNote: false }),
    ).toBe('predates_history')
    expect(
      deliveryHistoryEmptyState({ status: 'sent', created_at: '2026-07-23T22:00:00.000Z', isCreditNote: false }),
    ).toBe('not_emailed')
  })

  it('keeps the hedged text when the creation time cannot be read', () => {
    expect(deliveryHistoryEmptyState({ status: 'sent', created_at: '', isCreditNote: true })).toBe('predates_history')
  })

  it('shows nothing for a document that was never issued', () => {
    for (const status of ['draft', 'cancelled']) {
      expect(
        deliveryHistoryEmptyState({ status, created_at: '2026-11-29T14:56:47.733Z', isCreditNote: false }),
      ).toBeNull()
    }
  })
})
