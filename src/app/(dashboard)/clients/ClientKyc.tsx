'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogConsequence } from '@/components/ui/dialog'
import { DoneChip } from '@/components/ui/done-chip'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Label } from '@/components/ui/label'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import { Textarea } from '@/components/ui/textarea'
import { drawsAttention, reasonSentences, suggestedAssignmentKey } from '@/lib/clients/kyc-draft'
import { shortDate } from '@/lib/byra/tasks/format'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  KYC_IDENTITY_METHODS,
  KYC_RISK_LEVELS,
  KYC_TEXT_MAX_LENGTH,
  type ClientKycAnswer,
  type ClientKycView,
  type KycIdentityMethod,
  type KycRecord,
  type KycRiskLevel,
  type KycSummary,
  type RegisterCheckAnswer,
  type RegisterLimit,
} from '@/lib/clients/kyc-fields'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { formatDate } from '@/lib/utils'
import { BooksRow, ChoiceTrack, CompanyRow, KycRow, OwnersRow, RowAction } from './ClientKycRows'

const CELL_BUTTON_CLASS =
  '-mx-1 flex items-center gap-2 whitespace-nowrap rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'

interface KycCellProps {
  /** The record in force, null while the client has none. */
  summary: KycSummary | null
  /**
   * What the client's own part says: it has answered and the byrå's assessment
   * is left (ready), or a link that asks is out (waiting).
   */
  progress?: 'ready' | 'waiting' | null
  disabled: boolean
  clientName: string
  onOpen: () => void
}

/**
 * One client in the Kundkännedom column. The day the record in force was
 * made, muted, as is a client without one; a chip only where the byrå has
 * something to do (the client has answered) or to know (a high risk). The
 * cell opens the drawer and stops the row's click-through.
 */
export function KycCell({ summary, progress = null, disabled, clientName, onOpen }: KycCellProps) {
  const t = useTranslations('clients')
  const locale = useLocale()
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={t('kyc_open_aria', { client: clientName })}
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
      // ph-no-capture: the cell is left out of session replays whole. Its
      // aria-label names the client and the chip's tone is a class, and
      // replays record attributes as they are (lib/analytics/replay-masking.ts):
      // together they would tie a named client to the byrå's risk view.
      className={`${CELL_BUTTON_CLASS} ph-no-capture`}
    >
      {progress === 'ready' ? (
        <Badge variant="outline" data-ph-mask="">
          {t('kyc_ready')}
        </Badge>
      ) : summary ? (
        <>
          {summary.risk_level === 'high' && (
            <Badge variant="warning" data-ph-mask="">
              {t('kyc_risk_high')}
            </Badge>
          )}
          <span className="date-figures text-muted-foreground" title={formatDate(summary.made_on)}>
            {shortDate(summary.made_on, locale, todayIsoStockholm())}
          </span>
        </>
      ) : (
        <span className="text-muted-foreground">{t(progress === 'waiting' ? 'kyc_waiting' : 'kyc_missing')}</span>
      )}
    </button>
  )
}

interface KycForm {
  risk_level: KycRiskLevel | ''
  /** The byrå's own words; null while it follows the facts (reasonSentences). */
  risk_reason: string | null
  pep: 'yes' | 'no' | ''
  pep_note: string
  purpose: string
  identity_methods: KycIdentityMethod[]
  identity_note: string
}

const EMPTY_FORM: KycForm = {
  risk_level: '',
  risk_reason: null,
  pep: '',
  pep_note: '',
  purpose: '',
  identity_methods: [],
  identity_note: '',
}

/**
 * A new assessment starts from what is known: the client's answer on its
 * connect link (the PEP question, and BankID as the way identity was
 * checked), and from the record in force the assignment and, without an
 * answer, how identity was checked. Never the risk: that is the byrå's to say
 * each time.
 */
