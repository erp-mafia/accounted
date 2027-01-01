'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { BolagetHeader } from './BolagetHeader'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DialogFailure, useDialogFailure } from '@/components/ui/dialog'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { PHONE_HIDDEN, ROW_ACTIONS_TD } from './register-table'
import { SettingsSelect } from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useCompany } from '@/contexts/CompanyContext'
import { cn, formatDate } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { indirectExtent } from '@/lib/bolaget/beneficial-owner-extent'
import { COMPANY_ROLE_KINDS } from '@/lib/bolaget/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { PlusIcon, TrashIcon } from '@/components/icons'

interface RoleRow {
  company_role_id: string
  party_id: string
  name: string
  kind: 'person' | 'company'
  identity: string | null
  role: (typeof COMPANY_ROLE_KINDS)[number]
  role_label: string
  valid_from: string | null
  valid_to: string | null
  active: boolean
  source: 'registry_tic' | 'person' | 'decision' | 'document'
  registered_at: string | null
  /** Entered wrong, it is corrected or removed; else it only ends. */
  correctable: boolean
}

interface RolesData {
  as_of: string
  signatory_rule: string | null
  roles: RoleRow[]
  signatory_rules: Array<{ signatory_rule_id: string; rule_text: string; valid_from: string | null; valid_to: string | null; active: boolean; source: string }>
}

interface BoCandidate {
  party_id: string
  name: string
  kind: 'person' | 'company'
  votes_pct: number
  capital_pct: number
  extent: string
}

interface BoData {
  proposal: { as_of: string; owners: BoCandidate[]; indirect: BoCandidate[]; conclusion: 'owners_identified' | 'companies_to_investigate' | 'no_beneficial_owner' }
  confirmed: Array<{ company_role_id: string; party_id: string; name: string; extent: string | null; valid_from: string | null }>
  assessments: Array<{ beneficial_owner_assessment_id: string; assessed_on: string; conclusion: string; owners: Array<{ party_id?: string; name?: string; extent?: string | null; control?: string | null }>; changed: boolean; filed?: boolean; basis: string }>
  differs: boolean
  /** The aktiebok holds no shares yet (lib/bolaget/beneficial-owners.ts BoView). */
  register_empty: boolean
  filing_url: string
}

/** Somebody added as the person behind a company that holds shares: not in the registers until the assessment is saved when party_id is null. */
interface PersonBehind {
  key: string
  party_id: string | null
  name: string
  extent: string
}

type FormState = Record<string, string>

const ADDABLE_ROLES = COMPANY_ROLE_KINDS.filter((r) => r !== 'verklig_huvudman')
const NEW_PARTY = '__new'

/**
 * Styrelse och firmateckning: who holds which role and since when (ABL 8
 * kap.), the firmateckning over time, and the verkliga huvudmän (LRVH)
 * proposed from the aktiebok and confirmed here with the LRVH 2:1 record.
 */
