'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyByraClients, EmptyState } from '@/components/ui/empty-state'
import { ContextPicker } from '@/components/common/ContextPicker'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { TestClientAction } from './TestClientDrawer'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { ChevronRightIcon, CpuChipIcon, KeyIcon, ShieldCheckIcon } from '@/components/icons'
import { useListViewAddress } from '@/lib/hooks/use-list-view-address'
import { readListSearch } from '@/lib/navigation/list-view-query'
import { CONNECTION_PERMISSIONS, connectionReach, groupAlikeConnections, limitedStates, type PermissionState } from '@/lib/byra/access-model'
import { permissionMessageKey } from '@/lib/permissions/catalog'
import { cn } from '@/lib/utils'
import { useFormat } from '@/lib/hooks/use-format'
import type { AccessConnection, AccessPerson, AccessSide, ByraAccess } from '@/lib/byra/access'
import type { ConnectionCalls } from '@/lib/byra/access-calls'
import { ConnectionLimitsEditor, useSaveLimits } from './ConnectionLimitsEditor'
import { FullWidthCell, GroupBand, type ColumnSpan } from './GroupBand'
import { useActorWords } from './activity-words'

export const ACCESS_PATH = '/byra/access'

type Allowed = Extract<ByraAccess, { allowed: true }>

/** Namn, Får göra and Klienter on a phone; Roll joins them from md up. */
const COLUMNS: ColumnSpan = { phone: 3, more: 1 }

/** What the drawer shows: a person or a connection, by its id. */
type Opened = { kind: 'person' | 'connection'; id: string }

const SECTION_LABEL_CLASS = 'mb-2 text-xs font-medium text-muted-foreground'

/**
 * The byrå's Åtkomst: everyone and everything that reaches the clients, the
 * byrå's side first and the clients' own below, each one line with what it
 * may do and how many clients it reaches. Choosing a client answers the other
 * question, who reaches it. A line opens its drawer: a person with their
 * clients and the connections that act for them, a connection permission by
 * permission with its calls over the last day. The byrå's own connections are
 * paused and limited from their drawer; nothing else is changed here.
 */
export default function ByraAccessView({ data }: { data: ByraAccess }) {
  const t = useTranslations('byra_access')
  const header = (
    <PageHeader
      title={t('title')}
      help={<HelpPopover>{t('help')}</HelpPopover>}
      action={data.allowed ? <TestClientAction testClient={data.testClient} /> : undefined}
    />
  )
  if (!data.allowed) {
    return (
      <div className="space-y-8">
        {header}
        <EmptyState icon={ShieldCheckIcon} title={t('not_allowed')} />
      </div>
    )
  }
  if (data.clients.length === 0) {
    return (
      <div className="space-y-8">
        {header}
        <EmptyByraClients canCreate />
      </div>
    )
  }
  return <AccessList data={data} header={header} />
}

/** A connection's name on its line: a key a person made goes by its own name, an AI connection by whom it acts for. */
function useConnectionName(): (connection: AccessConnection) => string {
  const actorWords = useActorWords()
  return (connection) => (connection.actorType === 'api_key' ? connection.actorLabel : actorWords(connection))
}

/** A person's role, and what it lets them do. */
function usePersonWords(): (person: AccessPerson) => { role: string; may: string } {
  const t = useTranslations('byra_access')
  const tTeam = useTranslations('settings_team_panel')
  const tCompany = useTranslations('settings_company')
  return (person) => {
    const { role, side } = person
    const manages = role === 'owner' || role === 'admin'
    return {
      role:
        side === 'byra'
          ? tTeam(`role_${manages ? role : 'member'}` as never)
          : tCompany(`members_role_${['owner', 'admin', 'member', 'viewer', 'invoicer', 'attester'].includes(role) ? role : 'member'}` as never),
      may: t(`may_person_${manages ? 'all' : role === 'viewer' || role === 'invoicer' || role === 'attester' ? role : 'member'}`),
    }
  }
}

