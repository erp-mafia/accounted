export default {
  rule: 'vmb-margin-base',
  says: 'Ruta 07 is the vinstmarginal less its moms: a VMB sales account is read less the BAS account its sold goods are costed on (3211 less 4211), and the negative-margin pair 3212/4212 reaches no ruta.',
  home: 'src/lib/vat/moms-box-mapping.ts: vmbSoldGoodsAccount, isVmbNegativeMarginAccount',
  why: 'Ruta 07 read the VMB sales account alone, so the purchase price of the sold goods was filed as underlag and a sale at a loss on 3212 was too.',
  match: [
    // The sales account and its sold-goods account written as a pair.
    /['"]3211['"][^\n]*['"]4211['"]/,
    /['"]4211['"][^\n]*['"]3211['"]/,
    // The negative-margin pair written out.
    /['"]3212['"][^\n]*['"]4212['"]/,
    /['"]4212['"][^\n]*['"]3212['"]/,
  ],
  sanctioned: ['lib/vat/moms-box-mapping.ts'],
}
