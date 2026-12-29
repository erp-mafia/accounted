export default {
  rule: 'bank-row-to-another-ocr',
  says: 'A bank row is paid to another OCR number than an invoice\'s when both are whole OCR numbers (check digit right) of one length that differ; any other number on the row says nothing.',
  home: 'src/lib/bankgiro/luhn.ts: isAnotherOcr',
  why: 'The warning before a payment is signed read it and the supplier invoice matcher did not, so a row paid to one month\'s OCR number was suggested for the other month\'s invoice of the same amount.',
  match: [
    /\b([\w.]+)\.length\s*===\s*([\w.]+)\.length\s*&&\s*\1\s*!==\s*\2(?![\w.])/,
    /(ocr|reference)\w*\.length\s*===\s*[\w.]*(ocr|reference)\w*\.length\b/i,
  ],
  sanctioned: ['lib/bankgiro/luhn.ts'],
  allowed: {},
}