function AccessList({ data, header }: { data: Allowed; header: ReactNode }) {
  const t = useTranslations('byra_access')
  const connectionName = useConnectionName()
  const address = useSearchParams()
  const [client, setClient] = useState(() => data.clients.find((c) => c.id === address.get('client'))?.id ?? 'all')
  const [query, setQuery] = useState(() => readListSearch(address))
  const [opened, setOpened] = useState<Opened | null>(null)
  // The folded lines opened to their connections, by the first one's id.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set())
  const toggleFold = (id: string) =>
    setUnfolded((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  useListViewAddress(ACCESS_PATH, { q: query, client: client === 'all' ? null : client })

  const total = data.clients.length
  const clientName = new Map(data.clients.map((c) => [c.id, c.name]))
  const reachText = (ids: string[]) =>
    ids.length === total && total > 1 ? t('clients_all', { count: total }) : ids.length === 1 ? (clientName.get(ids[0]) ?? '') : t('clients_some', { count: ids.length, total })

  const needle = query.trim().toLowerCase()
  const matches = (companyIds: string[], ...texts: string[]) =>
    (client === 'all' || companyIds.includes(client)) && (!needle || texts.some((text) => text.toLowerCase().includes(needle)))
  const sides: AccessSide[] = ['byra', 'client']
  const groups = sides
    .map((side) => ({
      side,
      people: data.people.filter((p) => p.side === side && matches(p.companyIds, p.name)),
      connections: data.connections.filter((c) => c.side === side && matches(c.companyIds, connectionName(c), c.personName ?? '')),
    }))
    .filter((group) => group.people.length + group.connections.length > 0)

  const clientItems = [{ id: 'all', label: t('client_all') }, ...data.clients.map((c) => ({ id: c.id, label: c.name }))]

  return (
    <div className="space-y-8">
      {header}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <ContextPicker
            items={clientItems}
            value={client}
            onChange={setClient}
            triggerLabel={client === 'all' ? t('client_all') : t('client_reached', { client: clientName.get(client) ?? '' })}
            ariaLabel={t('client_picker')}
          />
          <ToolbarSearch
            containerClassName={TOOLBAR_SEARCH_END_CLASS}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('search')}
            aria-label={t('search')}
          />
        </div>
        <div className={LIST_BLEED_CLASS}>
          <table className="w-full table-fixed border-collapse text-sm">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, 'md:w-[36%]')}>{t('col_name')}</th>
                <th className={cn(TH_CLASS, 'hidden w-32 md:table-cell')}>{t('col_role')}</th>
                <th className={cn(TH_CLASS, 'w-24 md:w-auto')}>{t('col_may')}</th>
                <th className={cn(TH_CLASS, 'w-24 md:w-40')}>{t('col_clients')}</th>
              </tr>
            </thead>
            {groups.length === 0 && (
              <tbody>
                <tr>
                  <FullWidthCell span={COLUMNS} className={cn(TD_CLASS, 'text-muted-foreground')}>
                    {t('no_hits')}{' '}
                    <Button
                      variant="link"
                      onClick={() => {
                        setClient('all')
                        setQuery('')
                      }}
                    >
                      {t('clear_filters')}
                    </Button>
                  </FullWidthCell>
                </tr>
              </tbody>
            )}
            {groups.map((group) => (
              <tbody key={group.side} className="stagger-enter">
                <GroupBand label={t(`group_${group.side}`)} count={group.people.length + group.connections.length} span={COLUMNS} />
                {group.people.map((person) => (
                  <PersonLine key={person.userId} person={person} reach={reachText(person.companyIds)} onOpen={() => setOpened({ kind: 'person', id: person.userId })} />
                ))}
                {groupAlikeConnections(group.connections, connectionName).map((alike) =>
                  alike.length === 1 ? (
                    <ConnectionLine
                      key={alike[0]!.id}
                      connection={alike[0]!}
                      name={connectionName(alike[0]!)}
                      reach={reachText(alike[0]!.companyIds)}
                      onOpen={() => setOpened({ kind: 'connection', id: alike[0]!.id })}
                    />
                  ) : (
                    <AlikeConnectionLines
                      key={alike[0]!.id}
                      connections={alike}
                      name={connectionName(alike[0]!)}
                      reach={reachText(alike[0]!.companyIds)}
                      unfolded={unfolded.has(alike[0]!.id)}
                      onToggle={() => toggleFold(alike[0]!.id)}
                      onOpen={(id) => setOpened({ kind: 'connection', id })}
                    />
                  ),
                )}
              </tbody>
            ))}
          </table>
        </div>
      </div>
      <AccessDrawer data={data} opened={opened} clientName={clientName} onOpen={setOpened} onClose={() => setOpened(null)} />
    </div>
  )
}

