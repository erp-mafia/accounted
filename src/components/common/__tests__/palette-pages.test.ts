import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import { NAV_V3_AREAS, areaItems } from '@/components/dashboard/nav-v3'
import { passesNavGates } from '@/lib/navigation/nav-gates'
import { gateContext } from '@/lib/agent/ask/__tests__/ui-fixture'
import en from '@/messages/en.json'
import { PAGE_ALIASES, actionEntries, localizeEntry, matches } from '../CommandPalette'
import { groupPalettePages, paletteOpensForRole, palettePages, paletteStartPages } from '../palette-pages'

const nav = sv.nav as Record<string, string>
const navLabel = (key: string) => nav[key] ?? key

function pagesFor(overrides: Parameters<typeof gateContext>[0] = {}, opts: { hasCompany?: boolean; isByraMember?: boolean } = {}) {
  const ctx = { ...gateContext(overrides), mcpExtensionEnabled: true }
  return palettePages({
    passes: (item) => passesNavGates(item, ctx),
    hasCompany: opts.hasCompany ?? true,
    isByraMember: opts.isByraMember ?? false,
    navLabel,
    aliases: PAGE_ALIASES,
  })
}

describe('palettePages: the shell tree is the page list', () => {
  it('lists every row of every company area under the area name, in menu order', () => {
    const pages = pagesFor()
    for (const area of NAV_V3_AREAS) {
      if (area.id === 'settings' || area.id === 'byra') continue
      for (const item of areaItems(area)) {
        // One inbox row at a time (the new page only in its rollout).
        if (item.requiresInkorgV2) continue
        // Fakta follows the Arkiv reading rollout; the wiki's Arbetssätt view yields to the Agenter page.
        if (item.requiresArkivBrain || item.hiddenWithAgents) continue
        // One Att göra at a time: Inkorg only where the decision inbox is on, in place of the rows it gathers (next test).
        if (item.requiresDecisionInbox) continue
        // The attest-only role's own list, in no other role's palette.
        if (item.attesterOnly) continue
        const page = pages.find((p) => p.href === item.href && p.id.startsWith('nav:'))
        expect(page, item.href).toBeDefined()
        expect(page!.label).toBe(nav[item.labelKey])
        expect(page!.group).toBe(nav[area.labelKey])
      }
    }
    const groups = groupPalettePages(pages).map((g) => g.group)
    expect(groups.slice(0, 3)).toEqual([nav.v2_todo, nav.v3_money, nav.v3_sales])
  })

  it('lists Inkorg under Att göra where the decision inbox is on, in place of the rows it gathers', () => {
    const todo = (overrides: Parameters<typeof gateContext>[0]) =>
      pagesFor(overrides)
        .filter((p) => p.group === nav.v2_todo)
        .map((p) => [p.label, p.href])
    expect(todo({ decisionInboxEnabled: true })).toEqual([
      [nav.home, '/'],
      [nav.v3_decision_inbox, '/att-gora'],
      [nav.v3_done, '/?vy=gjort'],
    ])
    expect(todo({}).map(([, href]) => href)).toEqual(['/', '/att-bokfora', '/pending', '/questions', '/?vy=gjort'])
  })

  it('finds Inkorg by the names of the rows it gathers where the decision inbox is on', () => {
    const pages = pagesFor({ decisionInboxEnabled: true })
    const first = (query: string) => pages.find((p) => matches(p, query))?.href
    expect(first('granskning')).toBe('/att-gora')
    expect(first('agentförslag')).toBe('/att-gora')
    expect(first(nav.v3_to_book.toLowerCase())).toBe('/att-gora')
  })

  it('finds Inkorg by its name and its former name Inkommande where the decision inbox is on, and lists no inbox page of its own', () => {
    const pages = pagesFor({ decisionInboxEnabled: true, inkorgV2Enabled: true })
    expect(pages.find((p) => matches(p, nav.v3_incoming.toLowerCase()))?.href).toBe('/att-gora')
    expect(pages.find((p) => matches(p, 'inkommande'))?.href).toBe('/att-gora')
    expect(pages.some((p) => p.href === '/inkorg')).toBe(false)
  })

  it('hides a row the sidebar hides for the company, and its alias with it', () => {
    const pages = pagesFor({ surface: { hidden: [], notForLegalForm: ['payroll'] }, agentsEnabled: false })
    expect(pages.some((p) => p.href === '/salary')).toBe(false)
    expect(pages.some((p) => p.href === '/salary/employees')).toBe(false)
    expect(pages.some((p) => p.href === '/skills')).toBe(false)
    expect(pages.some((p) => p.href === '/invoices')).toBe(true)
  })

  it('offers Koppla en agent under Agenter although the page has no row, gated like the button', () => {
    const page = pagesFor().find((p) => p.href === '/settings/api')
    expect(page).toMatchObject({ id: 'nav:agents:/settings/api', label: nav.v3_connect_agent, group: nav.v3_agents })
    expect(pagesFor().filter((p) => p.href === '/settings/api')).toHaveLength(1)
    const ctx = { ...gateContext(), mcpExtensionEnabled: false }
    const without = palettePages({ passes: (item) => passesNavGates(item, ctx), hasCompany: true, isByraMember: false, navLabel, aliases: PAGE_ALIASES })
    expect(without.some((p) => p.href === '/settings/api')).toBe(false)
  })

  it('finds the Agenter pages by their menu names (product decision 2026-11-16)', () => {
    const pages = pagesFor()
    const first = (query: string) => pages.find((p) => matches(p, query))?.href
    expect(first('koppla en agent')).toBe('/settings/api')
    expect(first('bokföringsregler')).toBe('/rules')
    expect(first('arbetssätt')).toBe('/skills')
    // The names the page had before still lead there.
    expect(first('kompetens')).toBe('/skills')
    expect(first('instruktioner')).toBe('/skills')
    expect(first('regler')).toBe('/rules')
    expect(pages.some((p) => p.href === '/settings/assistant')).toBe(false)
  })

  it('lists Byrå only for a byrå team member', () => {
    expect(pagesFor().some((p) => p.group === nav.v3_byra)).toBe(false)
    const byra = pagesFor({}, { isByraMember: true }).filter((p) => p.group === nav.v3_byra)
    expect(byra.map((p) => p.href)).toEqual(['/byra', '/clients', '/byra/activity', '/byra/tasks', '/byra/time', '/byra/kpi'])
  })

  it('lists Åtkomst only to the byrå team’s owners and admins', () => {
    const hrefs = (byraRole: 'owner' | 'admin' | 'member' | null) =>
      pagesFor({ byraRole }, { isByraMember: true }).filter((p) => p.group === nav.v3_byra).map((p) => p.href)
    expect(hrefs('owner')).toContain('/byra/access')
    expect(hrefs('admin')).toContain('/byra/access')
    expect(hrefs('member')).not.toContain('/byra/access')
    expect(hrefs(null)).not.toContain('/byra/access')
  })

  it('without a company offers only what opens without one', () => {
    const pages = pagesFor({}, { hasCompany: false })
    expect(pages.map((p) => p.href).sort()).toEqual(['/help', '/settings'])
  })

  it('puts the inbox where the menu puts it, with the extension its page needs', () => {
    const legacy = pagesFor({ inkorgV2Enabled: false }).filter((p) => p.label === nav.v3_incoming)
    expect(legacy.map((p) => p.href)).toEqual(['/e/general/invoice-inbox'])
    const v2 = pagesFor({ inkorgV2Enabled: true }).filter((p) => p.label === nav.v3_incoming)
    expect(v2.map((p) => p.href)).toEqual(['/inkorg'])
    expect(v2[0].extension).toEqual({ sector: 'general', id: 'invoice-inbox' })
  })

  it('offers a company one inbox, never both: the Dokumentinkorg and Inkorg aliases name the same entry', () => {
    const INBOXES = ['/inkorg', '/e/general/invoice-inbox']
    const inboxes = (entries: { href: string }[]) => entries.map((entry) => entry.href).filter((href) => INBOXES.includes(href.split('?')[0]))
    const onNewPage = pagesFor({ inkorgV2Enabled: true })
    const onWorkspace = pagesFor({ inkorgV2Enabled: false })
    expect(inboxes(onNewPage)).toEqual(['/inkorg'])
    expect(inboxes(onWorkspace)).toEqual(['/e/general/invoice-inbox'])
    // Both aliases stay in the list of words, each for the address its row has.
    expect(PAGE_ALIASES.filter((alias) => INBOXES.includes(alias.href)).map((alias) => [alias.id, alias.href])).toEqual([
      ['dokumentinkorg', '/e/general/invoice-inbox'],
      ['inkorg', '/inkorg'],
    ])
    // Typed by either name, one entry answers, on the page the company has.
    for (const word of ['dokumentinkorg', 'inkorg', 'kvitto']) {
      expect(inboxes(onNewPage.filter((p) => matches(p, word))), word).toEqual(['/inkorg'])
      expect(inboxes(onWorkspace.filter((p) => matches(p, word))), word).toEqual(['/e/general/invoice-inbox'])
    }
    // No action opens an inbox by a fixed address either.
    expect(inboxes(actionEntries(null))).toEqual([])
    expect(inboxes(actionEntries(null, { bookingScreen: true }))).toEqual([])
  })
})