function startingForm(view: ClientKycView, suggestedPurpose: string): KycForm {
  const answer = view.client_answer
  const current = view.records[0] ?? null
  const form: KycForm = {
    ...EMPTY_FORM,
    purpose: current?.purpose ?? suggestedPurpose,
    pep: answer?.pep === true ? 'yes' : answer?.pep === false ? 'no' : '',
    identity_methods: answer ? ['bankid'] : (current?.identity_methods ?? []),
    identity_note: answer ? '' : (current?.identity_note ?? ''),
  }
  return view.register_check && !view.register_check_due ? withRegisterExtract(form) : form
}

/** The registers were read: the identity of the company is checked against them too. The byrå can untick it. */
function withRegisterExtract(form: KycForm): KycForm {
  return form.identity_methods.includes('registry_extract') ? form : { ...form, identity_methods: ['registry_extract', ...form.identity_methods] }
}

/** The facts the act asks for are in; the server holds the same rule (lib/clients/kyc.ts). */
function factsComplete(form: KycForm): boolean {
  return (
    form.pep !== '' &&
    (form.pep === 'no' || form.pep_note.trim() !== '') &&
    form.purpose.trim() !== '' &&
    form.identity_methods.length > 0 &&
    (!form.identity_methods.includes('other') || form.identity_note.trim() !== '')
  )
}

interface ClientKycDrawerProps {
  /** The client the drawer is open for, null while closed. */
  target: { companyId: string; name: string } | null
  onOpenChange: (open: boolean) => void
  /** A new record was saved: the list shows it as the one in force. Absent where none can be made. */
  onSaved?: (companyId: string, summary: KycSummary) => void
  /** The footer's sentence when the caller may not make a new record; the viewer's by default. */
  readOnlyNote?: string
  /** The client has answered since the record in force: open on a new assessment. */
  awaiting?: boolean
  /** Opens the dialog that sends the client its link. Absent where links are not sent from here. */
  onSendLink?: (companyId: string) => void
  /** When a link that asks the client is out, the day it was sent. */
  linkSentAt?: string | null
  /** The next client whose assessment waits, offered once this one is saved. */
  next?: { companyId: string; name: string } | null
  onNext?: (companyId: string) => void
}

type Load = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; view: ClientKycView }

/** The register read of a new assessment: not asked for, running, no answer, or the byrå's reads are used (the form works without it). */
type RegisterRead = 'idle' | 'reading' | 'failed' | 'not_found' | RegisterLimit

/** What the drawer shows: the record in force, the offer to let the client answer first, or a new assessment. */
type Mode = 'record' | 'invite' | 'assess'

/**
 * One client's kundkännedom in a right drawer over the client list. What is
 * known about the client stands as rows, each with where it comes from: who
 * identified on the connect link, the owners and the state Bolagsverket's
 * registers gave, the PEP answer and the byrå's assignment. Under them the
 * one thing only the byrå can say: the risk, with a reason that starts as the
 * facts above it in words. Every row can be filled in or changed by hand.
 *
 * A client nobody has heard from opens on the offer to send it the link,
 * which answers most of the rows; Fyll i själv goes past it. A new record
 * supersedes the one in force and the earlier fold under it. The registers are
 * read when the client answers on its link (lib/clients/connect-link/
 * register-read.ts) or on a press here, never by opening the drawer: the
 * byrå's reads are counted. Tidigare klienter opens it on a former client,
 * read only.
 */
