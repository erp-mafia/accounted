export default {
  rule: 'handed-out-file-name',
  says: 'A stored document leaves Accounted under the sender\'s name with the extension of the type it is stored as; the stored name and the one shown in the app are the sender\'s.',
  home: 'src/lib/documents/upload-types.ts: downloadFileName',
  why: 'A photo mailed as kvitto.pdf is stored as the JPEG it is, and every door handed it out as kvitto.pdf: the computer opened it as a damaged PDF.',
  match: [
    // The stored name put in a header, a signed link or an attachment as it is.
    /\bcontentDisposition\([^()]*\bfile_name\b/,
    /\b(?:filename|download):\s*[\w.!?[\]]*\bfile_name\b/,
    // An extension swapped by hand on the way out.
    /\bcontentDisposition\([^()]*\.replace\(/,
  ],
  sanctioned: ['lib/documents/upload-types.ts'],
  allowed: {
    'app/(dashboard)/invoices/rot-rut/page.tsx': 'the XML file the app makes and names itself.',
    'lib/invoices/invoice-attachments.ts': 'the file as it is read: the mail and the e-invoice name it as they send it, and a refusal names it as the app lists it.',
    'lib/invoices/peppol-send-service.ts': 'the name in a refusal, as the app lists the file.',
  },
}