describe('palettePages: nothing the old hand-written list found is lost', () => {
  it('finds every old entry by its old label, at the same destination', () => {
    const pages = pagesFor({ inkorgV2Enabled: false })
    for (const alias of PAGE_ALIASES) {
      if (alias.href === '/inkorg') continue
      const hits = pages.filter((p) => matches(p, alias.label.toLowerCase()))
      expect(hits.some((p) => p.href === alias.href), alias.label).toBe(true)
    }
  })

  it('still answers the words people type', () => {
    const pages = pagesFor()
    const first = (query: string) => pages.find((p) => matches(p, query))?.href
    expect(first('verifikat per konto')).toBe('/reports/huvudbok')
    expect(first('stäm av')).toBe('/accounts')
    expect(first('utlägg kvitto')).toBe('/e/general/invoice-inbox')
    expect(first('saldobalans')).toBe('/reports/trial-balance')
    expect(first('agentförslag')).toBe('/pending')
    expect(first('hjälp')).toBe('/help')
  })

  it('files a destination without a row under the area the shell lights for it', () => {
    const pages = pagesFor()
    expect(pages.find((p) => p.href === '/reports/trial-balance')?.group).toBe(nav.reports)
    expect(pages.find((p) => p.href === '/settings')?.group).toBe(nav.settings)
    expect(pages.find((p) => p.href === '/help')?.group).toBe(nav.settings)
  })
})

