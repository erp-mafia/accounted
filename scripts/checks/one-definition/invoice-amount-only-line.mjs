export default {
  rule: 'invoice-amount-only-line',
  says: 'Which invoice rows may print only their description and amount (amount_only at quantity 1, without a discount, not goods, not on a följesedel) has one answer for the API schema, the MCP tools, the write path, the editor and the PDF.',
  home: 'src/lib/invoices/amount-only-line.ts: amountOnlyLineIssue, canMarkAmountOnly, printsAmountOnly',
  why: 'Hiding quantity and unit price is lawful only for a service whose printed amount is the unit price excluding VAT (ML 17 kap 24 § p.7 and p.9); a door with its own copy could hide them on a row where it is not.',
  match: [/\bamount_only\b[^\n]*&&[^\n]*\bquantity\b/, /\bquantity\b[^\n]*&&[^\n]*\bamount_only\b/],
  scan: ['components/invoices/', 'lib/invoices/', 'lib/api/schemas.ts', 'extensions/general/mcp-server/'],
  sanctioned: ['lib/invoices/amount-only-line.ts'],
}
