'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Badge } from '@/components/ui/badge'
import { EmptyByraClients, EmptyState } from '@/components/ui/empty-state'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverHeader } from '@/components/ui/slide-over'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { CpuChipIcon, KeyIcon, ShieldCheckIcon } from '@/components/icons'
import { attributionWordsFrom, formatActorAttribution } from '@/lib/attribution/format-actor'
import { CONNECTION_PERMISSIONS, type PermissionState } from '@/lib/byra/access-model'
import { permissionMessageKey } from '@/lib/permissions/catalog'
import { cn, formatDateLong } from '@/lib/utils'
import type { AccessConnection, AccessPerson, AccessSide, ByraAccess } from '@/lib/byra/access'
import type { ConnectionCalls } from '@/lib/byra/access-calls'

type Allowed = Extract<ByraAccess, { allowed: true }>

/**
 * The byrå's Åtkomst (A4/A5 of the canvas): everyone and everything that
 * reaches the clients, the byrå's side first and the clients' own below,
 * each one line with what it may do and how many clients it reaches. A
 * connection opens its drawer: what it may do permission by permission,
 * where, and how its calls went over the last day. Nothing is changed here.
 */
export default function ByraAccessView({ data }: { data: ByraAccess }) {
  const t = useTranslations('byra_access')
  const header = <PageHeader title={t('title')} help={<HelpPopover>{t('help')}</HelpPopover>} />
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

function AccessList({ data, header }: { data: Allowed; header: React.ReactNode }) {
  const t = useTranslations('byra_access')
  const tAttribution = useTranslations('attribution')
  const words = attributionWordsFrom(tAttribution as unknown as (key: string, values?: Record<string, string>) => string)
  const [openId, setOpenId] = useState<string | null>(null)
  const total = data.clients.length
  const clientName = new Map(data.clients.map((c) => [c.id, c.name]))

  const sides: AccessSide[] = ['byra', 'client']
  const groups = sides.map((side) => ({
    side,
    people: data.people.filter((p) => p.side === side),
    connections: data.connections.filter((c) => c.side === side),
  }))
  const byra = groups[0]
  const facts = t('facts', { clients: total, people: byra.people.length, connections: byra.connections.length })
  const nameOf = (c: AccessConnection) => formatActorAttribution({ actorType: c.actorType, actorLabel: c.actorLabel, personName: c.personName }, words)
  const reachText = (ids: string[]) =>
    ids.length === total ? t('clients_all', { count: total }) : ids.length === 1 ? (clientName.get(ids[0]) ?? '') : t('clients_some', { count: ids.length, total })
  const open = openId ? (data.connections.find((c) => c.id === openId) ?? null) : null

  return (
    <div className="space-y-8">
      {header}
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">{facts}</p>
        <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_name')}</th>
                <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('col_role')}</th>
                <th className={TH_CLASS}>{t('col_may')}</th>
                <th className={TH_CLASS}>{t('col_clients')}</th>
              </tr>
            </thead>
            {groups.map((group) =>
              group.people.length + group.connections.length === 0 ? null : (
                <tbody key={group.side} className="stagger-enter">
                  <tr>
                    <td colSpan={4} className="h-8 border-b-hairline px-2 pt-4 align-bottom text-[12px] font-medium text-muted-foreground">
                      {group.side === 'byra' ? t('group_byra') : t('group_client')}
                    </td>
                  </tr>
                  {group.people.map((person) => (
                    <PersonLine key={`p:${person.userId}`} person={person} reach={reachText(person.companyIds)} />
                  ))}
                  {group.connections.map((connection) => (
                    <ConnectionLine
                      key={`c:${connection.id}`}
                      connection={connection}
                      // A key a person made goes by its own name: its chip, or its drawer, says whose it is.
                      name={connection.actorType === 'api_key' ? connection.actorLabel : nameOf(connection)}
                      reach={reachText(connection.companyIds)}
                      onOpen={() => setOpenId(connection.id)}
                    />
                  ))}
                </tbody>
              ),
            )}
          </table>
        </div>
      </div>
      <ConnectionDrawer connection={open} name={open ? nameOf(open) : ''} clientName={clientName} onClose={() => setOpenId(null)} />
    </div>
  )
}

