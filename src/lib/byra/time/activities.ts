/**
 * The kinds of work a firm logs hours on before it has used any of its own:
 * the choices of a new register, so the first hour needs no setup. An
 * activity is text; one a person has used is offered to them again.
 */
export const CLIENT_ACTIVITIES = {
  bookkeeping: { sv: 'Löpande bokföring', en: 'Bookkeeping' },
  payroll: { sv: 'Lön', en: 'Payroll' },
  vat: { sv: 'Moms', en: 'VAT' },
  year_end: { sv: 'Bokslut', en: 'Year-end' },
  tax_return: { sv: 'Deklaration', en: 'Tax return' },
  advice: { sv: 'Rådgivning', en: 'Advice' },
} as const

export const DEFAULT_ACTIVITIES: Readonly<Record<'client' | 'internal', { sv: readonly string[]; en: readonly string[] }>> = {
  client: {
    sv: Object.values(CLIENT_ACTIVITIES).map((activity) => activity.sv),
    en: Object.values(CLIENT_ACTIVITIES).map((activity) => activity.en),
  },
  internal: {
    sv: ['Möten', 'Utbildning', 'Administration', 'Försäljning'],
    en: ['Meetings', 'Training', 'Administration', 'Sales'],
  },
}

/** The activities to offer: the ones used, most recent first, then the defaults not among them. */
export function activityChoices(kind: 'client' | 'internal', used: readonly string[], locale: string): string[] {
  const choices = [...used, ...DEFAULT_ACTIVITIES[kind][locale === 'en' ? 'en' : 'sv']]
  const seen = new Set<string>()
  return choices.filter((name) => {
    const key = name.toLocaleLowerCase('sv')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
