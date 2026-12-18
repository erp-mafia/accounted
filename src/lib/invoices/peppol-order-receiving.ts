/**
 * What the Peppol order's connect dialog says about receiving
 * (components/connect/connect-services.tsx, PeppolReceiveSettings):
 *
 * - 'never': the company cannot receive through Peppol, so neither the
 *   receiving line nor the switch is promised. Its own receiving
 *   participant is refused (a sole trader, whose org number is the owner's
 *   personnummer: preparePeppolParticipant in peppol-registration.ts), or
 *   this installation does not receive.
 * - 'on': the order includes receiving (the box is ticked).
 * - 'later': it does not, and the receiving switch comes with access.
 */
export function peppolOrderReceiving({
  receivingBlocked,
  receivingSupported,
  wantsReceiving,
}: {
  /** The settings' receiving_participant is not ok. */
  receivingBlocked: boolean
  /** The settings' receiving_supported. */
  receivingSupported: boolean
  /** "Vi vill också ta emot e-fakturor via Peppol" is ticked. */
  wantsReceiving: boolean
}): 'on' | 'later' | 'never' {
  if (receivingBlocked || !receivingSupported) return 'never'
  return wantsReceiving ? 'on' : 'later'
}
