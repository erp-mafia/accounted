/**
 * Why somebody is a verklig huvudman: the nature (control) and extent of
 * each interest, as the LRVH 2:1 record words it. Somebody can have several,
 * such as own shares and a holding company, and each is a line of its own on
 * the board page, to confirm or leave out by itself. Pure: the proposal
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

interface Named {
  party_id: string
  name: string
}

function sharesText({ votes_pct, capital_pct }: Holding): string {
  const pct = (n: number) => String(n).replace('.', ',')
  return `${pct(votes_pct)} % av rösterna och ${pct(capital_pct)} % av kapitalet`
}

/** Shares held by the holder itself. */
export function ownExtent(holding: Holding): string {
  return `${sharesText(holding)} genom eget ägande.`
}

/** What ownExtent and a formation (setup.ts) say: a share and nothing more, which the aktiebok has as it is today. */
const SHARE_ALONE = /^[\d.,]+ %( av rösterna och [\d.,]+ % av kapitalet genom eget ägande\.)?$/

/**
 * Control through a company that holds the shares (LRVH 1:4 second
 * paragraph). The aktiebok knows what the company holds; `how` is what the
 * person says about who controls the company.
 */
export function indirectExtent(company: Holding & { name: string }, how: string): string {
  const said = how.trim()
  return `Genom ${company.name}, som har ${sharesText(company)}. ${/[.!?]$/.test(said) ? said : `${said}.`}`
}

/** indirectExtent read back: the company a ground names, of those given, and what was said about who controls it. */
function readIndirect<C extends Named>(g: BoGround, companies: readonly C[]): { company: C | undefined; how: string } {
  const words = (g.control === 'indirect' && g.extent) || ''
  const named = companies.filter((c) => words.includes(c.name)).sort((a, b) => b.name.length - a.name.length)
  return { company: named[0], how: /^Genom .+? av kapitalet\. ([\s\S]+)$/.exec(words)?.[1] ?? '' }
}

/** Whether a ground gives no reason: no words, and nothing but that the person has some interest. */
const saysNothing = (g: BoGround) => !g.extent && (g.control === null || g.control === 'votes' || g.control === 'other')

/** Whether a ground stands however the votes are divided: an agreement, or a right to appoint the board. */
const outlivesVotes = (g: BoGround) => g.control === 'agreement' || g.control === 'board_appointment'

interface ListView {
  differs: boolean
  votes_changed: boolean
  proposal: { owners: ReadonlyArray<Named & { extent: string }>; indirect: ReadonlyArray<Named & Holding> }
  confirmed: ReadonlyArray<Named & { extent: string | null; grounds: readonly BoGround[] }>
  /** Everybody in the registers. */
  people: readonly Named[]
}

/** Somebody added as the person behind a company, until the assessment is saved. */
export interface PersonBehind {
  id: string
  /** Null for somebody the registers do not hold. */
  party_id: string | null
  name: string
  company_id: string
  how: string
}

export interface BoLine extends BoGround {
  /** The same for as long as the line says the same: what somebody ticked stands when the list is read again. */
  key: string
  /**
   * Whose words they are: the aktiebok's about own shares (saved without
   * them, so that the record gets the words of that moment), the latest
   * assessment's, or what was just said. Null for a line without words.
   */
  from: 'aktiebok' | 'record' | 'now' | null
  /** Ticked until somebody says otherwise. */
  holds: boolean
}

export interface BoPerson {
  key: string
  name: string
  who: { party_id: string } | { name: string; is_new: true }
  /** At least one: a confirmed person no recorded ground holds for has one without words. */
  lines: BoLine[]
  /** Recorded words that do not come along. company_id: the company to say it anew for, null when there is none. */
  dropped: Array<{ extent: string; company_id: string | null; how: string }>
}

const nameKey = (name: string) => personNameWords(name).join(' ')

/**
 * The list on the board page: everybody proposed, confirmed or added, with a
 * line for each ground. Own shares stand in the aktiebok's words of today. A
 * recorded ground stays, in its own words, while it holds: one that can rest
 * on the votes does not once they have changed, unless it is about a company
 * with the same share as then. What is said now about a company replaces
 * what was recorded about that company.
 */
