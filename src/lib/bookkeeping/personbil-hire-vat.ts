/**
 * The share of the moms on hiring a personbil or motorcykel, leasing
 * included, that is ingående moms: half, when the vehicle is used more than
 * marginally in the business whose transactions give a right to deduction
 * (ML 2023:200 13 kap. 22 §). All of it only when the vehicle is hired out
 * again, used as a taxi, for transporting the dead or in taxable driving
 * instruction (21 §), or is no personbil (2 kap. 17 §). The rest of the moms
 * is a cost of the hire.
 *
 * Read by the booking templates that book such a hire (Billeasing, Hyrbil:
 * BookingTemplate.input_vat_share), by the warning on a verifikat that
 * deducts more (voucher-plausibility.ts personbilVatAboveHalf), and by a
 * supplier invoice row's limited deduction, which opens at this share.
 */
export const PERSONBIL_HIRE_VAT_SHARE = 0.5