function PersonLine({ person, reach }: { person: AccessPerson; reach: string }) {
  const t = useTranslations('byra_access')
  const tTeam = useTranslations('settings_team_panel')
  const tCompany = useTranslations('settings_company')
  const role =
    person.side === 'byra'
      ? tTeam(`role_${person.role === 'owner' || person.role === 'admin' ? person.role : 'member'}` as never)
      : tCompany(`members_role_${['owner', 'admin', 'member', 'viewer', 'invoicer'].includes(person.role) ? person.role : 'member'}` as never)
  const may =
    person.role === 'owner' || person.role === 'admin'
      ? t('may_person_all')
      : person.role === 'viewer'
        ? t('may_person_viewer')
        : person.role === 'invoicer'
          ? t('may_person_invoicer')
          : t('may_person_member')
  return (
    <tr>
      <td className={cn(TD_CLASS, 'max-w-72 truncate text-foreground')}>{person.name || t('unnamed')}</td>
      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground md:table-cell')}>{role}</td>
      <td className={cn(TD_CLASS, 'text-muted-foreground')}>{may}</td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums text-foreground')}>{reach}</td>
    </tr>
  )
}

function ConnectionLine({ connection, name, reach, onOpen }: { connection: AccessConnection; name: string; reach: string; onOpen: () => void }) {
  const t = useTranslations('byra_access')
  const Icon = connection.actorType === 'api_key' ? KeyIcon : CpuChipIcon
  // One chip at most, for the exception that matters most.
  const chip = connection.paused ? (
    <Badge variant="secondary">{t('chip_paused')}</Badge>
  ) : connection.test ? (
    <Badge variant="outline">{t('chip_test')}</Badge>
  ) : connection.actorType === 'api_key' && connection.personName ? (
    <Badge variant="warning" title={t('chip_personal_hint', { person: connection.personName })}>
      {t('chip_personal', { person: connection.personName })}
    </Badge>
  ) : null
  return (
    <tr className="group cursor-pointer hover:bg-secondary/35" onClick={onOpen}>
      <td className={cn(TD_CLASS, 'max-w-80')}>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            onOpen()
          }}
          className="flex w-full min-w-0 items-center gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        >
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-foreground">{name}</span>
          {chip}
        </button>
      </td>
      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground md:table-cell')}>{t(`kind_${connection.actorType}`)}</td>
      <td className={cn(TD_CLASS, 'text-foreground')}>{t(`may_${connection.reach}`)}</td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums text-foreground')}>{reach}</td>
    </tr>
  )
}

type CallsState = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; calls: ConnectionCalls }

function ConnectionDrawer({
  connection,
  name,
  clientName,
  onClose,
}: {
  connection: AccessConnection | null
  name: string
  clientName: ReadonlyMap<string, string>
  onClose: () => void
}) {
  const t = useTranslations('byra_access')
  const tPermissions = useTranslations('permissions')
  return (
    <SlideOver open={connection !== null} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <SlideOverContent aria-describedby={undefined}>
        {connection && (
          <>
            <SlideOverHeader kicker={t(`kind_${connection.actorType}`)} title={name} />
            <SlideOverBody className="space-y-6">
              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted-foreground">{t('fact_created')}</dt>
                <dd>{formatDateLong(connection.createdAt)}</dd>
                <dt className="text-muted-foreground">{t('fact_last_used')}</dt>
                <dd>{connection.lastUsedAt ? formatDateLong(connection.lastUsedAt) : t('never_used')}</dd>
                <dt className="text-muted-foreground">{t('fact_mode')}</dt>
                <dd>{connection.test ? t('mode_test') : t('mode_live')}</dd>
              </dl>

              <section>
                <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('section_may')}</h3>
                <ul>
                  {CONNECTION_PERMISSIONS.map((permission) => (
                    <li key={permission} className="flex h-9 items-center justify-between gap-3 border-b-hairline text-sm">
                      <span className="text-foreground">{tPermissions(`${permissionMessageKey(permission)}.label` as never)}</span>
                      <StateText state={connection.permissions[permission]} />
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground">{connection.readOnly ? t('read_only_note') : t('never_note')}</p>
              </section>

              <section>
                <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('section_clients', { count: connection.companyIds.length })}</h3>
                <ul className="text-sm text-foreground">
                  {connection.companyIds
                    .map((id) => clientName.get(id) ?? '')
                    .sort((a, b) => a.localeCompare(b, 'sv'))
                    .map((n, index) => (
                      <li key={`${n}-${index}`} className="flex h-8 items-center border-b-hairline">
                        {n}
                      </li>
                    ))}
                </ul>
              </section>

              <CallsSection connection={connection} />
            </SlideOverBody>
          </>
        )}
      </SlideOverContent>
    </SlideOver>
  )
}

function StateText({ state }: { state: PermissionState }) {
  const t = useTranslations('byra_access')
  return <span className={cn('shrink-0', state === 'no' ? 'text-muted-foreground' : 'text-strong font-medium')}>{t(`state_${state}`)}</span>
}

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
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('section_calls')}</h3>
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