/**
 * The V7 shell renamed about twenty rows on 2026-11-16 and the palette lists
 * the rows by their new names, so the old name of a page, and the words
 * people type for the pages that lost their row, found nothing. Read in the
 * palette's own order: the actions, then the pages (flatEntries).
 */
describe('the palette answers to the names the menu had before', () => {
  const firstHit = (query: string, pages = pagesFor()) =>
    [...actionEntries(null), ...pages].find((entry) => matches(entry, query))?.href

  it.each([
    ['transaktioner', '/transactions'],
    ['assistent', '/chat'],
    ['viktiga datum', '/deadlines'],
    ['wiki', '/wiki'],
    ['årsbokslut', '/bookkeeping/year-end'],
    ['årsredovisning', '/bookkeeping/year-end'],
    ['inkomstdeklaration', '/reports'],
    ['importera', '/import'],
    ['exportera', '/export'],
    ['säkerhetskopia', '/export'],
    ['alla dokument', '/arkiv'],
    ['bolaget', '/bolaget'],
    ['api och mcp', '/settings/api'],
    // The English menu was renamed too.
    ['transactions', '/transactions'],
    ['assistant', '/chat'],
    ['important dates', '/deadlines'],
  ])('"%s" opens %s first', (oldName, href) => {
    expect(firstHit(oldName)).toBe(href)
  })

  it.each([
    ['banktransaktioner', '/transactions'],
    ['deadlines', '/deadlines'],
    ['förfallodagar', '/deadlines'],
    ['fråga', '/chat'],
    ['ink2', '/reports'],
    ['ink3', '/reports'],
    ['ne-bilaga', '/reports'],
    ['sie', '/import'],
    ['byta', '/import'],
    ['mcp', '/settings/api'],
    ['api-nyckel', '/settings/api'],
    ['chatgpt', '/settings/api'],
    ['kopplingar', '/settings/connections'],
    ['bankkoppling', '/settings/banking'],
    ['koppla bank', '/settings/banking'],
    ['abonnemang', '/settings/billing'],
    ['pris', '/settings/billing'],
    ['användare', '/settings/members'],
    ['medlemmar', '/settings/members'],
    ['bjud in', '/settings/members'],
  ])('"%s", a word people type, opens %s first', (word, href) => {
    expect(firstHit(word)).toBe(href)
  })

  it('lists the årsredovisning and the income declarations where the reports for the legal form are', () => {
    const hits = pagesFor().filter((p) => matches(p, 'årsredovisning')).map((p) => p.href)
    expect(hits).toEqual(['/bookkeeping/year-end', '/reports'])
  })

  // Enter opens the first hit, so a new word must not move one that already led somewhere.
  it.each([
    ['deklaration', '/reports/vat-declaration'],
    ['kontoutdrag', '/reports/huvudbok'],
    ['bank', '/transactions'],
    ['plan', '/chart-of-accounts'],
    ['betalning', '/payments'],
    ['nyckel', '/kpi'],
    ['koppla', '/settings/api'],
    ['rapporter', '/reports'],
    ['inställningar', '/settings'],
  ])('"%s" still opens %s first', (word, href) => {
    expect(firstHit(word)).toBe(href)
  })

  it('files the settings pages under Inställningar and offers them only with a company open', () => {
    const sections = ['/settings/banking', '/settings/connections', '/settings/billing', '/settings/members']
    const pages = pagesFor()
    const settings = pages.find((p) => p.href === '/settings')!
    for (const href of sections) {
      // Under the area's name, with the area's icon: the alias brings none.
      expect(pages.find((p) => p.href === href), href).toMatchObject({ group: nav.settings, icon: settings.icon })
    }
    const without = pagesFor({}, { hasCompany: false })
    for (const href of sections) expect(without.some((p) => p.href === href), href).toBe(false)
  })

  it('lets an old name go with its page when the company does not have the page', () => {
    // No MCP extension: Koppla en agent is not offered, under either name.
    const ctx = { ...gateContext(), mcpExtensionEnabled: false }
    const noMcp = palettePages({ passes: (item) => passesNavGates(item, ctx), hasCompany: true, isByraMember: false, navLabel, aliases: PAGE_ALIASES })
    expect(firstHit('api och mcp', noMcp)).toBeUndefined()
    expect(firstHit('mcp', noMcp)).toBeUndefined()
    // No Bolaget rollout: the old name of its row finds nothing instead of a page that is not there.
    expect(firstHit('bolaget', pagesFor({ bolagetEnabled: false, commitmentsEnabled: false }))).toBeUndefined()
  })

  it('offers the chat by its row and its old name until the installation switches it off (ASSISTANT_CHAT_ENABLED)', () => {
    const on = pagesFor()
    expect(on.some((p) => p.href === '/chat')).toBe(true)
    expect(on.filter((p) => matches(p, 'assistent')).map((p) => p.href)).toContain('/chat')

    const off = pagesFor({ assistantChatEnabled: false })
    expect(off.some((p) => p.href === '/chat' || p.href.startsWith('/chat/'))).toBe(false)
    // Where the person's own assistant connects stays.
    expect(off.some((p) => p.href === '/settings/api')).toBe(true)
  })

  it('says to try another word when nothing is found: with an empty list Enter opens nothing', () => {
    expect(sv.command_palette.empty).toBe('Inget hittades. Prova ett annat ord.')
    expect(en.command_palette.empty).not.toMatch(/Enter/)
  })
})

