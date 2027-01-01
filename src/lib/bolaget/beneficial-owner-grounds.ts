/**
 * Why somebody is a verklig huvudman: the nature (control) and extent of
 * each interest, as the LRVH 2:1 record words it. Somebody can have several,
 * such as own shares and a holding company. Pure: the proposal
 * (beneficial-owners.ts) and the board page read the same rules.
 */
export interface BoGround {
  control: string | null
  extent: string | null
}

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

/** Grounds that are a share of the votes: no longer true as recorded once the votes are divided otherwise. */
const RESTS_ON_VOTES: ReadonlyArray<string | null> = ['votes', 'indirect']

/**
 * The grounds the board page shows for a person and saves with the
 * assessment: their own shares as the aktiebok has them today, what the
 * latest assessment says beyond that while it still holds, and what was just
 * added. Somebody added through a company is told anew, so that replaces the
 * recorded grounds through companies.
 */
export function groundsOf(
  view: {
    differs: boolean
    proposal: { owners: ReadonlyArray<{ party_id: string; extent: string }> }
    confirmed: ReadonlyArray<{ party_id: string; grounds: readonly BoGround[] }>
  },
  partyId: string,
  added: readonly BoGround[] = [],
): BoGround[] {
  const own = view.proposal.owners.find((o) => o.party_id === partyId)
  const recorded = view.confirmed.find((c) => c.party_id === partyId)?.grounds ?? []
  return [
    ...(own ? [{ control: 'votes', extent: own.extent }] : []),
    ...recorded.filter((g) => !(own && g.control === 'votes') && !(added.length > 0 && g.control === 'indirect') && !(view.differs && RESTS_ON_VOTES.includes(g.control))),
    ...added,
  ]
}

/**
 * Who a typed name is: the person the registers hold by that same name, or
 * somebody new. Asked again when the assessment is saved, because a role
 * saved meanwhile can have added the person.
 */
export function personNamed(people: ReadonlyArray<{ party_id: string; name: string }>, name: string): { party_id: string } | { name: string; is_new: true } {
  const same = (n: string) => n.trim().toLocaleLowerCase('sv')
  const known = people.find((p) => same(p.name) === same(name))
  return known ? { party_id: known.party_id } : { name: name.trim(), is_new: true }
}
