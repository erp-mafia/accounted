'use client'

// Ägarskuld: what the company owes its owner (the owner accounts), the
// interest accrued since the last kontoförd ränta, the kontoförd ränta per
// month as the AGI declares it, and the settings. Nothing is booked here:
// the salary run books the interest on its payment date, before its AGI
// (OwnerInterestRunStep), and a correction of earlier periods is booked by
// hand. Swedish in both locales: kontoförd ränta, skatteavdrag and the AGI
// boxes are Swedish tax terms.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { OwnerDebtView } from '@/lib/owner-debt/view'
import type { OwnerDebtSettings } from '@/lib/owner-debt/settings'
import type { CreditedAmount } from '@/lib/owner-debt/credited-interest'

const nf = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const kr = (n: number | null | undefined) => (n === null || n === undefined ? '–' : `${nf.format(n)} kr`)
const CARD = 'rounded-lg border bg-card p-4 sm:p-5 space-y-3'
const TH = 'px-2 py-1.5 text-left text-xs font-medium text-muted-foreground whitespace-nowrap'
const THR = `${TH} text-right`
const TD = 'px-2 py-1.5 text-sm whitespace-nowrap'
const TDR = `${TD} text-right tabular-nums`
// Text cells wrap; a whitespace-normal suffix on TD loses to its whitespace-nowrap in the stylesheet.
const TDW = 'px-2 py-1.5 text-sm break-words'
const INPUT = 'h-9 rounded-md border bg-background px-2 text-sm'

function Amounts({ amount }: { amount: CreditedAmount }) {
  return (
    <dl className="grid grid-cols-3 gap-2 text-sm">
      <div><dt className="text-xs text-muted-foreground">Brutto (84xx)</dt><dd className="tabular-nums font-medium">{kr(amount.gross)}</dd></div>
      <div><dt className="text-xs text-muted-foreground">Skatt 30 % (2710)</dt><dd className="tabular-nums font-medium">{kr(amount.tax)}</dd></div>
      <div><dt className="text-xs text-muted-foreground">Netto till ägaren</dt><dd className="tabular-nums font-medium">{kr(amount.net)}</dd></div>
    </dl>
  )
}

