/**
 * Request bodies shared by the capital operations (lib/operations/
 * bolaget-capital.ts, which add the path ids) and the dashboard routes
 * (/api/bolaget/capital, where the id is in the path), plus the bodies of
 * the app-only steps: the "who received" step for a dividend already in
 * the ledger, and the KU31 answers per year.
 */
import { z } from 'zod'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { DIVIDEND_DECIDED_BY, DIVIDEND_SOURCE_ACCOUNTS } from './types'

const UUID = z.string().uuid()
const NAME = z.string().trim().min(1).max(200)
const PARTY_KIND = z.enum(['person', 'company'])
const ORG = z.string().trim().max(20)
const BANK = z.string().regex(/^19\d\d$/).describe("Bank account (BAS 19xx). Default: the company's primary bank account.")

/** The account a tillskott is booked against: a bank account (19xx), or 1685 while only promised. */
export const ContributionCounterAccount = z.string().regex(/^(19\d\d|1685)$/).describe("Bank account 19xx (default: the company's primary bank account), or 1685 while only promised.")

export const DividendBookBody = z
  .object({
    source_account: z.enum(DIVIDEND_SOURCE_ACCOUNTS).nullish().describe('2098 or 2091; chosen from the balance on the decision day when omitted.'),
    prudence_confirmed: z.boolean().nullish().describe('Confirms the försiktighetsregel assessment (ABL 17:3) now.'),
  })
  .strict()

export const DividendPayBody = z
  .object({
    paid_on: saneIsoDateSchema.nullish().describe('The day the money left; the betalningsdag when omitted.'),
    bank_account: BANK.nullish(),
    journal_entry_id: UUID.nullish().describe('A payout verifikat already posted (D 2898 / K bank) to link instead of booking.'),
    book_new: z
      .boolean()
      .nullish()
      .describe('Book a new payout although posted verifikat no dividend names already pay the amount on 2898, one or several adding up to it give or take less than a krona for each; refused without it (DIVIDEND_PAYOUT_ALREADY_BOOKED).'),
  })
  .strict()

export const CapitalChangeBookBody = z
  .object({
    step: z.enum(['payment', 'registration']),
    date: saneIsoDateSchema.describe('The payment day or the registration day.'),
    bank_account: BANK.nullish(),
  })
  .strict()

export const LedgerDividendBody = z
  .object({
    decided_on: saneIsoDateSchema,
    decided_by: z.enum(DIVIDEND_DECIDED_BY),
    paid_on: saneIsoDateSchema,
    payout_entry_id: UUID,
    decision_entry_id: UUID.nullish(),
    recipients: z
      .array(
        z
          .object({
            party_id: UUID.nullish(),
            name: NAME.nullish(),
            kind: PARTY_KIND.nullish(),
            org_number: ORG.nullish(),
            amount: z.number().positive().max(1e12),
            share_count: z.number().int().min(0).nullish(),
          })
          .strict(),
      )
      .min(1)
      .max(200),
    note: z.string().trim().max(2000).nullish(),
    ku31_already_filed: z.boolean().nullish().describe("Whether the KU31 of the payment day's year is filed with every dividend of that year, this one included: true keeps that year's reminder as done, but leaves an open one open when the register has another dividend of the year; false has it open."),
  })
  .strict()

export const Ku31SettingsBody = z
  .object({
    famansforetag: z.boolean().nullish(),
    contact_name: z.string().trim().max(50).nullish(),
    contact_phone: z.string().trim().max(20).nullish(),
    contact_email: z.string().trim().max(254).nullish(),
  })
  .strict()

/** An owner or administrator says the downloaded file that carried a withdrawn kontrolluppgift was never filed (or takes it back). */
export const KuWithdrawalBody = z.object({ never_filed: z.boolean() }).strict()

/**
 * A kontrolluppgift an earlier downloaded KU31 or KU20 file carried that the
 * next file withdraws (KuWithdrawal), as the v1 API and MCP answer it: without
 * the row id, which only the app acts on (kuWithdrawalsForApi).
 */
export const KuWithdrawalOut = z.object({
  specification_number: z.number().int().describe('Field 570 on the original kontrolluppgift.'),
  identity: z.string().describe('The personnummer on the original, masked.'),
  name: z.string(),
  party_id: z.string().nullable(),
  last_in_file_at: z.string().describe('When the last downloaded file that carried it as a kontrolluppgift was made.'),
  withdrawn_in_file_at: z.string().nullable().describe('When the last downloaded file that carried its borttag was made.'),
  never_filed: z.boolean().describe('An owner or administrator said the file that carried it was never filed: no borttag goes out for it.'),
})
