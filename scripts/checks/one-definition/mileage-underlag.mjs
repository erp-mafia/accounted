export default {
  rule: 'mileage-underlag',
  says: 'A milersättning verifikat is backed by the BOOKED körjournal trips of the same company linked to it (BFL 5 kap 7 §); a draft trip backs nothing.',
  home: 'src/lib/core/documents/mileage-underlag.ts: bookedTripCounts (SQL mirror: verifikat_ids_with_underlag)',
  why: 'Every missing-underlag surface read documents, waivers and invoice links but not the körjournal, so a verifikat booked from it always warned Underlag saknas.',
  match: [
    // Reading the körjournal where underlag is decided or shown.
    /from\('mileage_trips'\)/,
  ],
  // Elsewhere (the körjournal itself, payroll) reading trips is another rule.
  scan: [
    'app/api/bookkeeping/',
    'app/api/documents/',
    'lib/bookkeeping/',
    'lib/byra/',
    'lib/core/',
    'lib/documents/',
    'lib/transactions/',
    'lib/worklist/',
  ],
  sanctioned: ['lib/core/documents/mileage-underlag.ts'],
}