/** One line of the list: the name is the button, the whole row opens it. */
function AccessLine({ name, role, may, mayMuted, reach, onOpen }: { name: ReactNode; role: string; may: string; mayMuted: boolean; reach: string; onOpen: () => void }) {
  return (
    <tr className="group cursor-pointer hover:bg-secondary/35" onClick={onOpen}>
      <td className={TD_CLASS}>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            onOpen()
          }}
          className="flex w-full min-w-0 items-center gap-1.5 rounded-md text-left text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        >
          {name}
        </button>
      </td>
      <td className={cn(TD_CLASS, 'hidden truncate text-muted-foreground md:table-cell')}>{role}</td>
      <td className={cn(TD_CLASS, 'truncate', mayMuted ? 'text-muted-foreground' : 'text-foreground')}>{may}</td>
      <td className={cn(TD_CLASS, 'truncate tabular-nums text-foreground')}>{reach}</td>
    </tr>
  )
}

function PersonLine({ person, reach, onOpen }: { person: AccessPerson; reach: string; onOpen: () => void }) {
  const t = useTranslations('byra_access')
  const { role, may } = usePersonWords()(person)
  return <AccessLine name={<span className="truncate">{person.name || t('unnamed')}</span>} role={role} may={may} mayMuted reach={reach} onOpen={onOpen} />
}

function ConnectionLine({ connection, name, reach, onOpen }: { connection: AccessConnection; name: string; reach: string; onOpen: () => void }) {
  const t = useTranslations('byra_access')
  return (
    <AccessLine
      name={
        <>
          <ConnectionIcon connection={connection} />
          <span className="truncate">{name}</span>
          <ConnectionChip connection={connection} />
        </>
      }
      role={t(`kind_${connection.actorType}`)}
      may={t(`may_${connection.reach}`)}
      mayMuted={false}
      reach={reach}
      onOpen={onOpen}
    />
  )
}

/**
 * Connections that read alike (groupAlikeConnections) as one line with how
 * many they are; the line unfolds to one line each, told apart by when it was
 * last used, and each of those opens its drawer.
 */
function AlikeConnectionLines({
  connections,
  name,
  reach,
  unfolded,
  onToggle,
  onOpen,
}: {
  connections: AccessConnection[]
  name: string
  reach: string
  unfolded: boolean
  onToggle: () => void
  onOpen: (id: string) => void
}) {
  const t = useTranslations('byra_access')
  const { formatDateLong } = useFormat()
  const first = connections[0]!
  return (
    <>
      <tr className="group cursor-pointer hover:bg-secondary/35" onClick={onToggle}>
        <td className={TD_CLASS}>
          <button
            type="button"
            aria-expanded={unfolded}
            onClick={(event) => {
              event.stopPropagation()
              onToggle()
            }}
            className="flex w-full min-w-0 items-center gap-1.5 rounded-md text-left text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            <ConnectionIcon connection={first} />
            <span className="truncate">{name}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{t('alike_count', { count: connections.length })}</span>
            <ChevronRightIcon
              className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150', unfolded && 'rotate-90')}
              aria-hidden="true"
            />
            <ConnectionChip connection={first} />
          </button>
        </td>
        <td className={cn(TD_CLASS, 'hidden truncate text-muted-foreground md:table-cell')}>{t(`kind_${first.actorType}`)}</td>
        <td className={cn(TD_CLASS, 'truncate text-foreground')}>{t(`may_${first.reach}`)}</td>
        <td className={cn(TD_CLASS, 'truncate tabular-nums text-foreground')}>{reach}</td>
      </tr>
      {unfolded &&
        connections.map((connection) => (
          <tr key={connection.id} className="group cursor-pointer hover:bg-secondary/35" onClick={() => onOpen(connection.id)}>
            <FullWidthCell span={COLUMNS} className={TD_CLASS}>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation()
                  onOpen(connection.id)
                }}
                className="flex w-full min-w-0 items-center gap-1.5 rounded-md pl-6 text-left text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
              >
                <span className="truncate">
                  {connection.lastUsedAt ? t('alike_last_used', { date: formatDateLong(connection.lastUsedAt) }) : t('alike_never_used')}
                </span>
              </button>
            </FullWidthCell>
          </tr>
        ))}
    </>
  )
}

function ConnectionIcon({ connection }: { connection: AccessConnection }) {
  const Icon = connection.actorType === 'api_key' ? KeyIcon : CpuChipIcon
  return <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
}

/** One chip at most, for the exception that matters most. The drawer says what it means. */
function ConnectionChip({ connection }: { connection: AccessConnection }) {
  const t = useTranslations('byra_access')
  if (connection.paused) return <Badge variant="secondary">{t('chip_paused')}</Badge>
  if (connection.test) return <Badge variant="outline">{t('chip_test')}</Badge>
  if (connection.actorType === 'api_key' && connection.personName) {
    return (
      <Badge variant="warning" className="hidden md:inline-flex">
        {t('chip_personal', { person: connection.personName })}
      </Badge>
    )
  }
  return null
}

