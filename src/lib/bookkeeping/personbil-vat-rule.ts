/**
 * The rule on the moms of leasing or hiring a personbil, as every warning
 * about it states it (ML 2023:200 13 kap. 21-23 §§, personbil as 2 kap. 17 §
 * defines it): PERSONBIL_VAT_ABOVE_HALF (./voucher-plausibility.ts), the MCP
 * supplier invoice and bank row notes, and the reason in Kortköp.
 *
 * A file of its own: the page that shows the reason needs the words, and the
 * pages that read only voucher-plausibility's codes should not load them.
 */
export const PERSONBIL_VAT_RULE = {
  sv:
    'Av momsen på själva hyran är högst hälften avdragsgill (ML 13 kap. 22 §), men momsen på driften, som service och drivmedel, får dras av helt (23 §). ' +
    'Hela momsen på hyran gäller bara när fordonet hyrs ut vidare eller används i taxitrafik, för transport av avlidna eller i skattepliktig körkortsutbildning (21 §), eller när det inte är en personbil eller motorcykel (en skåpbil på högst 3 500 kg utan separat förarhytt räknas som personbil, 2 kap. 17 §).',
  en:
    'Of the VAT on the hire itself at most half is deductible (ML 13 kap. 22 §), but the VAT on running costs such as service and fuel may be deducted in full (23 §). ' +
    'All the VAT on the hire is deductible only when the vehicle is hired out again or used as a taxi, for transporting the dead or in taxable driving instruction (21 §), or when it is not a passenger car or motorcycle (a van of at most 3,500 kg without a separate cab counts as a passenger car, 2 kap. 17 §).',
} as const

/**
 * What a refund of such a hire takes back: of the moms already deducted, the
 * part the refund is about (ML 2023:200 7 kap. 48 §), so the share the hire
 * deducted and no more.
 */
export const PERSONBIL_REFUND_VAT_RULE = {
  sv: 'En återbetalning tar tillbaka samma del av momsen som hyran drog av (ML 7 kap. 48 §): som regel hälften för en personbil (13 kap. 22 §), och resten minskar kostnaden. Drogs hela momsen av tas hela tillbaka.',
  en: 'A refund takes back the same share of the VAT as the hire deducted (ML 7 kap. 48 §): as a rule half for a passenger car (13 kap. 22 §), and the rest reduces the cost. If all the VAT was deducted, all of it is taken back.',
} as const
