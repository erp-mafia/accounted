// A text column of a bank row, or its counterparty's account.
const ROW_TEXT = '(?:description|original_description|merchant_name)'

export default {
  rule: 'skatteverket-payment',
  says: 'A bank line pays Skatteverket when it is money out that names Skatteverket, goes to bankgiro 5050-1055 or carries the OCR of the company\'s own skattekonto, so whoever asks brings that OCR (ownSkattekontoOcrFor).',
  home: 'src/lib/bookkeeping/skatteverket-payment.ts: isSkatteverketPayment, mayPaySkatteverket; the OCR: src/lib/bookkeeping/own-skattekonto-ocr.ts',
  why: 'A payment whose bank text is the OCR alone was taken for an ordinary purchase, and a door that asks without the OCR would still book it by habit or with moms while the others book it on the skattekonto.',
  match: [
    // Asked without the company's OCR, whatever the row is written as (calls inside it too).
    /(?:isSkatteverketPayment|precedentText|getSuggestedCategories|factsNamingRows|readSkattekontoBankRows|skattekontoBankRowCovers)\((?:[^()]|\([^()]*\))*,\s*(?:null|undefined|'')(?:\s+as\s+\w+)?\s*\)/,
    /\bmayPaySkatteverket\(\s*(?:null|undefined|'')/,
    /\bownOcr:\s*(?:null|undefined|'')/,
    // One part of the rule, asked of a bank row by hand.
    new RegExp(`\\bnamesSkatteverket\\([^)]*\\b${ROW_TEXT}\\b`),
    /\bisSkattekontoBankgiro\([^)]*\bcounterparty_account\b/,
    new RegExp(`skatteverket[^/]*/[a-z]*\\.test\\([^)]*\\b${ROW_TEXT}\\b`, 'i'),
    new RegExp(`\\b${ROW_TEXT}\\b.*\\.(?:includes|startsWith|match|search)\\([^)]*skatteverket`, 'i'),
    // The filter written by hand.
    /ilike\.[*%]skatteverket[*%]/i,
    /\.ilike\([^)]*skatteverket/i,
  ],
  sanctioned: ['lib/bookkeeping/skatteverket-payment.ts'],
  allowed: {
    'lib/transactions/own-transfer.ts': 'Asked per row before any read; the pairs found are asked again with the OCR in loadOwnTransferProposals.',
  },
}
