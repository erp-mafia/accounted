export default {
  rule: 'income-tax-xbrl-taxonomy',
  says: "The taxonomy an inkomstdeklaration in XBRL uses for a räkenskapsår, its entry point and namespaces, and the element each field code is filed under, come from Skatteverket's Användningsperioder table and its INK2-INK4 workbooks through taxonomyFor and the generated element map, never from a version, taxonomy URI or element written by hand.",
  home: 'src/lib/reports/income-tax-xbrl/taxonomy.ts: taxonomyFor (the elements: src/lib/reports/income-tax-xbrl/element-map.ts: incomeTaxXbrlTaxonomy)',
  why: 'The taxonomy no longer names the field codes ("Samtliga fältkoder i taxonomin har tagits bort") and the version is the one Skatteverket\'s table names for the period ("Angivna versioner av taxonomierna MÅSTE användas"), so a version, URI or element written beside the generated map files the wrong taxonomy the day Skatteverket publishes the next one.',
  match: [
    // An INK2-INK4 taxonomy URI written by hand: .../se/fr/tax/ink2/rink2/2026-08-31/...
    /\/se\/fr\/tax\/ink[234]\b/,
    // A namespace prefix or schema of the INK2-INK4 report and form layers.
    /\bse-ink[234]-(?:rink[234]|finko|ext)\b/,
  ],
  sanctioned: ['lib/reports/income-tax-xbrl/taxonomy.ts', 'lib/reports/income-tax-xbrl/element-map.ts'],
}
