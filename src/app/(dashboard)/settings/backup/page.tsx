import { redirect } from 'next/navigation'

// Säkerhetskopia + Google Drive-molnsynkronisering ligger numera under
// /export (Exportera). Den här sidan finns kvar endast som en
// permanent omdirigering så att gamla bokmärken fortfarande tar användaren
// till rätt plats.
//
// Query-parametrar följer med: Googles OAuth-callback landar här med
// `?cloud_backup=connected_first` (m.fl.) och kortet på /export läser dem
// för att visa rätt toast och börja polla efter första synken.
export default async function BackupSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string') qs.set(key, value)
  }
  const query = qs.toString()
  redirect(`/export${query ? `?${query}` : ''}#cloud-backup`)
}
