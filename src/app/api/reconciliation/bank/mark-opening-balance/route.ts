import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { MarkOpeningBalanceSchema } from '@/lib/api/schemas'
import { leftOutAccountsText } from '@/lib/import/opening-balance/existing'

/**
 * Re-tag a posted manual/import voucher on a bank account as an opening balance
 * (source_type='opening_balance') so bank reconciliation stops counting it as a
 * phantom difference. Delegates to the mark_entry_as_opening_balance RPC, which
 * enforces owner/admin role, the manual/import precondition, a bank-line check,
 * no bank link, a date on the fiscal year's first day, the period lock, one IB
 * per year, and that the voucher names every account the year opens on (#5524).
 * We only translate its errors to Swedish here.
 */
export const POST = withRouteContext(
  'reconciliation.bank.mark_opening_balance',
  async (request, { supabase, companyId }) => {
    const validation = await validateBody(request, MarkOpeningBalanceSchema)
    if (!validation.success) return validation.response
    const { journal_entry_id } = validation.data

    const { data, error } = await supabase.rpc('mark_entry_as_opening_balance', {
      p_company_id: companyId,
      p_entry_id: journal_entry_id,
    })

    if (error) {
      const raw = error.message || ''
      let message = 'Kunde inte markera verifikationen som ingående balans.'
      if (/owners and admins/i.test(raw)) {
        message = 'Endast ägare och administratörer kan markera en ingående balans.'
      } else if (/not found/i.test(raw)) {
        message = 'Verifikationen kunde inte hittas.'
      } else if (/manual\/import/i.test(raw)) {
        message = 'Bara manuellt eller importerat bokförda verifikationer kan markeras som ingående balans.'
      } else if (/posted entries/i.test(raw)) {
        message = 'Bara bokförda verifikationer kan markeras som ingående balans.'
      } else if (/bank\/cash account/i.test(raw)) {
        message = 'Verifikationen saknar rad på ett bankkonto (19xx) och kan inte vara en ingående balans.'
      } else if (/first day of its fiscal period/i.test(raw)) {
        // A mid-year verifikat (a rättelse, a payment) is a movement in the
        // year, never an IB (agent feedback seq 878478).
        message =
          'Bara en verifikation daterad på räkenskapsårets första dag kan markeras som ingående balans. En verifikation under året är en händelse i perioden: koppla den mot banken eller rätta den i stället.'
      } else if (/already has an opening balance/i.test(raw)) {
        message = 'Räkenskapsåret har redan en ingående balans, och ett år har bara en.'
      } else if (/leave out accounts/i.test(raw)) {
        const accounts = (raw.split('the year opens on:')[1] ?? '').split(',').map((a) => a.trim()).filter(Boolean)
        message =
          `Verifikationen är inte årets hela ingående balans. Året öppnar också med saldon på ${leftOutAccountsText(accounts)}, som den inte har med. ` +
          'En händelse på årets första dag är en vanlig verifikation: koppla den mot banken eller rätta den i stället. ' +
          'Är den hela den ingående balansen från ett annat system: makulera den och lägg in saldona under Importera, Ingående balanser.'
      } else if (/linked bank transactions/i.test(raw)) {
        message =
          'Verifikationen är kopplad till en banktransaktion och kan därför inte vara en ingående balans. Ta bort kopplingen först om den är fel.'
      } else if (/closed fiscal period/i.test(raw)) {
        message = 'Perioden är stängd. Öppna perioden innan du ändrar verifikationen.'
      } else if (/locked fiscal period/i.test(raw)) {
        message = 'Perioden är låst. Lås upp perioden innan du ändrar verifikationen.'
      }
      return NextResponse.json({ error: message }, { status: 400 })
    }

    return NextResponse.json({ data })
  },
  { requireWrite: true },
)