/**
 * Two reports on 2026-11-17: the inbox was not found by the name people know
 * it by (its row is Inkommande, under Dokument), and absence, which has no
 * page of its own, was not found at all. "inkorg" opened the bank rows: the
 * Boka transaktion action said "transaktionsinkorgen" and the actions are
 * listed first. Read in the palette's own order, with both inbox pages.
 */
describe('the palette finds the inbox, the review page and absence by the words people use', () => {
  const firstHit = (query: string, pages = pagesFor()) =>
    [...actionEntries(null), ...pages].find((entry) => matches(entry, query))?.href

  it.each(['inkorg', 'inkorgen', 'dokumentinkorg', 'dokumentinkorgen'])('"%s" opens the inbox first, on the page the company has it', (word) => {
    expect(firstHit(word, pagesFor({ inkorgV2Enabled: false }))).toBe('/e/general/invoice-inbox')
    expect(firstHit(word, pagesFor({ inkorgV2Enabled: true }))).toBe('/inkorg')
  })

  it('"inbox" opens the inbox first in English too, where the action said "transaction inbox"', () => {
    const english = (key: string) => (en.command_palette as Record<string, string>)[key] ?? key
    const entries = [...actionEntries(null).map((entry) => localizeEntry(entry, english)), ...pagesFor({ inkorgV2Enabled: true })]
    expect(entries.find((entry) => matches(entry, 'inbox'))?.href).toBe('/inkorg')
  })

  it.each(['pending', 'granskning', 'agentförslag'])('"%s" opens Rutin first', (word) => {
    expect(firstHit(word)).toBe('/pending')
  })

  it.each(['frånvaro', 'vab', 'sjukfrånvaro', 'sjuk', 'föräldraledighet', 'tjänstledig', 'sick leave'])(
    '"%s" opens Lönekörningar first: absence is entered in a salary run',
    (word) => {
      expect(firstHit(word)).toBe('/salary')
    },
  )

  it('lets the words for absence go with payroll when the company does not have it', () => {
    const pages = pagesFor({ surface: { hidden: [], notForLegalForm: ['payroll'] } })
    expect(firstHit('frånvaro', pages)).toBeUndefined()
    expect(firstHit('vab', pages)).toBeUndefined()
  })

  // The action lost the word "inkorg", not the words it is found by.
  it.each(['transaktion', 'boka', 'bokför', 'kategorisera'])('"%s" still opens the bank rows first', (word) => {
    expect(firstHit(word)).toBe('/transactions')
  })
})

