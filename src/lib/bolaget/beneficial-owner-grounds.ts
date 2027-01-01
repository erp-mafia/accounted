/**
 * Why somebody is a verklig huvudman: the nature (control) and extent of
 * each interest, as the LRVH 2:1 record words it. Somebody can have several,
 * such as own shares and a holding company. Pure: the proposal
 * (beneficial-owners.ts) and the board page read the same rules.
 */
import { personNameWords } from './person-name'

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

const throughCompany = (g: BoGround) => g.control === 'indirect'
/** That there is some ground, and not one word about which: kept beside a real one it would only blur the record. */
const saysNothing = (g: BoGround) => !g.extent && (g.control === null || g.control === 'other')

interface GroundsView {
  votes_changed: boolean
  proposal: { owners: ReadonlyArray<{ party_id: string; extent: string }>; indirect: readonly unknown[] }
  confirmed: ReadonlyArray<{ party_id: string; grounds: readonly BoGround[] }>
}

const recordedGrounds = (view: GroundsView, partyId: string) => view.confirmed.find((c) => c.party_id === partyId)?.grounds ?? []

/**
 * The grounds the board page shows for a person and saves with the
 * assessment: what the latest assessment says, in its own words, while it
 * still holds (own shares can say more than the aktiebok knows, such as what
 * a spouse has), their own shares from the aktiebok when it does not, and
 * what was just added. Somebody added through a company is told anew, so
 * that replaces the recorded grounds through companies.
 */
export function groundsOf(view: GroundsView, partyId: string, added: readonly BoGround[] = []): BoGround[] {
  const holds = recordedGrounds(view, partyId).filter(
    (g) => !saysNothing(g) && !(added.length > 0 && throughCompany(g)) && !(view.votes_changed && RESTS_ON_VOTES.includes(g.control)),
  )
  const own = holds.some((g) => g.control === 'votes' && g.extent) ? undefined : view.proposal.owners.find((o) => o.party_id === partyId)
  return [...(own ? [{ control: 'votes', extent: own.extent }] : []), ...holds.filter((g) => !(own && g.control === 'votes')), ...added]
}

/**
 * Whether the latest assessment rests on a company for this person and that
 * no longer comes along because the votes have changed, while a company still
 * has more than a quarter of them: who controls it has to be told anew.
 */
export function companyGroundDropped(view: GroundsView, partyId: string, added: readonly BoGround[] = []): boolean {
  return view.proposal.indirect.length > 0 && recordedGrounds(view, partyId).some(throughCompany) && !groundsOf(view, partyId, added).some(throughCompany)
}

/** Who an assessment names, each person once: somebody with two grounds stands there twice, and two people can share a name. */
export function ownerNames(owners: ReadonlyArray<{ party_id?: unknown; name?: unknown } | null>): string[] {
  const byPerson = new Map(owners.map((o) => [o?.party_id ?? o?.name, typeof o?.name === 'string' ? o.name.trim() : '']))
  return [...byPerson.values()].filter((name) => name.length > 0)
}

/**
 * Who a typed name is: the one person the registers hold by that same name,
 * in whatever order its words stand ("Ek, Anna Maria" in the company
 * register), or somebody new. Asked again when the assessment is saved,
 * because a role saved meanwhile can have added the person.
 */
export function personNamed(people: ReadonlyArray<{ party_id: string; name: string }>, name: string): { party_id: string } | { name: string; is_new: true } {
  const words = personNameWords(name).join(' ')
  const known = people.filter((p) => personNameWords(p.name).join(' ') === words)
  return known.length === 1 ? { party_id: known[0]!.party_id } : { name: name.trim(), is_new: true }
}