export function ClientKycDrawer({ target, onOpenChange, onSaved, readOnlyNote, awaiting = false, onSendLink, linkSentAt = null, next = null, onNext }: ClientKycDrawerProps) {
  const t = useTranslations('clients')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { formatDateLong } = useFormat()
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [mode, setMode] = useState<Mode>('record')
  const [form, setForm] = useState<KycForm>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [registerRead, setRegisterRead] = useState<RegisterRead>('idle')
  const companyId = target?.companyId ?? null
  // The client the drawer shows now: an answer about the one before it is dropped.
  const shownFor = useRef<string | null>(null)
  // How to open is settled when the drawer opens, not when the list around it changes.
  const opening = useRef({ awaiting, invites: false })
  useEffect(() => {
    opening.current = { awaiting, invites: onSendLink !== undefined }
  })

  const readRegister = useCallback(async (id: string) => {
    setRegisterRead('reading')
    try {
      const res = await fetch(`/api/clients/${id}/kyc/register-check`, { method: 'POST' })
      const body = (await res.json().catch(() => ({}))) as { data?: RegisterCheckAnswer }
      if (shownFor.current !== id) return
      if (!res.ok || !body.data) throw new Error(`register read ${res.status}`)
      const answer = body.data
      if (answer.status === 'limit_reached') {
        setRegisterRead(answer)
        return
      }
      if (answer.status === 'checked') {
        setLoad((current) =>
          current.state === 'ready' ? { state: 'ready', view: { ...current.view, register_check: answer.check, register_check_due: false } } : current,
        )
        setForm(withRegisterExtract)
      }
      setRegisterRead(answer.status === 'not_found' ? 'not_found' : 'idle')
    } catch {
      if (shownFor.current === id) setRegisterRead('failed')
    }
  }, [])

  const startAssessment = useCallback(
    (from: ClientKycView) => {
      setForm(startingForm(from, from.set_up_for ? t(suggestedAssignmentKey(from.set_up_for)) : ''))
      setJustSaved(false)
      setMode('assess')
    },
    [t],
  )

  const fetchView = useCallback(
    async (id: string) => {
      setLoad({ state: 'loading' })
      try {
        const res = await fetch(`/api/clients/${id}/kyc`)
        const body = (await res.json().catch(() => ({}))) as { data?: ClientKycView }
        if (shownFor.current !== id) return
        if (!res.ok || !body.data) throw new Error(`kyc read ${res.status}`)
        const view = body.data
        setLoad({ state: 'ready', view })
        if (!view.can_write || (view.records.length > 0 && !opening.current.awaiting)) return
        if (view.records.length === 0 && view.client_answer?.pep == null && opening.current.invites) setMode('invite')
        else startAssessment(view)
      } catch {
        if (shownFor.current === id) setLoad({ state: 'failed' })
      }
    },
    [startAssessment],
  )

  useEffect(() => {
    shownFor.current = companyId
    if (!companyId) return
    setForm(EMPTY_FORM)
    setSaveError(null)
    setMode('record')
    setJustSaved(false)
    setRegisterRead('idle')
    void fetchView(companyId)
  }, [companyId, fetchView])

  const view = load.state === 'ready' ? load.view : null
  const current = view?.records[0] ?? null
  const facts = view?.register_check?.facts ?? null
  const answeredBy = view?.client_answer?.pep === false ? view.client_answer.name : null
  const books = view && view.books !== 'none' ? view.books : null
  const writtenReason = useMemo(
    () => reasonSentences({ facts, pep: form.pep, answeredBy, books }).map((s) => t(s.key, 'values' in s ? s.values : undefined)).join(' '),
    [facts, form.pep, answeredBy, books, t],
  )
  const reason = form.risk_reason ?? writtenReason
  const complete = factsComplete(form) && form.risk_level !== '' && reason.trim() !== ''

  async function save() {
    if (!target || !complete) return
    setSaving(true)
    setSaveError(null)
    try {
      const res = await fetch(`/api/clients/${target.companyId}/kyc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          risk_level: form.risk_level,
          risk_reason: reason,
          pep: form.pep === 'yes',
          pep_note: form.pep === 'yes' ? form.pep_note : null,
          purpose: form.purpose,
          identity_methods: form.identity_methods,
          identity_note: form.identity_note || null,
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { data?: ClientKycView; error?: unknown }
      if (!res.ok || !body.data) {
        setSaveError(`${t('kyc_save_failed')} ${getErrorMessage(body, { locale, statusCode: res.status })}`)
        return
      }
      setLoad({ state: 'ready', view: body.data })
      setMode('record')
      setJustSaved(true)
      setForm(EMPTY_FORM)
      const saved = body.data.records[0]
      if (saved) onSaved?.(target.companyId, { created_at: saved.created_at, made_on: saved.made_on, risk_level: saved.risk_level, pep: saved.pep })
    } catch (error) {
      setSaveError(`${t('kyc_save_failed')} ${getErrorMessage(error, { locale })}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <SlideOver open={target !== null} onOpenChange={onOpenChange}>
      <SlideOverContent aria-describedby={undefined}>
        <SlideOverHeader kicker={target?.name} title={t('kyc_title')} />
        {/* ph-no-capture: the byrå's AML record of a named client stays out of session replays whole. */}
        <SlideOverBody className="ph-no-capture space-y-5">
          {load.state === 'loading' && (
            <LateReveal className="space-y-3">
              {[1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-5 w-full" />
              ))}
            </LateReveal>
          )}
          {load.state === 'failed' && companyId && <LoadError title={t('kyc_load_failed')} onRetry={() => void fetchView(companyId)} />}
          {view && mode === 'record' && !current && <EmptyState title={t('kyc_none')} description={t('kyc_read_only')} />}
          {view && mode === 'invite' && (
            <section className="space-y-1">
              <h3 className="text-[15px] font-medium leading-[22px] text-strong">{t(linkSentAt ? 'kyc_invite_waiting_title' : 'kyc_invite_title')}</h3>
              <p className="text-[13px] leading-5 text-foreground/80">
                {linkSentAt ? t('kyc_invite_waiting_body', { date: formatDateLong(linkSentAt) }) : t('kyc_invite_body')}
              </p>
            </section>
          )}
          {view && mode === 'assess' && companyId && (
            <KycAssessment
              view={view}
              form={form}
              onChange={setForm}
              reason={reason}
              registerRead={registerRead}
              onReadRegister={() => void readRegister(companyId)}
              disabled={saving}
            />
          )}
          {view && mode === 'record' && current && (
            <>
              <KycRecordView record={current} answer={view.client_answer} justSaved={justSaved} />
              {view.records.length > 1 && (
                <section className="space-y-1">
                  <h3 className="text-[12px] font-medium leading-4 text-muted-foreground">{t('kyc_history')}</h3>
                  {view.records.slice(1).map((record) => (
                    <details key={record.id} className="group">
                      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1.5 text-[13px] transition-colors duration-150 hover:bg-secondary/60 [&::-webkit-details-marker]:hidden">
                        <span className="date-figures text-foreground">{formatDate(record.made_on)}</span>
                        <span className="text-muted-foreground">{t(`kyc_risk_${record.risk_level}`)}</span>
                        <span className="truncate text-muted-foreground" data-ph-mask="">
                          {record.created_by_name ?? t('kyc_unknown_author')}
                        </span>
                      </summary>
                      <div className="pb-3 pt-2">
                        <KycRecordView record={record} answer={null} />
                      </div>
                    </details>
                  ))}
                </section>
              )}
            </>
          )}
        </SlideOverBody>
        {view && mode === 'invite' && companyId && (
          <SlideOverFooter>
            <Button variant={linkSentAt ? 'outline' : 'ghost'} onClick={() => startAssessment(view)}>
              {t('kyc_invite_self')}
            </Button>
            <Button variant={linkSentAt ? 'ghost' : 'default'} onClick={() => onSendLink?.(companyId)}>
              {t(linkSentAt ? 'connect_send_again' : 'connect_send')}
            </Button>
          </SlideOverFooter>
        )}
        {view && mode === 'assess' && (
          <SlideOverFooter>
            <DialogConsequence className={saveError ? 'text-destructive' : undefined}>{saveError ?? t('kyc_consequence')}</DialogConsequence>
            <Button
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setSaveError(null)
                if (current) setMode('record')
                else onOpenChange(false)
              }}
            >
              {tCommon('cancel')}
            </Button>
            {/* Waits for the registers: a record saved before their answer would not link to it. */}
            <Button loading={saving} disabled={!complete || registerRead === 'reading'} onClick={() => void save()}>
              {form.risk_level ? t(`kyc_save_${form.risk_level}`) : t('kyc_pick_risk')}
            </Button>
          </SlideOverFooter>
        )}
        {view && mode === 'record' && current && (
          <SlideOverFooter>
            {justSaved ? (
              next && onNext ? (
                <>
                  <Button variant="ghost" onClick={() => onOpenChange(false)}>
                    {tCommon('close')}
                  </Button>
                  <Button className="min-w-0" onClick={() => onNext(next.companyId)}>
                    <span className="truncate" data-ph-mask="">
                      {t('kyc_next', { client: next.name })}
                    </span>
                  </Button>
                </>
              ) : (
                <Button onClick={() => onOpenChange(false)}>{tCommon('close')}</Button>
              )
            ) : view.can_write ? (
              <Button onClick={() => startAssessment(view)}>{t('kyc_new')}</Button>
            ) : (
              <DialogConsequence>{readOnlyNote ?? t('kyc_read_only')}</DialogConsequence>
            )}
          </SlideOverFooter>
        )}
      </SlideOverContent>
    </SlideOver>
  )
}