describe('paletteStartPages', () => {
  it('shows one row per area, where its rail button lands, with the area as the hint', () => {
    const start = paletteStartPages(pagesFor())
    expect(start.map((p) => p.href).slice(0, 4)).toEqual(['/', '/transactions', '/invoices', '/purchases'])
    expect(start.find((p) => p.href === '/transactions')?.hint).toBe(nav.v3_money)
    expect(new Set(start.map((p) => p.group)).size).toBe(start.length)
  })
})

describe('paletteOpensForRole', () => {
  it('offers the invoicing-only role its own pages and nothing that would bounce to Fakturor', () => {
    for (const href of ['/invoices', '/invoices/new', '/customers', '/quotes', '/articles', '/settings/account']) {
      expect(paletteOpensForRole('invoicer', href), href).toBe(true)
    }
    for (const href of ['/transactions', '/supplier-invoices?new=1', '/reports', '/settings', '/help', '/chat/new', '/pending']) {
      expect(paletteOpensForRole('invoicer', href), href).toBe(false)
    }
  })

  it('hides every destination an old name or a settings alias leads to from the invoicing-only role, except its own pages', () => {
    const offered = pagesFor().filter((page) => paletteOpensForRole('invoicer', page.href)).map((page) => page.href)
    expect(offered).toEqual(['/invoices', '/quotes', '/sales-orders', '/customers', '/articles'])
    for (const href of ['/settings/banking', '/settings/connections', '/settings/billing', '/settings/members', '/settings/api', '/chat', '/import']) {
      expect(paletteOpensForRole('invoicer', href), href).toBe(false)
    }
  })

  it('offers the attest-only role its list and its own account, and nothing else', () => {
    for (const href of ['/att-attestera', '/settings/account']) expect(paletteOpensForRole('attester', href), href).toBe(true)
    const offered = pagesFor({ role: 'attester' }).filter((page) => paletteOpensForRole('attester', page.href)).map((page) => page.href)
    expect(offered).toEqual(['/att-attestera'])
    for (const href of ['/', '/supplier-invoices', '/salary', '/transactions', '/invoices', '/settings', '/help', '/pending']) {
      expect(paletteOpensForRole('attester', href), href).toBe(false)
    }
  })

  it('changes nothing for every other role', () => {
    for (const role of ['owner', 'admin', 'member', 'viewer', null]) {
      for (const page of pagesFor()) expect(paletteOpensForRole(role, page.href)).toBe(true)
    }
  })
})