export function boPeople(view: ListView, added: readonly PersonBehind[] = []): BoPerson[] {
  const { owners, indirect } = view.proposal
  const behind = added.flatMap((a) => {
    const company = indirect.find((c) => c.party_id === a.company_id)
    const who = a.party_id ? { party_id: a.party_id } : personNamed(view.people, a.name)
    const known = 'party_id' in who ? view.people.find((p) => p.party_id === who.party_id) : undefined
    return company ? [{ id: a.id, key: 'party_id' in who ? who.party_id : `new ${nameKey(a.name)}`, who, name: known?.name ?? a.name, company, how: a.how }] : []
  })
  const people = new Map<string, Pick<BoPerson, 'who' | 'name'>>([...owners, ...view.confirmed].map((p) => [p.party_id, { who: { party_id: p.party_id }, name: p.name }]))
  for (const b of behind) if (!people.has(b.key)) people.set(b.key, b)

  return [...people].map(([person, { who, name }]) => {
    const own = owners.find((o) => o.party_id === person)
    const confirmed = view.confirmed.find((c) => c.party_id === person)
    const said = new Map(behind.filter((b) => b.key === person).map((b) => [b.company.party_id, b]))
    const lines = new Map<string, BoLine>()
    const dropped: BoPerson['dropped'] = []
    const add = (ground: BoGround, from: BoLine['from'], over: Partial<BoLine> = {}) => {
      const line = { ...ground, key: [person, ground.control, ground.extent].join(' '), from, holds: true, ...over }
      lines.set(line.key, line)
    }

    if (own) add({ control: 'votes', extent: own.extent }, 'aktiebok')
    const grounds = (confirmed?.grounds ?? []).filter((g) => !saysNothing(g))
    for (const g of grounds) {
      if (own && g.control === 'votes' && SHARE_ALONE.test(g.extent ?? '')) continue
      const { company, how } = readIndirect(g, indirect)
      if (company && said.has(company.party_id)) continue
      const today = company && how ? indirectExtent(company, how) : null
      if (!view.votes_changed || outlivesVotes(g) || (today && today === g.extent)) add({ control: g.control, extent: today ?? g.extent }, 'record')
      else if (g.extent) dropped.push({ extent: g.extent, company_id: company?.party_id ?? null, how })
    }
    // The latest assessment has no words about why: the ones the role began with are shown, and not saved again.
    if (!own && confirmed?.extent && ![...lines.values(), ...dropped].some((x) => x.extent)) dropped.push({ extent: confirmed.extent, company_id: null, how: '' })
    for (const b of said.values()) add({ control: 'indirect', extent: indirectExtent(b.company, b.how) }, 'now', { key: `added ${b.id}` })
    if (lines.size === 0) add({ control: null, extent: null }, null, { holds: !view.differs })
    return { key: person, name, who, lines: [...lines.values()], dropped }
  })
}

/** The owners an assessment is saved with: each person once per ticked ground. */
export function ownersToSave(people: readonly BoPerson[], ticked: (line: BoLine) => boolean) {
  return people.flatMap(({ who, lines }) =>
    lines.filter(ticked).map(({ control, extent, from }) => ({ ...who, ...(control && { control }), ...(extent && from !== 'aktiebok' && { extent }) })),
  )
}

/** Who an assessment names, each person once: somebody with two grounds stands there twice, and two people can share a name. */
export function ownerNames(owners: ReadonlyArray<{ party_id?: unknown; name?: unknown } | null>): string[] {
  const byPerson = new Map(owners.map((o) => [o?.party_id ?? o?.name, typeof o?.name === 'string' ? o.name.trim() : '']))
  return [...byPerson.values()].filter((name) => name.length > 0)
}

/**
 * Who a typed name is: the one person the registers hold by that same name,
 * in whatever order its words stand ("Ek, Anna Maria" in the company
 * register), or somebody new. Asked again when the list is read again: a role
 * saved meanwhile, or a save that failed halfway, can have added the person.
 */
export function personNamed(people: readonly Named[], name: string): BoPerson['who'] {
  const known = people.filter((p) => nameKey(p.name) === nameKey(name))
  return known.length === 1 ? { party_id: known[0]!.party_id } : { name: name.trim(), is_new: true }
}
