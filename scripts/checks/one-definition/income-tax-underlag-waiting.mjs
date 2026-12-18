export default {
  rule: 'income-tax-underlag-waiting',
  says: "Whether an INK2 or INK3 underlag sent to Skatteverket's eget utrymme still waits for a signature is read from Skatteverket's status, the day it names and when the underlag was sent: a return received on a later day than the underlag was sent took its place, one from before does not (the underlag corrects it and waits itself), and on the same day it counts as this one only if this one was saved and no earlier one may have waited that day. Without a day, or once the tax is decided, only a status read on a later day than it was sent makes it unclear. Seen filed, it stays so.",
  home: 'src/extensions/general/skatteverket/lib/income-tax-status.ts: savedUnderlagState',
  why: 'The page said a filed return was not filed and offered to sign it again, while the scheduled check stopped asking about a correction of a filed return: each read the status its own way.',
  match: [
    // The day Skatteverket names, ordered against another day.
    /\bstatusDatum\s*(?:<|>)=?/,
    /(?:<|>)=?\s*(?:\w+\??\.)*statusDatum\b/,
  ],
  sanctioned: ['extensions/general/skatteverket/lib/income-tax-status.ts'],
}
