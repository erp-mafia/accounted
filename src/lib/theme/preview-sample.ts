/**
 * The invoices the palette preview draws (Settings and the onboarding's
 * Ditt utseende): invented Swedish companies, the same in every language,
 * since a company's name does not translate. Amounts are whole kronor.
 */
export const PREVIEW_INVOICES = [
  { no: 1042, name: 'Studio Malm', status: 'paid', amount: 12500 },
  { no: 1041, name: 'Byrå Norr', status: 'sent', amount: 8750 },
  { no: 1040, name: 'Lindqvist AB', status: 'over', amount: 15250 },
  { no: 1039, name: 'Kafé Sjöstjärnan', status: 'paid', amount: 4300 },
  { no: 1038, name: 'Nordvik Fastigheter', status: 'paid', amount: 22000 },
  { no: 1037, name: 'Hälsa och Rörelse', status: 'sent', amount: 6480 },
  { no: 1036, name: 'Bergs Snickeri', status: 'paid', amount: 9900 },
  { no: 1035, name: 'Ljusgården', status: 'paid', amount: 3150 },
  { no: 1034, name: 'Nyström & Dotter', status: 'sent', amount: 18400 },
  { no: 1033, name: 'Tre Bönor Kafé', status: 'paid', amount: 2750 },
] as const
