export default {
  rule: 'registry-company-state',
  says: "A company is struck off only when Bolagsverket says so (Lens isCeased). Lens activityStatus is SCB's: no longer active means no F-skatt, moms or employer registration.",
  home: 'src/extensions/general/tic/lib/lens-status.ts: isLensDocumentCeased, isLensDocumentInactive, lacksTaxRegistrations',
  why: 'SCB\'s "Är ej längre verksam" was read as a strike-off, so setup told dormant companies that Bolagsverket had deregistered them.',
  match: [/\b(isNoLongerActive|hasNeverBeenActive)\b/],
  sanctioned: ['extensions/general/tic/lib/lens-status.ts', 'extensions/general/tic/lib/tic-types.ts'],
}
