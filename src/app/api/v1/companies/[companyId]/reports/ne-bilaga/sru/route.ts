/**
 * GET /api/v1/companies/{companyId}/reports/ne-bilaga/sru: the NE-bilaga SRU
 * files (INFO.SRU + BLANKETTER.SRU, ISO 8859-1) zipped, byte-identical to
 * the dashboard's format=sru download. The file carries the owner's full
 * personnummer (the enskild firma's org number): it is the filing, so it is
 * exact. The JSON (GET /reports/ne-bilaga) masks it.
 *
 * The blankettblock is the NE as far as the books go (sida 1 and sida 2 to
 * R14), so the docs send it to the import in Skatteverket's e-tjänst
 * Inkomstdeklaration 1, where the owner completes the rest before signing,
 * and away from Filöverföring, where a bilaga counts as filed on arrival
 * (Skatteverket, "Teknisk information om filöverföring": "Filöverförda
 * bilagor räknas som inlämnade även om deklarationen inte skrivits under").
 */
import { z } from 'zod'
import { v1ReportFileHandler } from '@/lib/api/v1/report-file-route'
import { getNeSruFile } from '@/lib/reports/filing-report-service'
import { neSida2Step } from '@/lib/bokslut/enskild-firma/ne-sida2-confirmed'

export const GET = v1ReportFileHandler({
  operation: 'reports.ne-bilaga.sru',
  path: '/api/v1/companies/:companyId/reports/ne-bilaga/sru',
  summary: 'NE-bilaga SRU files (INFO.SRU + BLANKETTER.SRU) as a zip, for import in Skatteverket\'s e-tjänst Inkomstdeklaration 1.',
  description:
    'The enskild firma\'s NE-bilaga as SRU files, ISO 8859-1 encoded and zipped, byte-identical to the dashboard download. BLANKETTER.SRU holds one NE blankettblock: the räkenskapsår (7011/7012), the balansräkning B1-B16, the räkenskapsschema R1-R11 and, of sida 2, R12 (the booked result) with R13 and R14 (the tax adjustments the books give), and the figures after R29 (R30-R43: räntefördelning, periodiseringsfond, expansionsfond, pension savings, egenavgifter) that the owner confirmed in the dashboard\'s year-end step and that still equal what the books and the owner\'s inputs give; a confirmed figure that moved since is left out and named in the warnings of GET /reports/ne-bilaga. It is not the whole NE: the rest of sida 2 (R15-R28, and R44-R48 with the result R47/R48 that goes to Inkomstdeklaration 1) and the sida 1 uppgifter the owner has not answered in the year-end step (verksamhetens art 7020, vanligt årsbokslut 7023, uppdragstagare 8046/8047; passiv 7021 follows the egenavgift category) or the file never fills in (7024, 7025) are the owner\'s to complete. The owner imports blanketter.sru in Skatteverket\'s e-tjänst Inkomstdeklaration 1 (Bilagor, Importera vid Enskild näringsverksamhet (NE)), completes the NE there (the sida 2 figures: MCP gnubok_preview_ef_declaration) and signs Inkomstdeklaration 1, which counts as filed once signed. The figures are those of GET /reports/ne-bilaga for the same period. The file carries the owner\'s full personnummer (the identifier Skatteverket files it under). Nothing is sent to Skatteverket from here.',
  useWhen: 'The NE figures are reviewed and the owner is to import blanketter.sru in Skatteverket\'s e-tjänst Inkomstdeklaration 1.',
  doNotUseFor: 'Reading the figures (GET /reports/ne-bilaga), an aktiebolag (GET /reports/ink2/sru), or Skatteverket\'s e-tjänst Filöverföring (see pitfalls).',
  pitfalls: [
    'The zip and its file name contain the owner\'s personnummer: store and forward it as personal data.',
    'Do not send these files through Skatteverket\'s e-tjänst Filöverföring: a filöverförd bilaga counts as filed even before Inkomstdeklaration 1 is signed, and this blankettblock lacks R15-R28 and R44-R48, so the NE on file would lack the result that goes to Inkomstdeklaration 1. A correction must then be a complete blankettblock; single field codes are not accepted.',
    'Unzip and import BLANKETTER.SRU alone (Skatteverket\'s steps call it blanketter.sru); do not re-encode it to UTF-8. INFO.SRU is the envelope Filöverföring asks for; it is left out of the zip when the company details lack a postnummer or postort it can carry.',
    'Only for enskild firma: another legal form answers 400 TAX_DECL_NE_WRONG_LEGAL_FORM.',
    'A declaration with sruBlockers (an account without a ruta, a balance on BAS class 9, R11 not the booked result, a booked periodiseringsfond or skatt, the register naming the firm as an aktiebolag, an ekonomisk förening or an ideell förening, which file INK2 or INK3) answers 422 TAX_DECL_NE_SRU_BLOCKED with the reason in details.reason: correct the books (or, when the register names another legal form, have support correct the company form), do not retry.',
    'A register form Accounted does not book for yet (handelsbolag, kommanditbolag, stiftelse, samfällighetsförening) does not refuse the file on its own: the first warning names it. A firm whose number is no personnummer is refused anyway, with 422 FILING_IDENTITY_REFUSED.',
  ],
  contentType: 'application/zip',
  errorCodes: ['FISCAL_PERIOD_NOT_FOUND', 'TAX_DECL_NE_WRONG_LEGAL_FORM', 'TAX_DECL_NE_SRU_BLOCKED', 'FILING_IDENTITY_REFUSED', 'TAX_DECL_GENERATION_FAILED'],
  query: z.object({ period_id: z.string().uuid().describe('The fiscal period (räkenskapsår) id.') }),
  // With the sida 2 figures the owner confirmed and that still hold.
  build: (ctx, { period_id }) => getNeSruFile(ctx, period_id, neSida2Step),
})
