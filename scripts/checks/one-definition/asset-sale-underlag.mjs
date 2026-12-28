export default {
  rule: 'asset-sale-underlag',
  says: 'The sale of an anläggningstillgång with moms is in ruta 05 at its price without moms, in the period of its moms, whatever gain or loss it made: every reader of the posted verifikat behind the rutor takes, verifikat by verifikat, the underlag its own utgående moms answers to less what it puts in ruta 05 through an account.',
  home: 'src/lib/reports/vat-declaration.ts: fetchAssetSales, assetSaleUnderlag, fetchAssetSalesOfPeriod',
  why: 'The avyttring books the moms of the whole price but only the gain or loss on 397x/797x, so ruta 10 was declared with no ruta 05, which Skatteverket refuses.',
  match: [
    // .in('disposed_vat_treatment', ...): a second reader of which assets were sold with moms.
    /\.(?:in|eq|neq|not)\(\s*['"]disposed_vat_treatment['"]/,
  ],
  sanctioned: ['lib/reports/vat-declaration.ts'],
}