interface KycAssessmentProps {
  view: ClientKycView
  form: KycForm
  onChange: React.Dispatch<React.SetStateAction<KycForm>>
  /** The reason as it stands: the byrå's words, or the facts in words. */
  reason: string
  registerRead: RegisterRead
  onReadRegister: () => void
  disabled: boolean
}

/** A new assessment: what is known about the client, each row changeable, and the risk for the byrå to choose. */
function KycAssessment({ view, form, onChange, reason, registerRead, onReadRegister, disabled }: KycAssessmentProps) {
  const t = useTranslations('clients')
  const answer = view.client_answer
  const set = <K extends keyof KycForm>(key: K, value: KycForm[K]) => onChange((f) => ({ ...f, [key]: value }))
  // A row opens its fields when nothing is known yet, or when the byrå asks to change it.
  const [editing, setEditing] = useState({ identity: form.identity_methods.length === 0, pep: form.pep === '', purpose: form.purpose === '' })
  const toggle = (row: keyof typeof editing) => setEditing((e) => ({ ...e, [row]: !e[row] }))
  const change = { open: t('kyc_change'), close: t('kyc_change_done') }
  const facts = view.register_check?.facts ?? null
  const books = view.books === 'none' ? null : view.books
  const attention = drawsAttention({ facts, pep: form.pep, books })
  const hint = !factsComplete(form)
    ? t('kyc_hint_fill')
    : form.risk_level === 'high' && form.risk_reason === null
      ? t('kyc_hint_high')
      : attention
        ? t(`kyc_hint_${attention}`)
        : facts
          ? t(books ? 'kyc_hint_nothing_books' : 'kyc_hint_nothing')
          : t('kyc_hint_unread')

  return (
    <>
      <section>
        <h3 className="border-b-hairline pb-2 text-[13px] font-medium text-strong">{t('kyc_about')}</h3>
        <KycRow
          label={t('kyc_row_identity')}
          value={editing.identity ? undefined : answer ? t('kyc_identified_bankid', { name: answer.name }) : form.identity_methods.map((m) => t(`kyc_identity_${m}`)).join(', ')}
          source={editing.identity ? undefined : answer ? <IdentifiedOn answer={answer} /> : form.identity_note || undefined}
          action={form.identity_methods.length > 0 && <RowAction open={editing.identity} onToggle={() => toggle('identity')} labels={change} about={t('kyc_row_identity')} />}
        >
          {editing.identity && <IdentityFields form={form} set={set} disabled={disabled} />}
        </KycRow>
        {(view.register_check || view.register_check_due || view.beneficial_owners) && (
          <OwnersRow
            check={view.register_check}
            own={view.beneficial_owners}
            unknown={t(registerRead === 'reading' ? 'kyc_register_reading' : 'kyc_owners_unread')}
            action={
              view.register_check_due &&
              (registerRead === 'idle' || registerRead === 'reading' || registerRead === 'failed') && (
                <Button variant="outline" loading={registerRead === 'reading'} disabled={disabled} onClick={onReadRegister}>
                  {t('kyc_register_read')}
                </Button>
              )
            }
          >
            <RegisterReadNote read={registerRead} />
          </OwnersRow>
        )}
        <KycRow
          label={t('kyc_row_pep')}
          value={
            editing.pep
              ? undefined
              : form.pep === 'yes'
                ? t('kyc_pep_yes')
                : answer?.pep === false
                  ? t('kyc_pep_answered_no', { name: answer.name })
                  : t('kyc_pep_no')
          }
          source={!editing.pep && form.pep === 'yes' && answer?.pep ? t('kyc_pep_answered_yes', { name: answer.name, note: answer.pep_note ?? '' }) : undefined}
          standsOut={form.pep === 'yes'}
          action={form.pep !== '' && <RowAction open={editing.pep} onToggle={() => toggle('pep')} labels={change} about={t('kyc_row_pep')} />}
        >
          {editing.pep && (
            <>
              <p className="text-[13px] leading-5 text-foreground">{t('kyc_pep')}</p>
              <ChoiceTrack
                label={t('kyc_pep')}
                value={form.pep}
                disabled={disabled}
                options={[
                  { value: 'no', label: t('kyc_pep_no') },
                  { value: 'yes', label: t('kyc_pep_yes') },
                ]}
                onChange={(pep) => set('pep', pep)}
              />
            </>
          )}
          {form.pep === 'yes' && (
            <div className="space-y-1">
              <Label htmlFor="kyc-pep-note">{t('kyc_pep_note')}</Label>
              <Textarea
                id="kyc-pep-note"
                value={form.pep_note}
                disabled={disabled}
                maxLength={KYC_TEXT_MAX_LENGTH}
                rows={3}
                placeholder={t('kyc_pep_note_placeholder')}
                onChange={(e) => set('pep_note', e.target.value)}
              />
            </div>
          )}
        </KycRow>
        {facts && <CompanyRow facts={facts} />}
        {view.books && <BooksRow books={view.books} />}
        <KycRow
          label={t('kyc_row_assignment')}
          value={editing.purpose ? undefined : form.purpose}
          action={form.purpose.trim() !== '' && <RowAction open={editing.purpose} onToggle={() => toggle('purpose')} labels={change} about={t('kyc_row_assignment')} />}
        >
          {editing.purpose && (
            <Textarea
              aria-label={t('kyc_purpose')}
              value={form.purpose}
              disabled={disabled}
              maxLength={KYC_TEXT_MAX_LENGTH}
              rows={2}
              placeholder={t('kyc_purpose_placeholder')}
              onChange={(e) => set('purpose', e.target.value)}
            />
          )}
        </KycRow>
      </section>
      <section className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-[13px] font-medium text-strong">{t('kyc_yours')}</h3>
          <p className="text-[13px] leading-5 text-foreground/80">{hint}</p>
        </div>
        <ChoiceTrack
          wide
          label={t('kyc_risk')}
          value={form.risk_level}
          disabled={disabled}
          options={KYC_RISK_LEVELS.map((level) => ({ value: level, label: t(`kyc_risk_${level}`) }))}
          onChange={(level) => set('risk_level', level)}
        />
        <div className="space-y-1">
          <Label htmlFor="kyc-risk-reason">{t('kyc_risk_reason')}</Label>
          <Textarea
            id="kyc-risk-reason"
            value={reason}
            disabled={disabled}
            maxLength={KYC_TEXT_MAX_LENGTH}
            rows={3}
            placeholder={t('kyc_risk_reason_placeholder')}
            onChange={(e) => set('risk_reason', e.target.value)}
          />
        </div>
      </section>
    </>
  )
}

