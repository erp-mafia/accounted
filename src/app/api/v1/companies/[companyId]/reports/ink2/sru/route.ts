/**
 * GET /api/v1/companies/{companyId}/reports/ink2/sru: the INK2 SRU files
 * (INFO.SRU + BLANKETTER.SRU, ISO 8859-1) zipped, byte-identical to the
 * dashboard's format=sru download. The JSON is GET /reports/ink2.
 */
import { z } from 'zod'
import { v1ReportFileHandler } from '@/lib/api/v1/report-file-route'
import { getInk2SruFile } from '@/lib/reports/filing-report-service'

export const GET = v1ReportFileHandler({
  operation: 'reports.ink2.sru',
  path: '/api/v1/companies/:companyId/reports/ink2/sru',
  summary: 'INK2 SRU files (INFO.SRU + BLANKETTER.SRU) as a zip, for upload at skatteverket.se.',
  description:
    'The income tax return of an aktiebolag or ekonomisk förening as the two SRU files Skatteverket\'s filöverföring takes, ISO 8859-1 encoded and zipped, byte-identical to the dashboard download. The figures are those of GET /reports/ink2 for the same period. Nothing is sent to Skatteverket: the user uploads the files, reviews and signs there.',
  useWhen: 'The INK2 figures are reviewed and the files are to be uploaded at skatteverket.se (Filöverföring).',
  doNotUseFor: 'Reading the figures (GET /reports/ink2), or an enskild firma (GET /reports/ne-bilaga/sru).',
  pitfalls: [
    'Unzip and upload INFO.SRU and BLANKETTER.SRU under exactly those names; do not re-encode them to UTF-8.',
    'The upload is an utkast: the return counts as filed only once it is signed on Mina sidor at Skatteverket, by a firmatecknare registered at Bolagsverket who signs alone, the vd, or the company\'s deklarationsombud. Do not report it as filed after the upload alone.',
    'Filöverföring takes the whole return from the file. A return that needs figures the file does not carry (see the pitfalls of GET /reports/ink2 and its warnings) is filed in Skatteverket\'s e-tjänst Inkomstdeklaration 2, 3 och 4 instead of uploading the file; after a correction, upload new files and sign again (the signed return received last applies).',
    'Only for aktiebolag and ekonomisk förening: another legal form answers 400 TAX_DECL_INK2_WRONG_LEGAL_FORM.',
    'Refused while an SIE import is unfinished: complete or undo it first.',
    'A declaration with sruBlockers (an account without an SRU field, a balance sheet that does not tie, a closed year whose resultatavslut did not put the declared result into fritt eget kapital, 2090-2099, a postnummer or postort missing or malformed in the company details, which INFO.SRU must carry, the register naming the company as an ideell förening, which files INK3, or an enskild firma, whose owner files the NE) answers 422 TAX_DECL_INK2_SRU_BLOCKED with the reason in details.reason: correct the books (or, when the register names another legal form, have support correct the company form), do not retry.',
    'A register form Accounted does not book for yet (handelsbolag, kommanditbolag, stiftelse, samfällighetsförening) or a bostadsrättsförening does not refuse the file: the first warning names it, and the file follows the aktiebolag or ekonomisk förening rules.',
  ],
  contentType: 'application/zip',
  errorCodes: ['FISCAL_PERIOD_NOT_FOUND', 'TAX_DECL_INK2_WRONG_LEGAL_FORM', 'TAX_DECL_INK2_SRU_BLOCKED', 'FILING_IDENTITY_REFUSED', 'TAX_DECL_GENERATION_FAILED'],
  query: z.object({ period_id: z.string().uuid().describe('The fiscal period (räkenskapsår) id.') }),
  build: (ctx, { period_id }) => getInk2SruFile(ctx, period_id),
})