export function BoardAndSignatories() {
  const t = useTranslations('bolaget_roles')
  // The top bar carries the menu row's name (Företaget's sidebar).
  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite: canKeepBooks } = useCanWrite()
  const { role } = useCompany()
  // Every write here (roles, firmateckning, verkliga huvudmän) needs the owner or an administrator, as the
  // aktiebok does: a member who keeps the books sees the register without forms the server would refuse.
  const isAdmin = role === 'owner' || role === 'admin'
  const canWrite = canKeepBooks && isAdmin

  const [asOf, setAsOf] = useState('')
  const [showEnded, setShowEnded] = useState(false)
  const [loading, setLoading] = useState(true)
  // The roles could not be read: in place of them when nothing is on
  // screen, as one line above them when a refresh failed.
  const [loadFailed, setLoadFailed] = useState(false)
  const [roles, setRoles] = useState<RolesData | null>(null)
  const [bo, setBo] = useState<BoData | null>(null)
  // The verkliga huvudmän could not be read: said in their section.
  const [boFailed, setBoFailed] = useState(false)
  const [roleForm, setRoleForm] = useState<FormState | null>(null)
  const [roleFailure, setRoleFailure] = useDialogFailure(roleForm !== null)
  const [ending, setEnding] = useState<(RoleRow & { valid_to: string }) | null>(null)
  const [removing, setRemoving] = useState<RoleRow | null>(null)
  const [ruleForm, setRuleForm] = useState<FormState | null>(null)
  const [ruleFailure, setRuleFailure] = useDialogFailure(ruleForm !== null)
  const [boForm, setBoForm] = useState<{ owners: Set<string>; behind: PersonBehind[]; family: boolean; familyNote: string; control: boolean; controlNote: string } | null>(null)
  const [behindForm, setBehindForm] = useState<FormState | null>(null)
  const [confirmBo, setConfirmBo] = useState(false)
  const [busy, setBusy] = useState(false)


  const load = useCallback(async () => {
    setLoading(true)
    try {
      const q = asOf ? `?as_of=${asOf}` : ''
      const [rolesRes, boRes] = await Promise.all([fetch(`/api/bolaget/roles${q}`), fetch(`/api/bolaget/beneficial-owners${q}`)])
      const rolesBody = await rolesRes.json().catch(() => ({}))
      const boBody = await boRes.json().catch(() => ({}))
      if (!rolesRes.ok) {
        setLoadFailed(true)
        return
      }
      setRoles(rolesBody.data as RolesData)
      setLoadFailed(false)
      setBoFailed(!boRes.ok)
      if (!boRes.ok) {
        // Never another date's owners in place of the ones that did not load.
        setBo(null)
      } else {
        const view = boBody.data as BoData
        setBo(view)
        setBoForm({
          owners: new Set((view.confirmed.length > 0 && !view.differs ? view.confirmed : view.proposal.owners).map((o) => o.party_id)),
          behind: [],
          family: false,
          familyNote: '',
          control: false,
          controlNote: '',
        })
      }
    } catch {
      setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [asOf])

  useEffect(() => {
    void load()
  }, [load])

  const people = useMemo(() => {
    const byId = new Map<string, { party_id: string; name: string; kind: 'person' | 'company' }>()
    for (const r of roles?.roles ?? []) byId.set(r.party_id, { party_id: r.party_id, name: r.name, kind: r.kind })
    for (const o of bo?.proposal.owners ?? []) byId.set(o.party_id, { party_id: o.party_id, name: o.name, kind: o.kind })
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'sv'))
  }, [roles, bo])

  const visibleRoles = (roles?.roles ?? []).filter((r) => r.role !== 'verklig_huvudman' && (showEnded || r.active))

  /** Null when it went through, or why it failed as one sentence for the dialog or confirm to say. */
  async function post(url: string, body: unknown, failTitle: string, method: 'POST' | 'DELETE' = 'POST'): Promise<string | null> {
    setBusy(true)
    try {
      const res = await fetch(url, method === 'DELETE' ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) return `${failTitle}: ${getErrorMessage(json, { locale, fallback: failTitle })}`
      return null
    } finally {
      setBusy(false)
    }
  }

  async function saveRole() {
    if (!roleForm) return
    const editing = roleForm.company_role_id
    const body: Record<string, unknown> = { role: roleForm.role, valid_from: roleForm.valid_from }
    if (roleForm.party && roleForm.party !== NEW_PARTY) body.party_id = roleForm.party
    else {
      body.name = roleForm.name.trim()
      body.kind = roleForm.kind
      if (roleForm.kind === 'company' && roleForm.org_number.trim()) body.org_number = roleForm.org_number.trim()
    }
    if (editing) {
      // A correction says every date: an emptied field clears it.
      body.valid_to = roleForm.valid_to || null
      body.registered_at = roleForm.registered_at || null
    } else if (roleForm.registered_at) body.registered_at = roleForm.registered_at
    const url = editing ? `/api/bolaget/roles/${editing}/correct` : '/api/bolaget/roles'
    setRoleFailure(null)
    const failure = await post(url, body, t('role_failed'))
    if (failure) setRoleFailure(failure)
    else {
      toast({ title: t(editing ? 'role_corrected' : 'role_added') })
      setRoleForm(null)
      await load()
    }
  }

  async function removeRole() {
    if (!removing) return
    // A refusal stays in the confirm, said in its footer.
    const failure = await post(`/api/bolaget/roles/${removing.company_role_id}`, null, t('role_failed'), 'DELETE')
    if (failure) return failure
    toast({ title: t('role_removed') })
    setRemoving(null)
    setRoleForm(null)
    await load()
  }

  const editRole = (r: RoleRow) =>
    setRoleForm({
      company_role_id: r.company_role_id,
      party: r.party_id,
      name: '',
      kind: 'person',
      org_number: '',
      role: r.role,
      valid_from: r.valid_from ?? '',
      valid_to: r.valid_to ?? '',
      registered_at: r.registered_at ?? '',
    })
  const editedRole = roleForm?.company_role_id ? (roles?.roles ?? []).find((r) => r.company_role_id === roleForm.company_role_id) ?? null : null

  async function endRole() {
    if (!ending) return
    const failure = await post(`/api/bolaget/roles/${ending.company_role_id}/end`, { valid_to: ending.valid_to }, t('role_failed'))
    if (failure) return failure
    toast({ title: t('role_ended') })
    setEnding(null)
    await load()
  }

  async function saveRule() {
    if (!ruleForm) return
    setRuleFailure(null)
    const failure = await post('/api/bolaget/signatory-rules', { rule_text: ruleForm.rule_text, valid_from: ruleForm.valid_from }, t('rule_failed'))
    if (failure) setRuleFailure(failure)
    else {
      toast({ title: t('rule_saved') })
      setRuleForm(null)
      await load()
    }
  }

  // An assessment is dated today: how somebody controls the company is only said from the aktiebok of today.
  const showsToday = !asOf || asOf === todayIsoStockholm()
  /** What the latest assessment says about a person the aktiebok does not propose. */
  const recordedBeyondProposal = (partyId: string) =>
    bo?.proposal.owners.some((o) => o.party_id === partyId) ? undefined : bo?.assessments[0]?.owners.find((o) => o.party_id === partyId)

  const openBehind = (partyId?: string) =>
    setBehindForm({ company: bo?.proposal.indirect[0]?.party_id ?? '', party: partyId ?? (people.some((p) => p.kind === 'person') ? '' : NEW_PARTY), name: '', how: '' })

  function toggleOwner(partyId: string, checked: boolean) {
    if (!boForm || !bo) return
    // The votes have changed since this person was confirmed through a company: how they control it is said again.
    const asksAgain =
      checked && showsToday && bo.differs && bo.proposal.indirect.length > 0 && !boForm.behind.some((b) => b.key === partyId) && recordedBeyondProposal(partyId)?.control === 'indirect'
    if (asksAgain) return openBehind(partyId)
    const owners = new Set(boForm.owners)
    if (checked) owners.add(partyId)
    else owners.delete(partyId)
    setBoForm({ ...boForm, owners })
  }

  function addBehind() {
    const company = bo?.proposal.indirect.find((c) => c.party_id === behindForm?.company)
    if (!behindForm || !boForm || !company) return
    const known = people.find((p) => p.party_id === behindForm.party)
    const name = known?.name ?? behindForm.name.trim()
    const key = known?.party_id ?? `new:${name.toLocaleLowerCase('sv')}`
    const person = { key, party_id: known?.party_id ?? null, name, extent: indirectExtent(company, behindForm.how) }
    setBoForm({ ...boForm, owners: new Set([...boForm.owners, key]), behind: [...boForm.behind.filter((b) => b.key !== key), person] })
    setBehindForm(null)
  }

  /** A ticked person as the assessment takes it: why somebody the aktiebok does not propose is a verklig huvudman goes with them. */
  function ownerInput(key: string) {
    const added = boForm?.behind.find((b) => b.key === key)
    if (added) return { ...(added.party_id ? { party_id: added.party_id } : { name: added.name }), extent: added.extent, control: 'indirect' }
    const recorded = showsToday && !bo?.differs ? recordedBeyondProposal(key) : undefined
    return { party_id: key, ...(recorded ? { extent: recorded.extent, control: recorded.control } : {}) }
  }

  async function saveBo() {
    if (!boForm || !bo) return
    const owners = [...boForm.owners]
    const failure = await post(
      '/api/bolaget/beneficial-owners/assessments',
      {
        assessed_on: todayIsoStockholm(),
        conclusion: owners.length > 0 ? 'owners_identified' : 'no_beneficial_owner',
        owners: owners.map(ownerInput),
        family_aggregation_checked: boForm.family,
        family_note: boForm.familyNote || null,
        control_agreements: boForm.control,
        control_note: boForm.controlNote || null,
      },
      t('bo_failed'),
    )
    if (failure) return failure
    toast({ title: t('bo_saved') })
    await load()
  }

  const field = (state: FormState, set: (s: FormState) => void, key: string) => ({
    id: `br-${key}`,
    value: state[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => set({ ...state, [key]: e.target.value }),
  })

  const latest = bo?.assessments[0] ?? null
  // Nothing confirmed yet is not a difference from what was confirmed: said as the first assessment it is.
  const attn = bo && bo.differs ? <AttnLine>{t(bo.assessments.length === 0 ? 'attn_bo_first' : 'attn_bo_differs')}</AttnLine> : latest?.changed && !latest.filed ? (
    <AttnLine action={{ label: t('attn_bo_file_action'), href: bo!.filing_url }}>{t('attn_bo_file')}</AttnLine>
  ) : null

  return (
    <div className="space-y-8">
      {/* Said once, instead of forms the server refuses (as under Aktiebok). */}
      {canKeepBooks && !isAdmin && <p className="text-xs text-muted-foreground">{t('member_note')}</p>}
      <BolagetHeader title={tNav('v3_board')} help={t('help')} asOf={asOf} onAsOfChange={setAsOf} asOfLabel={t('as_of')} action={
          canWrite ? (
            <Button onClick={() => setRoleForm({ party: people[0]?.party_id ?? NEW_PARTY, name: '', kind: 'person', org_number: '', role: 'styrelseledamot', valid_from: '', registered_at: '' })}>
              <PlusIcon className="h-4 w-4" />
              {t('add_role')}
            </Button>
          ) : undefined
        }
      />

      {loadFailed && roles ? (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>{tCommon('refresh_failed')}</AttnLine>
      ) : (
        attn
      )}

      {loading && !roles ? (
        <LateReveal className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </LateReveal>
      ) : loadFailed && !roles ? (
        <LoadError title={t('load_failed')} onRetry={() => void load()} />
      ) : roles ? (
        <>
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('roles_heading')}</h2>
              <Button variant="ghost" aria-pressed={showEnded} onClick={() => setShowEnded((v) => !v)}>
                {showEnded ? t('hide_ended') : t('show_ended')}
              </Button>
            </div>
            {visibleRoles.length === 0 ? (
              <EmptyState title={t('roles_empty_title')} description={t('roles_empty_description')} />
            ) : (
              <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
                <table className="stagger-enter w-full border-collapse text-[13px]">
                  <thead>
                    <tr>
                      <th className={TH_CLASS}>{t('col_role')}</th>
                      <th className={TH_CLASS}>{t('col_name')}</th>
                      <th className={TH_CLASS}>{t('col_from')}</th>
                      <th className={TH_CLASS}>{t('col_to')}</th>
                      <th className={cn(TH_CLASS, PHONE_HIDDEN)}>{t('col_source')}</th>
                      <th className={TH_CLASS} />
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRoles.map((r) => (
                      <tr key={r.company_role_id} className={cn('group hover:bg-secondary/35', !r.active && 'text-muted-foreground')}>
                        <td className={TD_CLASS}>{t(`role_${r.role}`)}</td>
                        <td className={TD_CLASS} data-ph-mask="">
                          {r.name}
                        </td>
                        <td className={cn(TD_CLASS, 'date-figures whitespace-nowrap')}>{r.valid_from ? formatDate(r.valid_from) : t('unknown')}</td>
                        <td className={cn(TD_CLASS, 'date-figures whitespace-nowrap')}>{r.valid_to ? formatDate(r.valid_to) : ''}</td>
                        <td className={cn(TD_CLASS, PHONE_HIDDEN, 'text-muted-foreground')}>{t(`source_${r.source}`)}</td>
                        <td className={ROW_ACTIONS_TD}>
                          {canWrite && r.correctable && (
                            <Button variant="row" onClick={() => editRole(r)}>
                              {t('edit_role')}
                            </Button>
                          )}
                          {canWrite && r.valid_to === null && (
                            <Button variant="row" onClick={() => setEnding({ ...r, valid_to: todayIsoStockholm() })}>
                              {t('end_role')}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="space-y-3">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('signatory_heading')}</h2>
              {canWrite && (
                <Button variant="ghost" onClick={() => setRuleForm({ rule_text: roles.signatory_rule ?? '', valid_from: todayIsoStockholm() })}>
                  {t('change_rule')}
                </Button>
              )}
            </div>
            <p className="max-w-[760px] text-sm">{roles.signatory_rule ?? <span className="text-muted-foreground">{t('rule_missing')}</span>}</p>
            {showEnded &&
              roles.signatory_rules
                .filter((r) => !r.active)
                .map((r) => (
                  <p key={r.signatory_rule_id} className="text-xs text-muted-foreground">
                    {t('rule_period', { from: r.valid_from ?? t('unknown'), to: r.valid_to ?? '' })}: {r.rule_text}
                  </p>
                ))}
          </section>

          {boFailed && (
            <section className="space-y-3">
              <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('bo_heading')}</h2>
              <LoadError title={t('bo_load_failed')} onRetry={() => void load()} />
            </section>
          )}

          {bo && boForm && (
            <section className="space-y-3">
              <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('bo_heading')}</h2>
              <p className="max-w-[760px] text-sm text-muted-foreground">{t('bo_intro')}</p>
              {bo.proposal.owners.length === 0 && bo.confirmed.length === 0 && boForm.behind.length === 0 ? (
                <p className="text-sm">{t(bo.register_empty ? 'bo_register_empty' : 'bo_none_proposed')}</p>
              ) : (
                <div className="space-y-2">
                  {[
                    ...new Map(
                      [
                        ...bo.proposal.owners,
                        ...bo.confirmed.map((c) => ({ party_id: c.party_id, name: c.name, extent: c.extent ?? '' })),
                        ...boForm.behind.map((b) => ({ party_id: b.key, name: b.name, extent: b.extent })),
                      ].map((o) => [o.party_id, { party_id: o.party_id, name: o.name, extent: o.extent }]),
                    ).values(),
                  ].map((o) => (
                    <label key={o.party_id} className="flex items-start gap-2 text-sm">
                      <Checkbox
                        checked={boForm.owners.has(o.party_id)}
                        disabled={!canWrite}
                        onCheckedChange={(v) => toggleOwner(o.party_id, v === true)}
                      />
                      <span data-ph-mask="">
                        {o.name}
                        <span className="ml-2 text-xs text-muted-foreground">{o.extent}</span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {bo.proposal.indirect.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('bo_indirect', { names: bo.proposal.indirect.map((o) => `${o.name} (${o.votes_pct.toLocaleString('sv-SE')} %)`).join(', ') })}
                </p>
              )}
              {canWrite && showsToday && bo.proposal.indirect.length > 0 && (
                <Button variant="outline" onClick={() => openBehind()}>
                  <PlusIcon className="h-4 w-4" />
                  {t('bo_add_behind')}
                </Button>
              )}
              {canWrite && (
                <div className="space-y-3 pt-2">
                  <label className="flex items-start gap-2 text-sm">
                    <Checkbox checked={boForm.family} onCheckedChange={(v) => setBoForm({ ...boForm, family: v === true })} />
                    <span>{t('bo_family')}</span>
                  </label>
                  {boForm.family && (
                    <Textarea value={boForm.familyNote} onChange={(e) => setBoForm({ ...boForm, familyNote: e.target.value })} maxLength={2000} rows={2} placeholder={t('bo_note_placeholder')} />
                  )}
                  <label className="flex items-start gap-2 text-sm">
                    <Checkbox checked={boForm.control} onCheckedChange={(v) => setBoForm({ ...boForm, control: v === true })} />
                    <span>{t('bo_control')}</span>
                  </label>
                  {boForm.control && (
                    <Textarea value={boForm.controlNote} onChange={(e) => setBoForm({ ...boForm, controlNote: e.target.value })} maxLength={2000} rows={2} placeholder={t('bo_note_placeholder')} />
                  )}
                  {/* "No verklig huvudman" is concluded from the owners: refused (and not offered) while the aktiebok holds no shares. */}
                  {bo.register_empty && boForm.owners.size === 0 ? null : (
                    <Button variant="outline" onClick={() => setConfirmBo(true)}>
                      {t('bo_confirm')}
                    </Button>
                  )}
                </div>
              )}
              {bo.assessments.length > 0 && (
                <div className="space-y-1 pt-2">
                  <h3 className="text-xs font-medium text-muted-foreground">{t('bo_history')}</h3>
                  {bo.assessments.map((a) => (
                    <p key={a.beneficial_owner_assessment_id} className="text-xs text-muted-foreground" data-ph-mask="">
                      {formatDate(a.assessed_on)}:{' '}
                      {a.conclusion === 'no_beneficial_owner' ? t('bo_none') : a.owners.map((o) => o.name ?? '').join(', ')}
                    </p>
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      ) : null}

      <ConfirmDialog
        open={confirmBo}
        onOpenChange={setConfirmBo}
        title={t('bo_confirm_title')}
        description={t('bo_confirm_description', { count: boForm?.owners.size ?? 0 })}
        confirmLabel={t('bo_confirm')}
        onConfirm={saveBo}
      />

      <ConfirmDialog
        open={Boolean(ending)}
        onOpenChange={(open) => (open ? null : setEnding(null))}
        title={t('end_role_title', { name: ending?.name ?? '' })}
        description={t('end_role_description', { role: ending ? t(`role_${ending.role}`) : '' })}
        confirmLabel={t('end_role')}
        onConfirm={endRole}
      >
        {ending && (
          <div className="space-y-1">
            <Label htmlFor="br-valid_to">{t('field_last_day')}</Label>
            <Input id="br-valid_to" type="date" value={ending.valid_to} onChange={(e) => setEnding({ ...ending, valid_to: e.target.value })} className="tabular-nums" />
          </div>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={(open) => (open ? null : setRemoving(null))}
        title={t('remove_role_title', { name: removing?.name ?? '' })}
        description={t('remove_role_description')}
        confirmLabel={t('remove_role')}
        destructive
        onConfirm={removeRole}
      />

      {/* A role is a small record: it is added and corrected in a drawer over the register (V7 creation forms). */}
      <SlideOver open={Boolean(roleForm)} onOpenChange={(open) => (open ? null : setRoleForm(null))}>
        <SlideOverContent aria-describedby={undefined}>
          <SlideOverHeader title={roleForm?.company_role_id ? t('edit_role_title') : t('add_role')} />
          <SlideOverBody>
          {roleForm && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="br-role">{t('col_role')}</Label>
                <SettingsSelect {...field(roleForm, setRoleForm, 'role')}>
                  {ADDABLE_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {t(`role_${r}`)}
                    </option>
                  ))}
                </SettingsSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor="br-valid_from">{t('col_from')}</Label>
                <Input {...field(roleForm, setRoleForm, 'valid_from')} type="date" className="tabular-nums" />
              </div>
              {roleForm.company_role_id && (
                <div className="space-y-1 sm:col-start-2">
                  <Label htmlFor="br-valid_to" optional>
                    {t('col_to')}
                  </Label>
                  <Input {...field(roleForm, setRoleForm, 'valid_to')} type="date" className="tabular-nums" />
                </div>
              )}
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="br-party">{t('col_name')}</Label>
                <SettingsSelect {...field(roleForm, setRoleForm, 'party')}>
                  <option value={NEW_PARTY}>{t('party_new')}</option>
                  {people.map((p) => (
                    <option key={p.party_id} value={p.party_id}>
                      {p.name}
                    </option>
                  ))}
                </SettingsSelect>
              </div>
              {(!roleForm.party || roleForm.party === NEW_PARTY) && (
                <>
                  <div className="space-y-1">
                    <Label htmlFor="br-name">{t('field_name')}</Label>
                    <Input {...field(roleForm, setRoleForm, 'name')} maxLength={200} data-ph-mask="" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="br-kind">{t('field_kind')}</Label>
                    <SettingsSelect {...field(roleForm, setRoleForm, 'kind')}>
                      <option value="person">{t('kind_person')}</option>
                      <option value="company">{t('kind_company')}</option>
                    </SettingsSelect>
                  </div>
                  {roleForm.kind === 'company' && (
                    <div className="space-y-1">
                      <Label htmlFor="br-org_number">{t('field_org_number')}</Label>
                      <Input {...field(roleForm, setRoleForm, 'org_number')} maxLength={13} className="tabular-nums" />
                    </div>
                  )}
                </>
              )}
              <div className="space-y-1">
                <Label htmlFor="br-registered_at" optional>
                  {t('field_registered_at')}
                </Label>
                <Input {...field(roleForm, setRoleForm, 'registered_at')} type="date" className="tabular-nums" />
              </div>
              <p className="text-xs text-muted-foreground sm:col-span-2">{t('role_hint')}</p>
            </div>
          )}
          </SlideOverBody>
          <SlideOverFooter>
            {editedRole && (
              <Button variant="ghost" className="mr-auto text-muted-foreground hover:text-destructive" onClick={() => setRemoving(editedRole)} disabled={busy}>
                <TrashIcon className="h-4 w-4" />
                {t('remove_role')}
              </Button>
            )}
            {roleFailure && <DialogFailure className={editedRole ? 'mr-0' : undefined}>{roleFailure}</DialogFailure>}
            <Button variant="ghost" onClick={() => setRoleForm(null)} disabled={busy}>
              {t('cancel')}
            </Button>
            <Button onClick={saveRole} loading={busy} disabled={!roleForm?.valid_from}>
              {roleForm?.company_role_id ? t('save') : t('add_role_submit')}
            </Button>
          </SlideOverFooter>
        </SlideOverContent>
      </SlideOver>

      {/* The person behind a company that holds shares joins the list above; the confirmed assessment is what saves them. */}
      <SlideOver open={Boolean(behindForm)} onOpenChange={(open) => (open ? null : setBehindForm(null))}>
        <SlideOverContent aria-describedby={undefined}>
          <SlideOverHeader title={t('bo_add_behind_title')} />
          <SlideOverBody>
            {behindForm && bo && (
              <div className="space-y-4">
                <div className="space-y-1">
                  <Label htmlFor="br-company">{t('field_through_company')}</Label>
                  <SettingsSelect {...field(behindForm, setBehindForm, 'company')}>
                    {bo.proposal.indirect.map((c) => (
                      <option key={c.party_id} value={c.party_id}>
                        {c.name}
                      </option>
                    ))}
                  </SettingsSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="br-party">{t('kind_person')}</Label>
                  <SettingsSelect {...field(behindForm, setBehindForm, 'party')}>
                    <option value="">{t('party_choose')}</option>
                    <option value={NEW_PARTY}>{t('party_new_person')}</option>
                    {people
                      .filter((p) => p.kind === 'person')
                      .map((p) => (
                        <option key={p.party_id} value={p.party_id}>
                          {p.name}
                        </option>
                      ))}
                  </SettingsSelect>
                </div>
                {behindForm.party === NEW_PARTY && (
                  <div className="space-y-1">
                    <Label htmlFor="br-name">{t('field_name')}</Label>
                    <Input {...field(behindForm, setBehindForm, 'name')} maxLength={200} data-ph-mask="" />
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor="br-how">{t('field_how')}</Label>
                  <Textarea {...field(behindForm, setBehindForm, 'how')} maxLength={200} rows={2} placeholder={t('field_how_placeholder')} data-ph-mask="" />
                </div>
                <p className="text-xs text-muted-foreground">{t('bo_add_behind_hint')}</p>
              </div>
            )}
          </SlideOverBody>
          <SlideOverFooter>
            <Button variant="ghost" onClick={() => setBehindForm(null)}>
              {t('cancel')}
            </Button>
            <Button onClick={addBehind} disabled={!behindForm?.how.trim() || !behindForm.party || (behindForm.party === NEW_PARTY && !behindForm.name.trim())}>
              {t('bo_add_behind_submit')}
            </Button>
          </SlideOverFooter>
        </SlideOverContent>
      </SlideOver>

      {/* The signatory rule is one text and a date: a drawer over the register, like a role. */}
      <SlideOver open={Boolean(ruleForm)} onOpenChange={(open) => (open ? null : setRuleForm(null))}>
        <SlideOverContent aria-describedby={undefined}>
          <SlideOverHeader title={t('change_rule')} />
          <SlideOverBody>
          {ruleForm && (
            <div className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="br-rule_text">{t('field_rule_text')}</Label>
                <Textarea {...field(ruleForm, setRuleForm, 'rule_text')} maxLength={2000} rows={3} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="br-valid_from">{t('col_from')}</Label>
                <Input {...field(ruleForm, setRuleForm, 'valid_from')} type="date" className="tabular-nums" />
              </div>
            </div>
          )}
          </SlideOverBody>
          <SlideOverFooter>
            {ruleFailure && <DialogFailure>{ruleFailure}</DialogFailure>}
            <Button variant="ghost" onClick={() => setRuleForm(null)} disabled={busy}>
              {t('cancel')}
            </Button>
            <Button onClick={saveRule} loading={busy} disabled={!ruleForm?.rule_text.trim() || !ruleForm?.valid_from}>
              {t('save')}
            </Button>
          </SlideOverFooter>
        </SlideOverContent>
      </SlideOver>
    </div>
  )
}
