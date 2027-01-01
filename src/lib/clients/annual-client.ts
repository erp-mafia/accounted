/**
 * A byrå's client is either ongoing (the byrå keeps the books through the
 * year, the default) or a year-end client (årskund, companies.
 * byra_annual_client): a label the byrå sets, which decides no access,
 * feature or price.
 *
 * The Nytt klientbolag dialog asks before the creation journey starts, and
 * the answer travels to it in the address.
 */
const NEW_CLIENT_PATH = '/companies/new-client'
export const ANNUAL_CLIENT_PARAM = 'annual'

export function newClientHref(annual: boolean): string {
  return annual ? `${NEW_CLIENT_PATH}?${ANNUAL_CLIENT_PARAM}=1` : NEW_CLIENT_PATH
}

/** The dialog's answer, read back from the address; anything else is an ongoing client. */
export function readAnnualClientParam(value: string | string[] | undefined): boolean {
  return value === '1'
}
