export default {
  rule: 'service-outage',
  says: 'Whether a call failed because the database, the storage or a provider was away or had no room for it is read by isOutage: a 5xx, 408, 425 or 429, no answer at all, or the database\'s own codes for it. A job that handles files leaves the file for a new try then, and never counts or stamps it as failed.',
  home: 'src/lib/errors/outage.ts: isOutage',
  why: 'The underlag import counted the files an outage met as failed and reported the run complete, the document read job stamped them as handled, and a received mail was taken as filed, so a few minutes without a database lost them for good.',
  match: [
    // A second copy.
    /(?:function|const)\s+isOutage\b/,
    // PostgREST without a connection and storage-js without an answer, read by hand.
    /PGRST00[0-3]/,
    /['"]StorageUnknownError['"]/,
    // The status alone: it misses the database's codes and the status storage names in statusCode.
    />=\s*500\b.*\b(?:408|429)\b|\b(?:408|429)\b.*>=\s*500\b/,
  ],
  sanctioned: ['lib/errors/outage.ts'],
  allowed: {
    'lib/documents/archive-upload.ts': 'Another question, in the browser: whether the same file is worth sending again, from the status our own route answered.',
    'lib/documents/inbox-extraction/extraction-failure.ts': 'The AI provider\'s own errors: its body types, SDK class names and the bracketed status Bedrock writes in the message.',
  },
  scan: [
    'lib/errors/',
    'lib/core/documents/',
    'lib/documents/',
    'lib/intake/',
    'app/api/documents/',
    'extensions/general/arcim-migration/',
    'extensions/general/document-extraction/',
    'extensions/general/invoice-inbox/',
    'extensions/general/mail/',
  ],
}
