/**
 * The årsredovisning's files and the INK2 SRU files as links an agent hands
 * to the user: never the bytes. The rules live in
 * lib/bokslut/arsredovisning/download-links.ts.
 *
 * MCP only. A v1 client already fetches the bytes from the v1 file routes
 * (GET .../arsredovisning/pdf, .../arsredovisning/ixbrl, /reports/ink2/sru),
 * and app_url, the heart of this answer, is a session route for the user's
 * browser, which an API client has no use for. The links follow the MCP file
 * links (extensions/general/mcp-server/file-links.ts): app_url opens in the
 * user's own Accounted session, and a stored copy adds a one-hour signed
 * download_url whose token rides in download_headers (in the URL itself on
 * a self-host without NEXT_PUBLIC_APP_URL, as every MCP file link there).
 */
import { z } from 'zod'
import { ARSREDOVISNING_FILE_KINDS, getArsredovisningFileLinks } from '@/lib/bokslut/arsredovisning/download-links'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const FileLink = z.object({
  kind: z
    .enum(ARSREDOVISNING_FILE_KINDS)
    .describe('pdf_draft, pdf_version, ixbrl_version (rendered on the click); signed_pdf, filed_ixbrl (stored copies; filed_ixbrl once Bolagsverket received the file); ink2_sru (rendered).'),
  label: z.string().describe('What the file is, to tell the user.'),
  annual_report_version_id: z.string().uuid().nullable(),
  version_number: z.number().int().nullable(),
  file_name: z.string().nullable().describe('The stored copy\'s name; null for a file rendered on the click.'),
  content_type: z.string(),
  app_url: z.string().describe('For the user: opens the file in their browser when they are signed in to Accounted with this company active. Carries no token.'),
  document_id: z.string().uuid().nullable().describe('The stored copy (gnubok_get_document_content); null for a rendered file.'),
  download_url: z
    .string()
    .nullable()
    .describe(
      'Stored copies only: a signed link until expires_at, for a client that fetches the bytes itself. With download_headers it does not open in a browser; with none (a self-host without NEXT_PUBLIC_APP_URL) the token is in the link itself.',
    ),
  download_headers: z.record(z.string(), z.string()),
  expires_at: z.string().nullable().describe('When download_url stops working: one hour.'),
})

