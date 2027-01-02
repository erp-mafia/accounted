export default {
  rule: 'readable-payee',
  says: 'Which employee a bank payment goes to, and to which account (payee_source employee: a salary or an utlägg), is answered to a key with payroll:read; every other key reads that it goes to an employee, with its amount and dates, and is handed no link whose page says it.',
  home: 'src/lib/payments/orders/readable-payee.ts: payeesAsReadBy for an answer that names payees, paysEmployee for whether one names an employee; mayHoldItsLink in src/lib/pending-operations/readable-proposal.ts for the link to an approval',
  why: 'The payments are read with suppliers:read and the forecast with reports:read, a default scope: a door that answers a payee as the order carries it gives out who is paid, and part of the account.',
  match: [
    /\bpayee_name\b/,
    /\btoOrderOut\(/,
    // The links whose page names who is paid, to whoever opens it.
    /\b(?:ensureBankIdLink|bankIdApprovalLinks|issuePaymentSigningLink)\(/,
  ],
  sanctioned: ['lib/payments/orders/readable-payee.ts'],
  allowed: {
    'extensions/general/mcp-server/server.ts': 'hands out a link to an approval by mayHoldItsLink.',
    'lib/forecast/adapters/payment-orders.ts': 'buildCashForecast hands it the orders through payeesAsReadBy.',
    'lib/operations/payment-orders.ts': 'answers its payees and accounts through payeesAsReadBy; what a proposal stores is cut where it is read (readable-proposal.ts).',
    'lib/operations/payment-signing-links.ts': 'issuePaymentSigningLink refuses a payment to an employee to a key without payroll:read.',
    'lib/operations/salary-run-bank-payment.ts': 'answers its payments, and a refusal that names whom an earlier run paid, through payeesAsReadBy; its preview is read through previewAsReadBy.',
    'lib/operations/supplier-payment-batches.ts': 'a payment file pays supplier invoices, never an employee.',
  },
  scan: ['app/api/v1/', 'extensions/general/mcp-server/', 'lib/forecast/', 'lib/operations/', 'lib/questions/'],
}
