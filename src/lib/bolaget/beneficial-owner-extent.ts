/**
 * The nature and extent of a verklig huvudman's interest, as the LRVH 2:1
 * record words it. Pure: the proposal (beneficial-owners.ts) and the board
 * page write the same sentence.
 */
interface Holding {
  votes_pct: number
  capital_pct: number
}

function sharesText({ votes_pct, capital_pct }: Holding): string {
  const pct = (n: number) => String(n).replace('.', ',')
  return `${pct(votes_pct)} % av rösterna och ${pct(capital_pct)} % av kapitalet`
}

/** Shares held by the holder itself. */
export function ownExtent(holding: Holding): string {
  return `${sharesText(holding)} genom eget ägande.`
}

/**
 * Control through a company that holds the shares (LRVH 1:4 second
 * paragraph). The aktiebok knows what the company holds; `how` is what the
 * person says about who controls the company.
 */
export function indirectExtent(company: Holding & { name: string }, how: string): string {
  const said = how.trim()
  return `Genom ${company.name}, som har ${sharesText(company)}. ${/[.!?]$/.test(said) ? said : `${said}.`}`
}