export const arsredovisningFiles = defineOperation({
  id: 'arsredovisning.files',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The årsredovisning PDF, iXBRL, signed and filed copies and the INK2 SRU files of a räkenskapsår, as links for the user.',
    description:
      'Every file of the årsredovisning for a räkenskapsår as a link, never the bytes: the PDF of the live draft, the PDF and the iXBRL (XHTML) of each version locked for signing or later, the signed PDF a completed BankID signing sealed, the exact file Bolagsverket received, and the INK2 SRU files (INFO.SRU and BLANKETTER.SRU) for an aktiebolag. ' +
      'Each file has app_url, a session route of the app that opens or downloads it in the user\'s browser when they are signed in to Accounted. A stored copy (the signed PDF, the filed file) also has download_url, a signed link valid one hour for a client that fetches the bytes itself, with its token in download_headers (on a self-host without NEXT_PUBLIC_APP_URL, in the link itself). With annual_report_version_id, only that version\'s files, whatever its status. Read-only.',
    useWhen:
      'The user wants the årsredovisning to read, print or sign on paper, the signed or filed copy for the archive, or the SRU files to upload at skatteverket.se.',
    doNotUseFor:
      'The report content as data (gnubok_preview_arsredovisning), the figures of the declaration (gnubok_get_ink2_declaration), the iXBRL pre-flight (gnubok_validate_arsredovisning_ixbrl) or the BankID evidence package, which carries full personnummer and stays in the company\'s archive.',
    pitfalls: [
      'Give the user app_url. download_url is for a client that fetches the bytes itself: where download_headers is set, its token travels there and the link does not open in a browser.',
      'app_url opens for the company that is active in the user\'s Accounted: a user with several companies switches to this one first.',
      'A rendered file (no document_id) is built on the click: the draft PDF and the SRU files from the books as they are then, a version as it was frozen. The draft PDF and the SRU files are refused while an SIE import is unfinished, the SRU files also when the books block them (gnubok_get_ink2_declaration names the reason).',
      'Without annual_report_version_id a saved draft version or a superseded version is not listed; ask for it by id.',
      'A filing is listed once Bolagsverket received the file (an upload with its idnummer); an attempt that stopped before, or whose upload is unconfirmed, is not.',
      'No draft PDF for a legal form that prepares no årsredovisning (enskild firma, ideell förening), and no ink2_sru entry for one that does not file INK2.',
    ],
    example: {
      request: { fiscal_period_id: '7c2b…' },
      response: {
        data: {
          fiscal_period_id: '7c2b…',
          period: { start: '2026-01-01', end: '2026-12-31' },
          files: [
            {
              kind: 'pdf_version',
              label: 'Årsredovisning version 2 (signed), PDF',
              annual_report_version_id: '4e7d…',
              version_number: 2,
              file_name: null,
              content_type: 'application/pdf',
              app_url: 'https://app.accounted.se/api/bookkeeping/fiscal-periods/7c2b…/arsredovisning/pdf?version=4e7d…',
              document_id: null,
              download_url: null,
              download_headers: {},
              expires_at: null,
            },
            {
              kind: 'signed_pdf',
              label: 'Årsredovisning version 2 (signed), signed with BankID: the signed PDF with its signature page',
              annual_report_version_id: '4e7d…',
              version_number: 2,
              file_name: 'arsredovisning-2026-12-31-signerad.pdf',
              content_type: 'application/pdf',
              app_url: 'https://app.accounted.se/api/documents/9a1f…/inline?original=1',
              document_id: '9a1f…',
              download_url: 'https://app.accounted.se/api/storage/sign/documents/documents/…',
              download_headers: { Authorization: 'Bearer …' },
              expires_at: '2027-03-10T13:00:00.000Z',
            },
          ],
          download_note: 'Give the user app_url: …',
        },
        meta: META,
      },
    },
  },
  input: z.object({
    fiscal_period_id: z.string().uuid().describe('The fiscal period (räkenskapsår) id, from gnubok_list_fiscal_periods.'),
    annual_report_version_id: z
      .string()
      .uuid()
      .optional()
      .describe('One version\'s files only (gnubok_list_arsredovisning_versions); omit for the draft, every version locked for signing or later, the filed copies and the SRU files.'),
  }),
  output: z.object({
    fiscal_period_id: z.string().uuid(),
    period: z.object({ start: z.string(), end: z.string() }),
    files: z.array(FileLink),
    download_note: z.string().nullable().describe('Which link is for whom, when a stored copy has a download_url with headers.'),
  }),
  errorCodes: ['PERIOD_NOT_FOUND', 'NOT_FOUND'],
  mcp: {
    name: 'gnubok_get_arsredovisning_files',
    title: 'Get Annual Report Files',
    description:
      'Links to the årsredovisning files of a räkenskapsår, never the bytes: the PDF (draft and each locked version), the iXBRL, the BankID-signed PDF, the copy filed with Bolagsverket and the INK2 SRU files. Give the user app_url; it opens in their browser.',
    visibility: 'search',
    keywords: [
      'årsredovisning pdf',
      'ladda ner årsredovisning',
      'signerad årsredovisning',
      'inlämnad årsredovisning',
      'ixbrl',
      'sru-filer',
      'ink2 sru',
      'blanketter.sru',
    ],
  },
  run: (ctx, { fiscal_period_id, annual_report_version_id }) =>
    getArsredovisningFileLinks(ctx, fiscal_period_id, annual_report_version_id),
})