/** When the person on the link identified, and whether the register lists them as signing for the company. */
function IdentifiedOn({ answer }: { answer: ClientKycAnswer }) {
  const t = useTranslations('clients')
  return t(answer.signatory ? 'kyc_identified_signatory' : 'kyc_identified_other', { date: formatDate(answer.identified_on) })
}

/** Why the registers gave no answer, for the row that asked them: the assessment can be made without it. */
function RegisterReadNote({ read }: { read: RegisterRead }) {
  const t = useTranslations('clients')
  const note =
    read === 'failed'
      ? t('kyc_register_failed')
      : read === 'not_found'
        ? t('kyc_register_not_found')
        : typeof read === 'object'
          ? `${t('kyc_register_limit', { count: read.allowance, date: formatDate(read.frees_on) })}${read.can_earn ? ` ${t('kyc_register_limit_earn')}` : ''}`
          : null
  return (
    <div role="status" className="text-[12px] leading-4 text-muted-foreground empty:hidden">
      {note}
    </div>
  )
}

interface IdentityFieldsProps {
  form: KycForm
  set: <K extends keyof KycForm>(key: K, value: KycForm[K]) => void
  disabled: boolean
}

function IdentityFields({ form, set, disabled }: IdentityFieldsProps) {
  const t = useTranslations('clients')
  const needsNote = form.identity_methods.includes('other')
  return (
    <>
      <fieldset className="space-y-2">
        <legend className="sr-only">{t('kyc_identity')}</legend>
        {KYC_IDENTITY_METHODS.map((method) => (
          <label key={method} className="flex items-center gap-2 text-[13px] leading-5">
            <Checkbox
              checked={form.identity_methods.includes(method)}
              disabled={disabled}
              onCheckedChange={(checked) =>
                set('identity_methods', checked === true ? [...form.identity_methods, method] : form.identity_methods.filter((m) => m !== method))
              }
            />
            <span>{t(`kyc_identity_${method}`)}</span>
          </label>
        ))}
      </fieldset>
      {(needsNote || form.identity_note !== '') && (
        <div className="space-y-1">
          <Label htmlFor="kyc-identity-note" optional={!needsNote}>
            {t('kyc_identity_note')}
          </Label>
          <Textarea
            id="kyc-identity-note"
            value={form.identity_note}
            disabled={disabled}
            maxLength={KYC_TEXT_MAX_LENGTH}
            rows={2}
            placeholder={t('kyc_identity_note_placeholder')}
            onChange={(e) => set('identity_note', e.target.value)}
          />
        </div>
      )}
    </>
  )
}

