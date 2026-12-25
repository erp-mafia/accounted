export default {
  rule: 'return-to-sign',
  says: 'A declaration sent to Skatteverket is told as waiting for a signature only when Accounted has looked since: the momsdeklaration in Skatteverket\'s list of filed returns, the arbetsgivardeklaration on the synced skattekonto. Without such a look its deadline is told instead.',
  home: 'src/lib/worklist/returns-to-sign.ts: readReturnsToSign (listReturnsToSign in categories.ts for Att göra)',
  why: "The stored state says that a return was sent, never that it is still unsigned: the signature is made on Skatteverket's site. A list read straight from that state asks people to sign what they have signed.",
  match: [/\bagi_submission_%/],
  sanctioned: ['lib/worklist/returns-to-sign.ts'],
}