describe('localizeEntry: the palette in the language of the reader', () => {
  const palette = (messages: typeof sv) => (key: string) => (messages.command_palette as Record<string, string>)[key] ?? key
  const rowless = pagesFor().filter((page) => !page.id.startsWith('nav:'))

  it('shows every action and every destination without a menu row in English, and still finds it by its Swedish words', () => {
    for (const entry of [...actionEntries(null), ...rowless]) {
      const shown = localizeEntry(entry, palette(en))
      // The entry has a message of its own ("Bank" reads the same in both languages).
      expect(shown, entry.id).not.toBe(entry)
      if (entry.id !== 'bank') expect(shown.label, entry.id).not.toBe(entry.label)
      expect(shown.label, entry.id).not.toMatch(/[åäöÅÄÖ]/)
      expect(matches(shown, entry.label.toLowerCase()), entry.id).toBe(true)
    }
  })

  it('keeps the Swedish wording the palette had', () => {
    for (const entry of [...actionEntries(null), ...rowless]) {
      const shown = localizeEntry(entry, palette(sv))
      expect(shown.label).toBe(entry.label)
      expect(shown.hint).toBe(entry.hint)
    }
  })

  it('leaves an entry with no message as it is', () => {
    const entry = { id: 'add-company', label: 'Lägg till företag', icon: actionEntries(null)[0].icon, href: '/companies/new' }
    expect(localizeEntry(entry, palette(en))).toBe(entry)
  })
})


/**
 * Where the agent picture is on (AGENT_PICTURE_COMPANY_IDS) the Agenter area
 * is the picture and the rules, and the addresses the picture took over
 * lead to it: /skills and the wiki's Minne and Arbetssätt views to the
 * picture, the bookkeeping profile to Bokföringsregler. The palette offers
 * where they lead, once, and none of the addresses that only lead on. Chatt
 * is offered as everywhere else: by the chat's own switch.
 */
