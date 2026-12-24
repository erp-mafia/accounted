export default {
  rule: 'no-business-document',
  says: 'Whether a reading says the document is no business document of the company has one answer: documentKind other, no seller named, and not the company\'s own sale.',
  home: 'src/lib/intake/nothing-to-book.ts: readsAsNoBusinessDocument',
  why: 'A mailbox mail that is a conversation, a notification or a ticket was asked "Vem betalade?"; the sorter that takes it out and the Inkorg that says "Inget att bokföra" must read it the same way.',
  match: [
    // documentKind 'other' tested together with an empty seller by hand.
    /documentKind\s*===\s*'other'[^;\n]*supplier\??\.name/,
    /supplier\??\.name[^;\n]*documentKind\s*===\s*'other'/,
  ],
  sanctioned: ['lib/intake/nothing-to-book.ts'],
}
