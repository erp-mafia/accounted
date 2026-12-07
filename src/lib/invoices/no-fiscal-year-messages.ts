/**
 * What a send says when no fiscal year covers the invoice date: the date and
 * the way on. A draft can also be given another date; an issued invoice keeps
 * its date, so the year is its only way on. The issue step every send door
 * runs (issue-and-book-invoice.ts) and the Peppol send, whose delivery needs
 * the year as its retention basis (peppol-send-service.ts), say it alike.
 */
export function noFiscalYearMessages(invoiceDate: string, draft: boolean): { messageSv: string; messageEn: string } {
  const sv = `Det finns inget räkenskapsår som täcker fakturadatumet ${invoiceDate}. Skapa räkenskapsåret under Inställningar → Bokföring → Räkenskapsår`
  const en = `No fiscal year covers the invoice date ${invoiceDate}. Create the fiscal year under Settings → Bookkeeping → Fiscal years`
  return draft
    ? { messageSv: `${sv}, eller ändra fakturadatumet.`, messageEn: `${en}, or change the invoice date.` }
    : { messageSv: `${sv} och försök igen.`, messageEn: `${en} and try again.` }
}