interface KycRecordViewProps {
  record: KycRecord
  /** The client's own answer, for the record in force; null for the earlier ones. */
  answer: ClientKycAnswer | null
  justSaved?: boolean
}

/** One record as it was made: the byrå's judgement first, then the facts it rests on. */
function KycRecordView({ record, answer, justSaved = false }: KycRecordViewProps) {
  const t = useTranslations('clients')
  const { formatDateLong } = useFormat()
  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {justSaved ? (
            <DoneChip>{t(`kyc_saved_${record.risk_level}`)}</DoneChip>
          ) : record.risk_level === 'high' ? (
            <Badge variant="warning" data-ph-mask="">
              {t('kyc_risk_high')}
            </Badge>
          ) : (
            <span className="text-[13px] font-medium text-strong" data-ph-mask="">
              {t(`kyc_risk_${record.risk_level}`)}
            </span>
          )}
          <span className="text-[12px] text-muted-foreground" data-ph-mask="">
            {t('kyc_made_by_value', { name: record.created_by_name ?? t('kyc_unknown_author'), date: formatDateLong(record.made_on) })}
          </span>
        </div>
        <p className="whitespace-pre-line text-[13px] leading-5 text-foreground" data-ph-mask="">
          {record.risk_reason}
        </p>
      </section>
      <section>
        <h3 className="border-b-hairline pb-2 text-[13px] font-medium text-strong">{t('kyc_about')}</h3>
        <KycRow
          label={t('kyc_row_identity')}
          value={record.identity_methods.map((m) => t(`kyc_identity_${m}`)).join(', ')}
          source={
            record.identity_note || answer ? (
              <>
                {record.identity_note}
                {answer && <span className="block">{t('kyc_client_answer', { name: answer.name, date: formatDate(answer.identified_on) })}</span>}
              </>
            ) : undefined
          }
        />
        <OwnersRow check={record.register_check} own={record.beneficial_owners} unknown={t('kyc_owners_missing_record')} />
        <KycRow label={t('kyc_row_pep')} value={record.pep ? t('kyc_pep_yes') : t('kyc_pep_no')} source={record.pep_note} standsOut={record.pep} />
        {record.register_check && <CompanyRow facts={record.register_check.facts} />}
        <KycRow label={t('kyc_row_assignment')} value={record.purpose} />
      </section>
    </div>
  )
}
