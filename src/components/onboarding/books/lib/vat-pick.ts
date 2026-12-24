/** The momskoder the books act offers for a sales account, each named by its momssats. */
export type VatPick = 'standard_25' | 'reduced_12' | 'reduced_6' | 'exempt'

/**
 * Stores the momskod picked for an account, with its own momssats: the null
 * asks for that one. A momskod sent alone keeps the momssats the account has
 * (updateAccount), and here that is the one an earlier pick brought: the act
 * asks only about accounts with neither.
 */
export async function saveVatPick(accountNumber: string, pick: VatPick): Promise<boolean> {
  const res = await fetch(`/api/bookkeeping/accounts/${accountNumber}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ default_vat_treatment: pick, default_vat_rate: null }),
  })
  return res.ok
}
