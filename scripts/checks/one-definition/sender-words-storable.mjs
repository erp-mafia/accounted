export default {
  rule: 'sender-words-storable',
  says: 'A row keeps a sender\'s words (an Inkorg row\'s sender, subject and text, a chat message\'s text) only as storableText or storableJson made them.',
  home: 'src/lib/invariants/storable-text.ts: storableText, storableJson',
  why: 'Postgres refused the row of a mail whose text held U+0000, and the error row that should have shown it, so the receipt was gone; the receipt hunt and the chat wrote the same words with only a log line for the refusal.',
  match: [
    // The columns set from something else than the same column of a stored row, a type or a literal.
    /\b(email_from|email_subject|email_body_text|body_text)\s*(?::|=(?![=>]))(?!.*\b\1\b)(?!.*\bstorable(?:Text|Json)\()(?!\s*(?:null|string|z)\b|\s*['"]|\s*`[^`$]*`)/,
  ],
  scan: ['app/', 'extensions/', 'lib/'],
  // The doors that put the words through storableJson once, as they come in. A new
  // one files through uploadAndExtract, or does the same and is named here.
  sanctioned: [
    'extensions/general/invoice-inbox/lib/file-received-mail.ts',
    'extensions/general/invoice-inbox/lib/upload-and-extract.ts',
    // Its messages come from lib/webhook-parse.ts, which does it.
    'extensions/general/whatsapp-inbox/index.ts',
    // Its hits come from lib/receipt-hunt/hunt.ts, which does it.
    'lib/receipt-hunt/ingest.ts',
  ],
  allowed: {
    'extensions/general/whatsapp-inbox/lib/graph-api.ts': 'our own reply, not a sender\'s words.',
    'lib/invoices/peppol-inbox-delivery.ts': 'the supplier\'s name in an e-invoice: a refused row is thrown, tried again and paged (api/peppol/inbound/cron), and the received XML stays as it came.',
    'lib/stripe/billing-invoice-inbox.ts': 'our own name on our own invoice.',
    'lib/worklist/gjort.ts': 'read from the copy a removed item left, not written.',
  },
}
