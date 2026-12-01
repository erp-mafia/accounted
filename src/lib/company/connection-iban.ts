/** Display form: groups of four, "SE12 3456 ...". Storage stays compact. */
export function formatIbanGroups(iban: string): string {
  return iban.replace(/(.{4})/g, '$1 ').trim()
}
