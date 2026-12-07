import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BokioApiError, BokioClient } from '../client';
import { BOKIO_BASE_URL } from '../config';
import { downloadBokioSalesDocumentPdf } from '../attachments';

const COMPANY_ID = 'ea9ee4dd-fae3-4aec-a7db-6fc9cc1f8135';
const DOCUMENT_ID = 'a419cf69-db6f-4de9-992c-b1a60942a443';

function pdf(): Response {
  return new Response(new TextEncoder().encode('%PDF-1.7'), {
    status: 200,
    headers: { 'content-type': 'application/pdf' },
  });
}

function refused(status: number): Response {
  return Response.json({ code: 'not-found', message: 'not found' }, { status });
}

function requestedPaths(): string[] {
  return vi.mocked(fetch).mock.calls.map(([url]) => String(url).replace(BOKIO_BASE_URL, ''));
}

describe('downloadBokioSalesDocumentPdf', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn());
  });

  it("reads an invoice's PDF from the invoice register's download", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(pdf());

    const file = await downloadBokioSalesDocumentPdf(new BokioClient(), 'token', COMPANY_ID, DOCUMENT_ID, false);

    expect(new TextDecoder().decode(file.bytes)).toBe('%PDF-1.7');
    expect(file.contentType).toBe('application/pdf');
    expect(requestedPaths()).toEqual([`/companies/${COMPANY_ID}/invoices/${DOCUMENT_ID}/download`]);
  });

  it("reads a credit note's PDF from the credit-note register's download", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(pdf());

    await downloadBokioSalesDocumentPdf(new BokioClient(), 'token', COMPANY_ID, DOCUMENT_ID, true);

    expect(requestedPaths()).toEqual([`/companies/${COMPANY_ID}/credit-notes/${DOCUMENT_ID}/download`]);
  });

  it('asks the invoice register for a credit note the credit-note register does not know', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(refused(404)).mockResolvedValueOnce(pdf());

    await downloadBokioSalesDocumentPdf(new BokioClient(), 'token', COMPANY_ID, DOCUMENT_ID, true);

    expect(requestedPaths()).toEqual([
      `/companies/${COMPANY_ID}/credit-notes/${DOCUMENT_ID}/download`,
      `/companies/${COMPANY_ID}/invoices/${DOCUMENT_ID}/download`,
    ]);
  });

  it('passes any other refusal of a credit note on, without asking again', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(refused(403));

    const error = await downloadBokioSalesDocumentPdf(new BokioClient(), 'token', COMPANY_ID, DOCUMENT_ID, true)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BokioApiError);
    expect(error).toMatchObject({ statusCode: 403 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
