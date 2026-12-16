export default {
  rule: 'personbil-hire-vat-share',
  says: 'Of the moms on hiring or leasing a personbil, half is ingående moms and the rest a cost of the hire (ML 2023:200 13 kap. 22 §).',
  home: 'src/lib/bookkeeping/personbil-hire-vat.ts: PERSONBIL_HIRE_VAT_SHARE',
  why: 'The Billeasing and Hyrbil bank templates booked all the moms as ingående moms while the voucher warning halved it by hand, so a template booked what the warning warns about.',
  match: [
    // A personbil figure halved by hand: personbilBase / 2, personbilVat * 0.5.
    /personbil\w*[^;\n]*(?:\/\s*2\b|\*\s*0?\.50*\b)/i,
    // A template's share written as a number instead of the constant.
    /input_vat_share:\s*0?\.\d/,
    // A supplier invoice row's deduction opened at a written half.
    /vat_deduction_share[^;\n]*[:?=]\s*0?\.50*\b/,
  ],
  sanctioned: ['lib/bookkeeping/personbil-hire-vat.ts'],
}
