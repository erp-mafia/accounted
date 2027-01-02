/** Configuration presence only; never exports the private socket token. */
export function bankBrowserConfigured() {
  return Boolean(process.env.NORTHMILL_BROWSER_SOCKET && process.env.NORTHMILL_BROWSER_TOKEN)
}
