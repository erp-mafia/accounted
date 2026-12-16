import {
  CREATE_FISCAL_YEAR_EN,
  CREATE_FISCAL_YEAR_SV,
  EXTEND_FIRST_FISCAL_YEAR_EN,
  EXTEND_FIRST_FISCAL_YEAR_SV,
} from '@/lib/errors/missing-fiscal-year'

/**
 * What a send says when no fiscal year covers the invoice date: the date and
 * the way on. A draft can also be given another date; an issued invoice keeps
 * its date, so the year is its only way on. The issue step every send door
 * runs (issue-and-book-invoice.ts) and the Peppol send, whose delivery needs
 * the year as its retention basis (peppol-send-service.ts), say it alike.
 */
export function noFiscalYearMessages(invoiceDate: string, draft: boolean): { messageSv: string; messageEn: string } {
  const sv = `Det finns inget räkenskapsår som täcker fakturadatumet ${invoiceDate}. ${CREATE_FISCAL_YEAR_SV}`
  const en = `No fiscal year covers the invoice date ${invoiceDate}. ${CREATE_FISCAL_YEAR_EN}`
  return draft
    ? {
        messageSv: `${sv}, eller ändra fakturadatumet. ${EXTEND_FIRST_FISCAL_YEAR_SV}`,
        messageEn: `${en}, or change the invoice date. ${EXTEND_FIRST_FISCAL_YEAR_EN}`,
      }
    : {
        messageSv: `${sv} och försök igen. ${EXTEND_FIRST_FISCAL_YEAR_SV}`,
        messageEn: `${en} and try again. ${EXTEND_FIRST_FISCAL_YEAR_EN}`,
      }
}
