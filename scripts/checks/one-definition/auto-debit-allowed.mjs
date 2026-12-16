export default {
  rule: 'auto-debit-allowed',
  says: '"Dras automatiskt" (auto_debit) is turned on for a supplier invoice only when it is no credit note and no open payment file or bank payment carries it, on the detail page and through the shared header update (dashboard, v1 PATCH, MCP).',
  home: 'src/lib/supplier-invoices/auto-debit.ts: autoDebitBlock',
  why: 'the conditions lived only in the page that hides the checkbox, so the API and agent doors could have marked an invoice already on its way to the bank and had it paid twice.',
  match: [
    // !lifecycle?.batch && !lifecycle?.payment_order beside an auto_debit
    // decision: the rule spelled out at a door.
    /auto_?debit[^\n]*\b(?:batch|payment_order)\b[^\n]*\b(?:batch|payment_order)\b/i,
    /\b(?:batch|payment_order)\b[^\n]*\b(?:batch|payment_order)\b[^\n]*auto_?debit/i,
  ],
  sanctioned: ['lib/supplier-invoices/auto-debit.ts'],
}
