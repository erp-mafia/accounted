/**
 * The Aktiekapital note prints the figures in the company settings, which are
 * today's, and the balance sheet what the books hold on the post at the
 * year's end: one amount from two places. ÅRL 2 kap. 3 § has the balance
 * sheet and the notes drawn up "som en helhet", so when they differ one of
 * them is wrong, and only a person knows which. Said with the report's other
 * warnings (build-data.ts), and by an iXBRL document made from a report that
 * does not say it yet (ixbrl/document/sections.ts); there the note's amount is
 * left untagged.
 */
const kr = (amount: number) => `${amount.toLocaleString('sv-SE', { maximumFractionDigits: 0 })} kr`

export function shareCapitalMismatch(inNote: number, onBalanceSheet: number | null): string | null {
  if (inNote === onBalanceSheet) return null
  return `Aktiekapitalet i noten (${kr(inNote)}) skiljer sig från aktiekapitalet i balansräkningen (${kr(onBalanceSheet ?? 0)}). Båda ska visa vad som var registrerat vid räkenskapsårets slut, även om det har ändrats sedan dess: stäm av konto 2081, och aktiekapital och antal aktier under Inställningar → Företaget → Företagsuppgifter.`
}
