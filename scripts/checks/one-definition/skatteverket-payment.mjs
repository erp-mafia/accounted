export default {
  rule: 'skatteverket-payment',
  says: 'A bank line pays Skatteverket when it is money out that names Skatteverket, goes to bankgiro 5050-1055 or carries the OCR of the company\'s own skattekonto, so whoever asks brings that OCR (ownSkattekontoOcrFor).',
  home: 'src/lib/bookkeeping/skatteverket-payment.ts: isSkatteverketPayment, mayPaySkatteverket; the OCR: src/lib/bookkeeping/own-skattekonto-ocr.ts',
  why: 'A payment whose bank text is the OCR alone was taken for an ordinary purchase, and a door that asks without the OCR would still book it by habit or with moms while the others book it on the skattekonto.',
  match: [
    // Asked without the company's OCR, whatever the row is written as (calls inside it too).
    /(?:isSkatteverketPayment|precedentText)\((?:[^()]|\([^()]*\))*,\s*null\s*\)/,
    // The filter written by hand.
    /ilike\.\*skatteverket\*/i,
  ],
  sanctioned: ['lib/bookkeeping/skatteverket-payment.ts'],
  allowed: {
    'lib/transactions/own-transfer.ts': 'Asked per row before any read; the pairs found are asked again with the OCR in loadOwnTransferProposals.',
  },
}
