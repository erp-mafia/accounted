/**
 * What a signatory link's URL (/koppla/<token>) may carry besides its token.
 * Isomorphic on purpose: the service builds the URL, the page reads it.
 * Nothing here may import a server-only module.
 */

/**
 * The flag on a signatory link whose bank the person opening it chose
 * themselves a moment before (the client connect link's bank tiles): the
 * flow opens at its BankID instead of asking for the bank again. A bank the
 * sender named does not carry it, so its signatory can still pick another.
 */
export const SIGNATORY_LINK_BANK_CHOSEN_PARAM = 'chosen'

/** The URL with the chosen-bank flag. */
export function withBankChosen(url: string): string {
  const parsed = new URL(url)
  parsed.searchParams.set(SIGNATORY_LINK_BANK_CHOSEN_PARAM, '1')
  return parsed.toString()
}

/** Whether the page was opened with the chosen-bank flag. */
export function bankChosenOnLink(params: Pick<URLSearchParams, 'get'> | null): boolean {
  return params?.get(SIGNATORY_LINK_BANK_CHOSEN_PARAM) === '1'
}