describe('the palette where the agent picture is on', () => {
  const withPicture = (overrides: Parameters<typeof gateContext>[0] = {}) => pagesFor({ agentPictureEnabled: true, ...overrides })
  /** Addresses that lead elsewhere for such a company. */
  const LEFT = ['/skills', '/wiki?view=map', '/wiki?view=memory', '/wiki?view=skills', '/agent-knowledge', '/settings/assistant']

  it('offers Kontext, Bokföringsregler, Chatt and Koppla en agent under Agenter, and nothing else there', () => {
    const agents = withPicture().filter((p) => p.group === nav.v3_agents)
    expect(agents.map((p) => [p.label, p.href])).toEqual([
      [nav.v3_context, '/wiki'],
      [nav.v2_rules, '/rules'],
      [nav.v3_chat, '/chat'],
      [nav.v3_connect_agent, '/settings/api'],
    ])
  })

  it('offers each place once in the whole list', () => {
    const hrefs = withPicture().map((p) => p.href)
    for (const href of ['/wiki', '/rules', '/chat', '/settings/api']) expect(hrefs.filter((h) => h === href), href).toHaveLength(1)
  })

  it('offers no address that only leads on, under any name', () => {
    const pages = withPicture()
    for (const href of LEFT) expect(pages.some((p) => p.href === href), href).toBe(false)
    expect(pages.filter((p) => /^\/(skills|agent-knowledge)(\/|\?|$)/.test(p.href) || p.href.startsWith('/wiki?'))).toEqual([])
    // The names those rows had find no page, instead of one that would only lead on.
    for (const word of ['arbetssätt', 'kompetens', 'instruktioner', 'minne', 'bokföringsprofil']) {
      expect(pages.filter((p) => matches(p, word)).map((p) => p.href), word).toEqual([])
    }
  })

  it('offers the chat by its row and its old name while the chat is on, and not once it is switched off', () => {
    const on = withPicture()
    expect(on.filter((p) => matches(p, 'chatt')).map((p) => p.href)).toContain('/chat')
    expect(on.find((p) => matches(p, 'assistent'))?.href).toBe('/chat')
    // As for a company without the picture: the same chat pages, by the same switch.
    const chatPages = (pages: ReturnType<typeof pagesFor>) => pages.filter((p) => p.href === '/chat' || p.href.startsWith('/chat/')).map((p) => p.href)
    expect(chatPages(on)).toEqual(chatPages(pagesFor()))

    const off = withPicture({ assistantChatEnabled: false })
    expect(chatPages(off)).toEqual([])
    for (const word of ['chatt', 'assistent']) expect(off.filter((p) => matches(p, word)).map((p) => p.href), word).toEqual([])
    expect(off.filter((p) => p.group === nav.v3_agents).map((p) => p.href)).toEqual(['/wiki', '/rules', '/settings/api'])
  })

  it('finds the picture and the rules by the words people type', () => {
    const pages = withPicture()
    const first = (query: string) => pages.find((p) => matches(p, query))?.href
    expect(first('kontext')).toBe('/wiki')
    expect(first('wiki')).toBe('/wiki')
    expect(first('bokföringsregler')).toBe('/rules')
    expect(first('regler')).toBe('/rules')
    expect(first('koppla en agent')).toBe('/settings/api')
    expect(first('api och mcp')).toBe('/settings/api')
  })

  it('changes nothing outside the Agenter area', () => {
    const outside = (pages: ReturnType<typeof pagesFor>) => pages.filter((p) => p.group !== nav.v3_agents)
    expect(outside(withPicture())).toEqual(outside(pagesFor()))
  })

  it('leaves the palette of a company outside the switch as it was', () => {
    // Absent and off read the same.
    expect(pagesFor({ agentPictureEnabled: false })).toEqual(pagesFor())
    const agents = pagesFor().filter((p) => p.group === nav.v3_agents).map((p) => p.href)
    expect(agents).toEqual(['/rules', '/skills', '/wiki', '/wiki?view=map', '/wiki?view=memory', '/chat', '/settings/api'])
    const first = (query: string) => pagesFor().find((p) => matches(p, query))?.href
    expect(first('arbetssätt')).toBe('/skills')
    expect(first('minne')).toBe('/wiki?view=memory')
    expect(first('bokföringsprofil')).toBe('/wiki?view=map')
    expect(first('assistent')).toBe('/chat')
  })
})
