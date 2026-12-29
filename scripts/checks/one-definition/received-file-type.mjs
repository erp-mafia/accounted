export default {
  rule: 'received-file-type',
  says: 'A received file is the PDF or the picture its bytes show, else the type it was called. The archive settles it for every file it stores; a door that has the bytes asks the same function.',
  home: 'src/lib/core/documents/file-type.ts: receivedFileType (leavesTypeOpen for a file not fetched yet); lib/documents/uploaded-file-type.ts for a form\'s File and for one not sent yet; lib/documents/picked-file.ts for one picked in the browser',
  why: 'Each door read a file\'s type its own way, most of them from what the sender called it: a receipt photographed as a JPEG and mailed as application/pdf, or a PDF called image/pdf, was refused, and the person was asked to send the same file again.',
  match: [
    // The bytes read by hand: the detector, a PDF's marker compared, a JPEG's signature.
    /\bdetectFileMagic\(/,
    /(?:[!=]==?\s*|(?:startsWith|includes|indexOf)\(\s*)['"`]%PDF/,
    /0xff\b.*0xd8\b/i,
    // A list asked about what the sender called the file: the Inkorg's, the archive's, and the archive's own check.
    /\b(?:(?:INBOX_UPLOAD|ALLOWED_DOCUMENT)_TYPES\.includes|UPLOAD_ALLOWED_MIME_TYPES\.has)\(\s*[\w.]+\.(?:type|contentType|mimeType)\b/,
    /\bvalidateDocumentFile\(.*\btype:\s*(?:\w+\.(?:type|contentType|mimeType)\b|declaredDocumentType\()/,
  ],
  sanctioned: [
    'lib/core/documents/file-type.ts',
    // Holds the content against the type the home settled.
    'lib/core/documents/document-service.ts',
    // The browser's own look before it sends: it has no bytes yet.
    'lib/documents/upload-types.ts',
  ],
  allowed: {
    'app/api/byra/brand/logo/route.ts': 'a logo is taken on its bytes alone, whatever it is called.',
    'app/api/settings/logo/route.ts': 'a logo is taken on its bytes alone, whatever it is called.',
    'extensions/general/arcim-migration/lib/import-documents.ts': 'whether the old system answered with an invoice\'s PDF or with an error page. A file on a verifikat asks the home.',
    'extensions/general/invoice-inbox/lib/fetch-linked-document.ts': 'whether a link in a mail answered with a PDF or with a web page: nobody sent it as a file.',
    'lib/vendor-logos/image.ts': 'logos fetched from a supplier\'s site, in formats the archive does not take.',
  },
}