function AccessDrawer({
  data,
  opened,
  clientName,
  onOpen,
  onClose,
}: {
  data: Allowed
  opened: Opened | null
  clientName: ReadonlyMap<string, string>
  onOpen: (opened: Opened) => void
  onClose: () => void
}) {
  const person = opened?.kind === 'person' ? data.people.find((p) => p.userId === opened.id) : undefined
  const connection = opened?.kind === 'connection' ? data.connections.find((c) => c.id === opened.id) : undefined
  return (
    <SlideOver open={Boolean(person ?? connection)} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <SlideOverContent aria-describedby={undefined}>
        {person && (
          <PersonBody
            person={person}
            connections={data.connections.filter((c) => c.personId === person.userId)}
            clientName={clientName}
            onOpenConnection={(id) => onOpen({ kind: 'connection', id })}
          />
        )}
        {connection && <ConnectionBody key={connection.id} connection={connection} clientName={clientName} />}
      </SlideOverContent>
    </SlideOver>
  )
}

function PersonBody({
  person,
  connections,
  clientName,
  onOpenConnection,
}: {
  person: AccessPerson
  connections: AccessConnection[]
  clientName: ReadonlyMap<string, string>
  onOpenConnection: (id: string) => void
}) {
  const t = useTranslations('byra_access')
  const connectionName = useConnectionName()
  const { role, may } = usePersonWords()(person)
  return (
    <>
      <SlideOverHeader kicker={t(`person_kicker_${person.side}`, { role })} title={person.name || t('unnamed')} />
      <SlideOverBody className="space-y-6">
        <section>
          <h3 className={SECTION_LABEL_CLASS}>{t('section_may')}</h3>
          <p className="text-sm text-foreground">{may}</p>
        </section>
        {connections.length > 0 && (
          <section>
            <h3 className={SECTION_LABEL_CLASS}>{t('section_acts_for', { person: person.name || t('unnamed') })}</h3>
            <ul>
              {connections.map((connection) => (
                <li key={connection.id} className="border-b-hairline">
                  <button
                    type="button"
                    onClick={() => onOpenConnection(connection.id)}
                    className="flex h-9 w-full min-w-0 items-center gap-1.5 rounded-md text-left text-sm text-foreground hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                  >
                    <ConnectionIcon connection={connection} />
                    <span className="min-w-0 flex-1 truncate">{connectionName(connection)}</span>
                    <span className="shrink-0 text-muted-foreground">{t(`may_${connection.reach}`)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <ClientsSection companyIds={person.companyIds} clientName={clientName} />
      </SlideOverBody>
    </>
  )
}

function ConnectionBody({ connection, clientName }: { connection: AccessConnection; clientName: ReadonlyMap<string, string> }) {
  const t = useTranslations('byra_access')
  const tPermissions = useTranslations('permissions')
  const actorWords = useActorWords()
  const { formatDateLong } = useFormat()
  const [editing, setEditing] = useState(false)
  const { save, saving, error } = useSaveLimits(connection.id)
  const { limits, mayLimit } = connection
  const state = connection.paused
    ? t(connection.pausedByPerson ? 'about_paused_by_person' : 'about_paused')
    : connection.test
      ? t('about_test')
      : connection.actorType === 'api_key' && connection.personName
        ? t('about_personal', { person: connection.personName })
        : null
  return (
    <>
      <SlideOverHeader kicker={t(editing ? 'edit_kicker' : `kind_${connection.actorType}`)} title={actorWords(connection)} />
      {editing ? (
        <ConnectionLimitsEditor connection={connection} clientName={clientName} onDone={() => setEditing(false)} />
      ) : (
      <>
      <SlideOverBody className="space-y-6">
        <div className="space-y-1 text-sm">
          {state && <p className="text-foreground">{state}</p>}
          <p className="text-muted-foreground">
            {t('about_created', { date: formatDateLong(connection.createdAt) })}{' '}
            {connection.lastUsedAt ? t('about_last_used', { date: formatDateLong(connection.lastUsedAt) }) : t('about_never_used')}
          </p>
        </div>

        <section>
          <h3 className={SECTION_LABEL_CLASS}>{t('section_may')}</h3>
          <ul>
            {CONNECTION_PERMISSIONS.map((permission) => (
              <li key={permission} className="flex h-9 items-center justify-between gap-3 border-b-hairline text-sm">
                <span className="text-foreground">{tPermissions(`${permissionMessageKey(permission)}.label` as never)}</span>
                <span className="flex shrink-0 items-center gap-2">
                  {connection.permissions[permission] !== connection.granted[permission] && <span className="text-xs text-muted-foreground">{t('limited_by_firm')}</span>}
                  <StateText state={connection.permissions[permission]} />
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">{connection.readOnly ? t('read_only_note') : t('never_note')}</p>
        </section>

        {limits.exceptions.length > 0 && (
          <section>
            <h3 className={SECTION_LABEL_CLASS}>{t('section_exceptions')}</h3>
            <ul className="text-sm">
              {limits.exceptions.map((exception) => (
                <li key={exception.companyId} className="flex min-h-9 items-center justify-between gap-3 border-b-hairline">
                  <span className="min-w-0 truncate text-foreground">{clientName.get(exception.companyId) ?? t('exception_elsewhere')}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {exception.paused ? t('chip_paused') : t(`may_${connectionReach(limitedStates(connection.granted, exception))}`)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <CallsSection connection={connection} />
        <ClientsSection companyIds={connection.companyIds} clientName={clientName} />
      </SlideOverBody>
      {mayLimit && (
        <SlideOverFooter>
          {error && (
            <p role="alert" className="mr-auto min-w-0 text-xs text-destructive">
              {error}
            </p>
          )}
          <Button variant="outline" loading={saving} onClick={() => save({ ...limits, paused: !limits.paused })}>
            {t(limits.paused ? 'action_resume' : 'action_pause')}
          </Button>
          <Button onClick={() => setEditing(true)} disabled={saving}>
            {t('action_edit')}
          </Button>
        </SlideOverFooter>
      )}
      </>
      )}
    </>
  )
}

/** The clients reached: every one of them in a sentence, some of them by name. */
function ClientsSection({ companyIds, clientName }: { companyIds: string[]; clientName: ReadonlyMap<string, string> }) {
  const t = useTranslations('byra_access')
  const names = companyIds.map((id) => ({ id, name: clientName.get(id) ?? '' })).sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  const all = names.length === clientName.size && names.length > 1
  return (
    <section>
      <h3 className={SECTION_LABEL_CLASS}>{t('col_clients')}</h3>
      {names.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('reaches_none')}</p>
      ) : all ? (
        <p className="text-sm text-foreground">{t('reaches_all', { count: names.length })}</p>
      ) : (
        <ul className="text-sm text-foreground">
          {names.map(({ id, name }) => (
            <li key={id} className="flex h-9 items-center border-b-hairline">
              <span className="truncate">{name}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function StateText({ state }: { state: PermissionState }) {
  const t = useTranslations('byra_access')
  return <span className={cn('shrink-0', state === 'no' ? 'text-muted-foreground' : 'text-strong font-medium')}>{t(`state_${state}`)}</span>
}

type CallsState = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; calls: ConnectionCalls }

function CallsSection({ connection }: { connection: AccessConnection }) {
  const t = useTranslations('byra_access')
  // The answer is kept with the connection it counts: another connection reads as loading until its own lands.
  const [answer, setAnswer] = useState<{ id: string; state: CallsState } | null>(null)
  const state: CallsState = answer?.id === connection.id ? answer.state : { kind: 'loading' }
  useEffect(() => {
    let live = true
    fetch(`/api/byra/access/connections/${connection.id}/calls`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const body = (await res.json()) as { data: ConnectionCalls }
        if (live) setAnswer({ id: connection.id, state: { kind: 'ready', calls: body.data } })
      })
      .catch(() => {
        if (live) setAnswer({ id: connection.id, state: { kind: 'failed' } })
      })
    return () => {
      live = false
    }
  }, [connection.id])

  return (
    <section>
      <h3 className={SECTION_LABEL_CLASS}>{t('section_calls')}</h3>
      {state.kind === 'loading' && (
        <LateReveal>
          <Skeleton className="h-4 w-2/3" />
        </LateReveal>
      )}
      {state.kind === 'failed' && <p className="text-sm text-muted-foreground">{t('calls_failed')}</p>}
      {state.kind === 'ready' &&
        (state.calls.calls === 0 ? (
          <p className="text-sm text-muted-foreground">{t('calls_none')}</p>
        ) : (
          <div className="space-y-1 text-sm text-foreground">
            <p className="tabular-nums">{t('calls_line', { calls: state.calls.calls, failed: state.calls.failed })}</p>
            {state.calls.waited > 0 && <p className="tabular-nums">{t('calls_waited', { waited: state.calls.waited, rpm: connection.rateLimitRpm })}</p>}
          </div>
        ))}
      <p className="mt-2 text-xs text-muted-foreground">{t('calls_mcp_only')}</p>
    </section>
  )
}
