export default {
  rule: 'mail-envelope-triage',
  says: 'Which mail of a connected mailbox is opened is decided from its envelope by one definition: the receipt hunt drops newsletters and calendar notices among its search hits, and the mail reader opens only a mail that names itself as a business document and was not sent by the mailbox.',
  home: 'src/extensions/general/mail/lib/envelope-triage.ts: looksLikeReceipt, isBusinessDocumentMail',
  why: 'The hunt and the scheduled reader both choose mail from a mailbox the company granted read access to; two vocabularies would let one reader open mail the other leaves unread, and the promise is that only business mail is opened.',
  match: [
    // The hunt's pre-filter written again.
    /nyhetsbrev[^\n]*newsletter|newsletter[^\n]*nyhetsbrev/i,
    // The reader's document vocabulary written again.
    /orderbekr[^\n]*bokningsbekr|bokningsbekr[^\n]*orderbekr/i,
  ],
  sanctioned: ['extensions/general/mail/lib/envelope-triage.ts'],
}
