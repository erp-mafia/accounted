import { z } from 'zod'

/** Why source_voucher_number can be null, for the field and the endpoint docs. */
export const NO_SOURCE_VOUCHER =
  'is null when the verifikat has none: it was booked in Accounted (also a storno or rättelse of an imported one), the import added it itself (the opening balance or an adjustment), its file gave it no number, one its series had already used that year or one that is no whole number up to 2147483647 (31A), it is a later part of a voucher its import split by month, or it was imported before 2026-04-21, when the number was not kept yet.'

/**
 * The series and number a verifikat had in the system it was imported from
 * (#VER in the SIE file), on the v1 answers that carry a verifikat's header.
 */
export const SourceVoucherShape = {
  source_voucher_series: z
    .string()
    .nullable()
    .describe('The series the verifikat had in the system it was imported from, as the SIE file writes it. Null when it had none.'),
  source_voucher_number: z
    .number()
    .int()
    .nullable()
    .describe(`The number the verifikat had in the system it was imported from. It ${NO_SOURCE_VOUCHER}`),
}