export function OwnerDebt({ initialThrough = null }: { initialThrough?: string | null } = {}) {
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const [through] = useState(() => initialThrough ?? todayIsoStockholm())
  const [view, setView] = useState<OwnerDebtView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'settings' | 'enable' | null>(null)
  const [draft, setDraft] = useState<OwnerDebtSettings | null>(null)
  // A refused save is said under the button that was pressed, not in a toast.
  const [saveFailure, setSaveFailure] = useState<{ kind: 'settings' | 'enable'; message: string } | null>(null)

  const load = useCallback(async (day: string) => {
    setError(null)
    const res = await fetch(`/api/owner-debt?through=${encodeURIComponent(day)}`)
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      setError(getErrorMessage(body, { fallback: 'Kunde inte läsa ägarskulden.' }))
      return
    }
    setView(body.data)
    setDraft((d) => d ?? body.data.settings)
  }, [])

  useEffect(() => {
    void load(through)
  }, [load, through])

  async function saveSettings(next: OwnerDebtSettings | null = draft, kind: 'settings' | 'enable' = 'settings') {
    if (!next) return
    setBusy(kind)
    setSaveFailure(null)
    try {
      const res = await fetch('/api/owner-debt/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next) })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setSaveFailure({ kind, message: `Inställningarna sparades inte. ${getErrorMessage(body, { fallback: 'Kontrollera fälten.' })}` })
        return
      }
      setDraft(body.data)
      toast({ title: kind === 'enable' ? (body.data.enabled ? 'Ägarskuld är påslagen' : 'Ägarskuld är avstängd') : 'Inställningarna är sparade' })
      await load(through)
    } catch {
      // The request never reached an answer (offline, aborted): nothing was saved.
      setSaveFailure({ kind, message: 'Inställningarna sparades inte. Försök igen.' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-6 pb-16">
      <PageHeader title="Ägarskuld" meta="Bolagets skuld till ägaren och kontoförd ränta på den" />
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!view && !error && <p className="text-sm text-muted-foreground">Läser huvudboken …</p>}
      {view && (
        <>
          <section className={CARD} aria-labelledby="od-accounts">
            <h2 id="od-accounts" className="text-base font-semibold">Skuld per konto {view.through}</h2>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className={TH}>Konto</th><th className={TH}>Namn</th><th className={THR}>Skuld</th></tr></thead>
                <tbody>
                  {view.accounts.map((a) => (
                    <tr key={a.account} className="border-t-hairline">
                      <td className={TD}><Link href={`/reports/huvudbok?account=${a.account}`} className="underline-offset-[3px] hover:underline">{a.account}</Link></td>
                      <td className={TDW}>{a.name ?? ''}</td>
                      <td className={TDR}>{kr(a.balance)}</td>
                    </tr>
                  ))}
                  <tr className="border-t-total font-semibold"><td className={TD}>Summa</td><td className={TD} /><td className={TDR}>{kr(view.totalDebt)}</td></tr>
                </tbody>
              </table>
            </div>
            <p className="text-xs text-muted-foreground">
              Räntesats: statslåneräntan 30 november året före + {nf.format(view.settings.margin_pct)} procentenheter
              {' ('}{view.rates.map((r) => `${r.year}: ${r.ratePct === null ? 'okänd' : `${nf.format(r.ratePct)} %`}`).join(', ')}{').'}
              {' '}Senast bokförd kontoförd ränta: {view.lastBooked ?? 'ingen'}.
            </p>
            {view.missingRateYears.length > 0 && <p className="text-sm text-destructive">Statslåneräntan saknas för {view.missingRateYears.join(', ')}; inget kan räknas.</p>}
            <Button variant="outline" asChild>
              <a href={`/api/owner-debt/statement?through=${view.through}`} download>Skuldspecifikation {view.through.slice(0, 4)} (PDF)</a>
            </Button>
          </section>

          <section className={CARD} aria-labelledby="od-enabled">
            <h2 id="od-enabled" className="text-base font-semibold">{view.settings.enabled ? 'Påslagen' : 'Avstängd'}</h2>
            <p className="text-sm text-muted-foreground">
              {view.settings.enabled
                ? 'Lönekörningen har ett steg för räntan efter godkännandet: den bokförs per utbetalningsdagen, före arbetsgivardeklarationen, så att skatten på den kommer med.'
                : 'Slå på för att räkna kontoförd ränta på ägarens lån. Lönekörningen får då ett steg som bokför räntan per utbetalningsdagen, före arbetsgivardeklarationen.'}
            </p>
            {canWrite && draft && (
              <Button
                variant={view.settings.enabled ? 'outline' : 'default'}
                loading={busy === 'enable'}
                disabled={busy !== null}
                onClick={() => void saveSettings({ ...draft, enabled: !view.settings.enabled }, 'enable')}
              >
                {view.settings.enabled ? 'Stäng av' : 'Slå på'}
              </Button>
            )}
            {saveFailure?.kind === 'enable' && <p role="alert" className="text-sm text-destructive">{saveFailure.message}</p>}
          </section>

          {view.settings.enabled && (
            <section className={CARD} aria-labelledby="od-accrued">
              <h2 id="od-accrued" className="text-base font-semibold">Upplupen ränta</h2>
              {view.newPeriod ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    {view.newPeriod.from} – {view.newPeriod.through}. Bokförs i nästa lönekörning, per utbetalningsdagen.
                  </p>
                  <Amounts amount={view.newPeriod.correct} />
                </>
              ) : (
                <p className="text-sm text-muted-foreground">Ingen ränta sedan {view.lastBooked ?? view.settings.from}.</p>
              )}
            </section>
          )}

          <section className={CARD} aria-labelledby="od-agi">
            <h2 id="od-agi" className="text-base font-semibold">Kontoförd ränta per månad</h2>
            <p className="text-sm text-muted-foreground">
              Skatten på räntan redovisas i lönekörningens arbetsgivardeklaration för månaden: ruta 492 (underlag), 496 (avdragen skatt) och i 497.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className={TH}>Månad</th><th className={THR}>Ruta 492</th><th className={THR}>Ruta 496</th><th className={TH}>Verifikat</th></tr></thead>
                <tbody>
                  {view.months.slice(0, 13).map((m) => (
                    <tr key={m.period} className="border-t-hairline">
                      <td className={TD}>{m.period}</td>
                      <td className={TDR}>{kr(Math.trunc(m.gross))}</td>
                      <td className={TDR}>{kr(Math.trunc(m.tax))}</td>
                      <td className={`${TDW} text-xs`}>
                        {m.vouchers.map((v) => (
                          <div key={v.entryId}>
                            <Link href={`/bookkeeping/${v.entryId}`} className="inline-block py-1 underline underline-offset-[3px]">{v.voucher}</Link>
                            {v.correction && <span className="text-muted-foreground"> rättelse</span>}
                          </div>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {draft && (
            <section className={CARD} aria-labelledby="od-settings">
              <h2 id="od-settings" className="text-base font-semibold">Inställningar{view.settingsSaved ? '' : ' (inte sparade, förval)'}</h2>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-sm">Räkna från
                  <input type="date" className={INPUT} value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
                </label>
                <label className="flex flex-col gap-1 text-sm">Marginal över statslåneräntan (procentenheter)
                  <input type="number" step="0.01" className={INPUT} value={draft.margin_pct} onChange={(e) => setDraft({ ...draft, margin_pct: Number(e.target.value) })} />
                </label>
                <label className="flex flex-col gap-1 text-sm">Ägarens konton
                  <input className={INPUT} value={draft.accounts.join(', ')} onChange={(e) => setDraft({ ...draft, accounts: e.target.value.split(/[\s,]+/).filter(Boolean) })} />
                </label>
                <label className="flex flex-col gap-1 text-sm">Krediteras på / räntekonto
                  <span className="flex gap-2">
                    <input className={`${INPUT} w-24`} value={draft.credit_account} onChange={(e) => setDraft({ ...draft, credit_account: e.target.value })} aria-label="Krediteras på konto" />
                    <input className={`${INPUT} w-24`} value={draft.interest_account} onChange={(e) => setDraft({ ...draft, interest_account: e.target.value })} aria-label="Räntekonto" />
                  </span>
                </label>
              </div>
              <div className="space-y-2">
                <h3 className="text-sm font-medium">Justeringar av huvudboken</h3>
                <p className="text-xs text-muted-foreground">En rad på ett verifikat som inte är ägarens (räknas inte), eller som hör till ett annat datum. Verifikatets id står i dess adress.</p>
                {draft.adjustments.map((a, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2">
                    <input className={`${INPUT} w-72`} value={a.entry_id} placeholder="verifikatets id" aria-label="Verifikatets id"
                      onChange={(e) => setDraft({ ...draft, adjustments: draft.adjustments.map((x, j) => (j === i ? { ...x, entry_id: e.target.value } : x)) })} />
                    <input className={`${INPUT} w-20`} value={a.account} aria-label="Konto"
                      onChange={(e) => setDraft({ ...draft, adjustments: draft.adjustments.map((x, j) => (j === i ? { ...x, account: e.target.value } : x)) })} />
                    <input type="date" className={INPUT} value={a.effective_date ?? ''} disabled={a.exclude === true} aria-label="Räknas från"
                      onChange={(e) => setDraft({ ...draft, adjustments: draft.adjustments.map((x, j) => (j === i ? { ...x, effective_date: e.target.value || undefined } : x)) })} />
                    <label className="flex items-center gap-1 text-sm">
                      <Checkbox checked={a.exclude === true}
                        onCheckedChange={(checked) => setDraft({ ...draft, adjustments: draft.adjustments.map((x, j) => (j === i ? { ...x, exclude: checked === true || undefined } : x)) })} />
                      räknas inte
                    </label>
                    <input className={`${INPUT} min-w-40 flex-1`} value={a.note ?? ''} placeholder="anteckning" aria-label="Anteckning"
                      onChange={(e) => setDraft({ ...draft, adjustments: draft.adjustments.map((x, j) => (j === i ? { ...x, note: e.target.value || undefined } : x)) })} />
                    <Button variant="ghost" onClick={() => setDraft({ ...draft, adjustments: draft.adjustments.filter((_, j) => j !== i) })}>Ta bort</Button>
                  </div>
                ))}
                <Button variant="outline" onClick={() => setDraft({ ...draft, adjustments: [...draft.adjustments, { entry_id: '', account: draft.credit_account }] })}>
                  Lägg till justering
                </Button>
              </div>
              {canWrite && (
                <Button onClick={() => void saveSettings()} loading={busy === 'settings'} disabled={busy !== null}>Spara inställningar</Button>
              )}
              {saveFailure?.kind === 'settings' && <p role="alert" className="text-sm text-destructive">{saveFailure.message}</p>}
            </section>
          )}
        </>
      )}
    </div>
  )
}
