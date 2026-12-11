/**
 * Skatteverket's kontroll of a momsdeklaration (its kontrollresultat), read
 * out of whichever answer of API Momsdeklaration carries one.
 *
 * The answers differ in where it sits (RAML momsdeklaration 1.0.25, library
 * 1.0.38):
 *   - POST /kontrollera answers the kontrollresultat itself
 *     (`kontrollresultat_response`, types/entities/kontrollResultat.raml): an
 *     object with a top-level `status` (OK, WARNING, ERROR) and `resultat`,
 *     e.g. `{"status":"ERROR","resultat":[{"status":"ERROR","kod":"49",
 *     "beskrivning":"Det måste finnas ett belopp i fält 49."}]}`
 *     (examples/responses/200_kontrollresultat.raml);
 *   - POST /utkast, PUT /las and GET /utkast nest it under `kontrollResultat`.
 * The Kontrollera answer was read as if it were nested, so its findings were
 * never seen: Validera said "inga tekniska invändningar" for a declaration
 * Skatteverket refused, rimlighetskontrollerna (WARNING) were never shown, and
 * the one-click chain's pre-check never stopped on an ERROR. Every reader
 * takes the kontrollresultat from here, so none can read the wrong place.
 *
 * Pure and free of server-only imports: the Moms panel, the filing chain and
 * the MCP tools all read it.
 */

/** One finding: "Beskriver ett enskilt kontrollfel" (types/entities/kontroll.raml). */
export interface SkvKontroll {
  /** A ruta number ("49") or one of Skatteverket's control codes. */
  kod: string
  /**
   * ERROR blocks the lock and the signature; WARNING is a rimlighetskontroll:
   * "uppgifterna i deklarationsutkastet behöver inte vara felaktiga"
   * (Tjänstebeskrivning 1.6, 4.1.1.6).
   */
  status: 'ERROR' | 'WARNING'
  beskrivning: string
}

/** "En sammanställning av utförda kontroller" (types/entities/kontrollResultat.raml). */
export interface SkvKontrollResultat {
  status?: 'OK' | 'WARNING' | 'ERROR'
  resultat?: SkvKontroll[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const STATUSES = new Set(['OK', 'WARNING', 'ERROR'])

function readFinding(item: unknown): SkvKontroll | null {
  if (!isRecord(item)) return null
  const status = item.status === 'ERROR' || item.status === 'WARNING' ? item.status : null
  if (!status) return null
  const kod = typeof item.kod === 'string' || typeof item.kod === 'number' ? String(item.kod) : ''
  const beskrivning = typeof item.beskrivning === 'string' ? item.beskrivning : ''
  return { kod, status, beskrivning }
}

/**
 * The kontrollresultat an answer carries: the one nested under
 * `kontrollResultat` when there is one, otherwise the answer's own top-level
 * `status` and `resultat` (the Kontrollera answer). Null when the answer
 * carries neither.
 */
export function readKontrollResultat(body: unknown): SkvKontrollResultat | null {
  if (!isRecord(body)) return null
  const root = isRecord(body.kontrollResultat) ? body.kontrollResultat : body
  const hasStatus = typeof root.status === 'string' && STATUSES.has(root.status)
  if (!hasStatus && !Array.isArray(root.resultat)) return null
  const resultat = Array.isArray(root.resultat)
    ? root.resultat.map(readFinding).filter((finding): finding is SkvKontroll => finding !== null)
    : []
  return {
    ...(hasStatus ? { status: root.status as SkvKontrollResultat['status'] } : {}),
    resultat,
  }
}

/** The ERROR findings of a kontrollresultat, in Skatteverket's order. */
export function kontrollErrors(kontroll: SkvKontrollResultat | null | undefined): SkvKontroll[] {
  return (kontroll?.resultat ?? []).filter((finding) => finding.status === 'ERROR')
}

/**
 * How many errors Skatteverket's kontroll found: its ERROR findings, or one
 * when its status is ERROR without an itemised finding (still a refusal).
 */
export function kontrollErrorCount(kontroll: SkvKontrollResultat | null | undefined): number {
  const errors = kontrollErrors(kontroll).length
  if (errors > 0) return errors
  return kontroll?.status === 'ERROR' ? 1 : 0
}
