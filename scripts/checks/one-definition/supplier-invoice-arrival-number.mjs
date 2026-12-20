export default {
  rule: 'supplier-invoice-arrival-number',
  says: 'A new supplier invoice draws its ankomstnummer and is inserted in one step, which draws again when an invoice registered at the same moment took the number.',
  home: 'src/lib/supplier-invoices/arrival-number.ts: insertWithArrivalNumber',
  why: 'get_next_arrival_number reserves nothing. Four doors drew a number and inserted on their own, and each failed the caller when two invoices were registered at once.',
  sanctioned: ['lib/supplier-invoices/arrival-number.ts'],
  match: [/rpc\(\s*['"]get_next_arrival_number['"]/],
}
